import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { run } from "../../../src/core/db.ts";
import { commitLibrary, git } from "../../../src/core/git.ts";
import { createSpace, setSpaceParent, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { listSpecProposals } from "../../../src/loops/uidesign/spec-proposals.ts";
import { loadSpec, readSpec, SpecError, specNameFor } from "../../../src/loops/uidesign/spec.ts";
import { testApp } from "../../helpers.ts";

const FIXTURE = join(import.meta.dirname, "../../fixtures", "uidesign", "example-spec");

describe("设计规范库", async () => {
  const app = await testApp();
  const dir = (name: string) => join(app.libraryDir, "_uidesign", name);
  /** Write a spec's files (relative path → content), replacing the directory's files given. */
  const put = (name: string, files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(join(dir(name), rel, ".."), { recursive: true });
      writeFileSync(join(dir(name), rel), content);
    }
  };
  const errorOf = (fn: () => unknown) => {
    try { fn(); } catch (e) { return e as SpecError; }
    throw new Error("没有报错");
  };
  let server: Awaited<ReturnType<typeof startServer>>;
  const ctx: ToolContext = { app, userId: "owner", runId: null, spaceId: "shop", spaces: ["shop", "shop-web", "other"], actor: "agent", tools: null };
  const headersOf = async (user: string) => ({ authorization: "Bearer " + await createApiToken(app, user, "test") });

  beforeAll(async () => {
    await createSpace(app, { id: "shop", name: "示例商城" });
    await createSpace(app, { id: "other", name: "项目 A" });
    const repoDir = join(app.home, "shop-web");
    mkdirSync(repoDir, { recursive: true });
    await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: repoDir });
    await setSpaceParent(app, "shop-web", "shop");
    cpSync(FIXTURE, dir("example-shop"), { recursive: true });
    commitLibrary(app.libraryDir, "test: example spec");
    await updateSpace(app, "shop", { settings: { uidesign: { spec: "example-shop" } } });
    server = await startServer(app, { port: 0, quiet: true });
  });
  afterAll(async () => { await server.close(); app.db.close(); });

  it("读示例规范：四类文件齐全，带覆盖、自有块、例外和两个页面模式", async () => {
    const spec = (await loadSpec(app, "shop"))!;
    expect(spec.name).toBe("example-shop");
    expect(spec.tokens.modes).toEqual(["light", "dark"]);
    expect(spec.tokens.space).toContain(16);
    expect(spec.components.find((c) => c.name === "Button")?.overrides).toHaveLength(1);
    expect(spec.components.find((c) => c.name === "数据卡片")).toMatchObject({ kind: "custom", key: { radius: 8 } });
    expect(spec.patterns.map((p) => p.id)).toEqual(["refund-detail", "refund-list"]);
    expect(spec.patterns.find((p) => p.id === "refund-list")).toMatchObject({ title: "退款列表", states: expect.arrayContaining(["空", "无权限"]) });
    expect(spec.patterns[0].body).toContain("同意退款");
    expect(spec.rules).toHaveLength(8);
    expect(spec.exceptions).toEqual([expect.objectContaining({ rule: "spacing-scale", selector: ".timeline" })]);
    expect(spec.tolerance).toEqual({ length: 2, fontSize: 1, lineHeight: 2, color: 4, radius: 2 });
    expect(spec.readme).toContain("软规则");
  });

  it("没有规范的空间返回 null，不抛错；只有 tokens.json 也是一份规范", async () => {
    expect(await loadSpec(app, "other")).toBeNull();
    expect(await loadSpec(app, "no-such-space")).toBeNull();
    await createSpace(app, { id: "missing-spec", name: "项目 B" });
    await updateSpace(app, "missing-spec", { settings: { uidesign: { spec: "nothing-here" } } });
    expect(await loadSpec(app, "missing-spec")).toBeNull();
    put("tokens-only", { "tokens.json": JSON.stringify({ space: [0, 8] }) });
    const spec = readSpec(app, "tokens-only");
    expect(spec).toMatchObject({ components: [], patterns: [], rules: [], exceptions: [], readme: "" });
    expect(spec.tokens).toMatchObject({ version: 1, space: [0, 8], radius: [], color: {} });
  });

  it("校验报错指到文件和字段", () => {
    put("bad-tokens", { "tokens.json": JSON.stringify({ space: [0, "8"] }) });
    expect(errorOf(() => readSpec(app, "bad-tokens"))).toMatchObject({ status: 400, file: "tokens.json", field: "space[1]" });
    put("bad-mode", { "tokens.json": JSON.stringify({ modes: ["light"], color: { text: { light: "#000", dark: "#fff" } } }) });
    expect(errorOf(() => readSpec(app, "bad-mode"))).toMatchObject({ file: "tokens.json", field: "color.text.dark" });
    put("bad-override", { "components.yaml": "- name: Button\n  overrides:\n    - { props: { height: 28 } }\n" });
    const e = errorOf(() => readSpec(app, "bad-override"));
    expect(e).toMatchObject({ file: "components.yaml", field: "第 1 项（Button）.overrides[0].where" });
    expect(e.message).toContain("设计规范 bad-override 的 components.yaml");
    put("bad-yaml", { "components.yaml": "- name: Button\n  use: [unclosed\n- name: Table\n" });
    expect(errorOf(() => readSpec(app, "bad-yaml")).field).toMatch(/^第 \d+ 行第 \d+ 列$/);
    put("dup", { "components.yaml": "- name: Tag\n- name: Tag\n" });
    expect(errorOf(() => readSpec(app, "dup"))).toMatchObject({ field: "第 2 项（Tag）.name" });
    put("bad-rule", { "rules.yaml": "rules:\n  - { id: token-colour, level: error }\n" });
    expect(errorOf(() => readSpec(app, "bad-rule"))).toMatchObject({ file: "rules.yaml", field: "rules[0].id" });
    put("bad-pattern", { "patterns/list.md": "---\nwhen: 列表\n---\n正文" });
    expect(errorOf(() => readSpec(app, "bad-pattern"))).toMatchObject({ file: "patterns/list.md", field: "title" });
    put("no-front", { "patterns/list.md": "只有正文" });
    expect(errorOf(() => readSpec(app, "no-front")).file).toBe("patterns/list.md");
  });

  it("继承：token 逐键、组件按名字且覆盖追加、模式和规则按 id、例外追加、容差逐键", () => {
    put("base", {
      "tokens.json": JSON.stringify({ color: { primary: "#111", text: "#222" }, space: [0, 4, 8], radius: [4], font: { size: [12, 14], weight: [400], lineHeight: { body: 20 } }, shadow: { card: "a" } }),
      "components.yaml": "- name: Button\n  use: 主操作\n  code: { import: '@acme/ui', component: Button }\n  overrides:\n    - { where: '.a', props: { height: 28 } }\n- name: Table\n",
      "patterns/list.md": "---\ntitle: 基础列表\n---\n基础",
      "patterns/detail.md": "---\ntitle: 详情\n---\n",
      "rules.yaml": "rules:\n  - { id: contrast, level: warn, min: 4.5 }\n  - { id: token-color, level: error }\nexceptions:\n  - { rule: contrast, selector: '.x', reason: 基础 }\ntolerance: { length: 3 }\nlibraryClasses: [acme-]\n",
      "README.md": "基础规范",
    });
    put("child", {
      "tokens.json": JSON.stringify({ color: { primary: "#999" }, space: [0, 8, 16], font: { lineHeight: { title: 28 } } }),
      "components.yaml": "- name: Button\n  use: 一个区域一个主操作\n  overrides:\n    - { where: '.b', props: { fontSize: 12 } }\n- name: 数据卡片\n  kind: custom\n",
      "patterns/list.md": "---\ntitle: 退款列表\n---\n覆盖",
      "rules.yaml": "extends: base\nrules:\n  - { id: contrast, level: error }\nexceptions:\n  - { rule: contrast, selector: '.y', reason: 子级 }\ntolerance: { color: 6 }\nlibraryClasses: [kit-, acme-]\n",
      "README.md": "子级差别",
    });
    const s = readSpec(app, "child");
    expect(s.extends).toBe("base");
    expect(s.tokens.color).toEqual({ primary: "#999", text: "#222" });
    expect(s.tokens.space).toEqual([0, 8, 16]);
    expect(s.tokens.radius).toEqual([4]);
    expect(s.tokens.font).toMatchObject({ size: [12, 14], lineHeight: { body: 20, title: 28 } });
    expect(s.tokens.shadow).toEqual({ card: "a" });
    const button = s.components.find((c) => c.name === "Button")!;
    expect(button.use).toBe("一个区域一个主操作");
    expect(button.code).toEqual({ import: "@acme/ui", component: "Button" });
    expect(button.overrides!.map((o) => o.where)).toEqual([".a", ".b"]);
    expect(s.components.map((c) => c.name)).toEqual(["Button", "Table", "数据卡片"]);
    expect(s.patterns.find((p) => p.id === "list")).toMatchObject({ title: "退款列表", body: "覆盖" });
    expect(s.patterns.map((p) => p.id).sort()).toEqual(["detail", "list"]);
    expect(s.rules.find((r) => r.id === "contrast")).toEqual({ id: "contrast", level: "error", min: 4.5 });
    expect(s.rules.find((r) => r.id === "token-color")?.level).toBe("error");
    expect(s.exceptions.map((x) => x.reason)).toEqual(["基础", "子级"]);
    expect(s.tolerance).toMatchObject({ length: 3, color: 6, fontSize: 1 });
    expect(s.libraryClasses).toEqual(["acme-", "kit-"]);
    expect(readSpec(app, "base").libraryClasses).toEqual(["acme-"]);
    expect(s.readme.indexOf("基础规范")).toBeLessThan(s.readme.indexOf("子级差别"));
    // The base itself is unchanged by reading the child.
    expect(readSpec(app, "base").components.find((c) => c.name === "Button")!.overrides).toHaveLength(1);
  });

  it("循环继承和继承不存在的规范都报错", () => {
    put("loop-a", { "rules.yaml": "extends: loop-b\n" });
    put("loop-b", { "rules.yaml": "extends: loop-a\n" });
    const e = errorOf(() => readSpec(app, "loop-a"));
    expect(e).toMatchObject({ file: "rules.yaml", field: "extends" });
    expect(e.message).toContain("循环");
    put("self-loop", { "rules.yaml": "extends: self-loop\n" });
    expect(errorOf(() => readSpec(app, "self-loop")).message).toContain("不能继承自己");
    put("orphan", { "rules.yaml": "extends: gone\n" });
    expect(errorOf(() => readSpec(app, "orphan")).message).toContain("gone 不存在");
  });

  it("仓库空间不设时跟所属空间，自己设了用自己的", async () => {
    expect(await specNameFor(app, "shop-web")).toEqual({ name: "example-shop", from: "shop" });
    expect((await loadSpec(app, "shop-web"))?.name).toBe("example-shop");
    await updateSpace(app, "shop-web", { settings: { uidesign: { spec: "child" } } });
    expect((await loadSpec(app, "shop-web"))?.name).toBe("child");
    await updateSpace(app, "shop-web", { settings: {} });
  });

  it("文件在外面改了，下次读到新内容", () => {
    put("cached", { "tokens.json": JSON.stringify({ space: [0, 4] }) });
    expect(readSpec(app, "cached").tokens.space).toEqual([0, 4]);
    put("cached", { "tokens.json": JSON.stringify({ space: [0, 4, 8, 12] }) });
    expect(readSpec(app, "cached").tokens.space).toEqual([0, 4, 8, 12]);
  });

  it("工具读规范按空间限定，没有规范时明说", async () => {
    const summary = await callTool(ctx, "uidesign_spec", {});
    expect(summary.isError, summary.text).toBe(false);
    expect(summary.text).toContain("example-shop");
    expect(summary.text).toContain("退款列表");
    expect(summary.text).toContain("数据卡片");
    const fromRepo = await callTool(ctx, "uidesign_spec", { space: "shop-web", part: "components", name: "按钮" });
    expect(fromRepo.text).toContain("acme-btn");
    expect(fromRepo.text).not.toContain("acme-table");
    expect((await callTool(ctx, "uidesign_spec", { part: "pattern:refund-detail" })).text).toContain("同意退款");
    expect((await callTool(ctx, "uidesign_spec", { space: "other" })).text).toContain("这个空间还没有设计规范");
    const denied = await callTool({ ...ctx, spaces: ["other"] }, "uidesign_spec", { space: "shop" });
    expect(denied.isError).toBe(true);
    const proposeDenied = await callTool({ ...ctx, spaces: ["other"] }, "uidesign_spec_propose", {
      space: "shop", change: { kind: "exception", reason: "x", value: { rule: "contrast", reason: "x" } },
    });
    expect(proposeDenied.isError).toBe(true);
  });

  it("提议不改文件；接受后写进文件并提交知识库，没有权限的人接受被拒", async () => {
    const before = readFileSync(join(dir("example-shop"), "components.yaml"), "utf8");
    const r = await callTool(ctx, "uidesign_spec_propose", {
      change: { kind: "override", component: "Table", reason: "退款列表的行高更紧凑", evidence: ["src:s_demo#L3-L9"], value: { where: ".refund-list", props: { rowHeight: 40 }, reason: "一屏多放几行" } },
    });
    expect(r.isError, r.text).toBe(false);
    const [p] = await listSpecProposals(app, { spec: "example-shop", spaces: null });
    expect(p).toMatchObject({ kind: "override", target: "Table.overrides", status: "pending", file: "components.yaml", evidence: ["src:s_demo#L3-L9"] });
    expect(readFileSync(join(dir("example-shop"), "components.yaml"), "utf8")).toBe(before);

    await createUser(app, { id: "xiaowang", name: "小王" });
    await addMember(app, "shop", "xiaowang", "reader");
    const url = `/api/uidesign/specs/example-shop/proposals/${p.id}/accept`;
    expect((await server.inject({ method: "POST", url, headers: await headersOf("xiaowang"), payload: {} })).statusCode).toBe(403);
    const listed = (await server.inject({ url: "/api/uidesign/specs/example-shop/proposals", headers: await headersOf("xiaowang") })).json();
    expect(listed.proposals.map((x: { id: string }) => x.id)).toContain(p.id);

    // Someone with the capability but who cannot read the space the proposal came from.
    await createUser(app, { id: "xiaolin", name: "小林" });
    await addMember(app, "other", "xiaolin", "reader");
    for (const user of ["xiaowang", "xiaolin"])
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,'uidesign.spec.edit','global','','allow','0','owner','0')", user);
    expect((await server.inject({ method: "POST", url, headers: await headersOf("xiaolin"), payload: {} })).statusCode).toBe(404);
    expect((await server.inject({ url: "/api/uidesign/specs/example-shop", headers: await headersOf("xiaolin") })).statusCode).toBe(404);

    const ok = await server.inject({ method: "POST", url, headers: await headersOf("xiaowang"), payload: { note: "可以" } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ status: "accepted", decidedBy: "xiaowang", note: "可以" });
    expect(ok.json().commit).toMatch(/^[0-9a-f]{40}$/);
    expect((await loadSpec(app, "shop"))!.components.find((c) => c.name === "Table")!.overrides).toEqual([{ where: ".refund-list", props: { rowHeight: 40 }, reason: "一屏多放几行" }]);
    expect(readFileSync(join(dir("example-shop"), "components.yaml"), "utf8")).toContain("示例商城的组件对照");
    const log = git(app.libraryDir, ["log", "-1", "--format=%s"]).stdout;
    expect(log).toContain(p.id);
    expect((await server.inject({ method: "POST", url, payload: {} })).statusCode).toBe(409);
  });

  it("提议之后那一项被改过，接受时 409；拒绝只改状态", async () => {
    const propose = (value: Record<string, unknown>) => callTool(ctx, "uidesign_spec_propose", { change: { kind: "component", reason: "补用法", value } });
    expect((await propose({ name: "Tag", use: "短状态，最多四个字" })).isError).toBe(false);
    const p = (await listSpecProposals(app, { spec: "example-shop", spaces: null })).find((x) => x.target === "Tag")!;
    const text = readFileSync(join(dir("example-shop"), "components.yaml"), "utf8").replace("use: 退款状态这类短状态", "use: 状态");
    const put = await server.inject({ method: "PUT", url: "/api/uidesign/specs/example-shop/files/components.yaml", payload: { content: text } });
    expect(put.statusCode, put.body).toBe(200);
    expect((await server.inject({ method: "POST", url: `/api/uidesign/specs/example-shop/proposals/${p.id}/accept`, payload: {} })).statusCode).toBe(409);
    const rejected = await server.inject({ method: "POST", url: `/api/uidesign/specs/example-shop/proposals/${p.id}/reject`, payload: {} });
    expect(rejected.json()).toMatchObject({ status: "rejected", commit: null });

    // A pattern, an exception, a token and a rule, each accepted into its own file.
    const changes = [
      { kind: "pattern", reason: "新页面", value: { id: "refund-apply", title: "申请退款", states: ["空", "提交中"], body: "一屏表单" } },
      { kind: "exception", reason: "图表刻度", value: { rule: "font-scale", selector: ".chart-axis", reason: "图表刻度用 10px" } },
      { kind: "token", reason: "品牌色更新", path: "color.primary", value: { light: "#0B5FFF", dark: "#5C9DFF" } },
      { kind: "rule", reason: "先放宽", value: { id: "contrast", level: "warn", min: 3 } },
      { kind: "custom-block", reason: "新块", value: { name: "时间轴", code: { path: "src/blocks/Timeline" } } },
    ];
    for (const change of changes) {
      const r = await callTool(ctx, "uidesign_spec_propose", { change });
      expect(r.isError, r.text).toBe(false);
    }
    for (const q of await listSpecProposals(app, { spec: "example-shop", spaces: null })) {
      const res = await server.inject({ method: "POST", url: `/api/uidesign/specs/example-shop/proposals/${q.id}/accept`, payload: {} });
      expect(res.statusCode, res.body).toBe(200);
    }
    const spec = (await loadSpec(app, "shop"))!;
    expect(spec.patterns.find((x) => x.id === "refund-apply")).toMatchObject({ title: "申请退款", body: "一屏表单" });
    expect(spec.exceptions.map((x) => x.selector)).toContain(".chart-axis");
    expect(spec.tokens.color.primary).toEqual({ light: "#0B5FFF", dark: "#5C9DFF" });
    expect(spec.rules.find((x) => x.id === "contrast")).toEqual({ id: "contrast", level: "warn", min: 3 });
    expect(spec.components.find((x) => x.name === "时间轴")?.kind).toBe("custom");
    expect(readFileSync(join(dir("example-shop"), "rules.yaml"), "utf8")).toContain("示例商城的硬规则");
  });

  it("读不了的提议当场拒绝；写文件和写 tokens 先校验", async () => {
    const bad = await callTool(ctx, "uidesign_spec_propose", { change: { kind: "token", reason: "x", path: "spacing", value: [1] } });
    expect(bad.isError).toBe(true);
    const unknown = await callTool(ctx, "uidesign_spec_propose", { change: { kind: "override", component: "Nope", reason: "x", value: { where: ".a", props: {} } } });
    expect(unknown.text).toContain("没有组件 Nope");
    const badTheme = await callTool(ctx, "uidesign_spec_propose", { change: { kind: "token", reason: "x", path: "color.text", value: { sepia: "#000" } } });
    expect(badTheme.text).toContain("color.text.sepia");
    const noSpec = await callTool({ ...ctx, spaceId: "other" }, "uidesign_spec_propose", { change: { kind: "exception", reason: "x", value: { rule: "contrast", reason: "x" } } });
    expect(noSpec.text).toContain("还没有设计规范");

    const before = readFileSync(join(dir("example-shop"), "tokens.json"), "utf8");
    const wrong = await server.inject({ method: "PUT", url: "/api/uidesign/specs/example-shop/files/tokens.json", payload: { content: "{\"space\": \"x\"}" } });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error ?? wrong.body).toContain("tokens.json");
    expect(readFileSync(join(dir("example-shop"), "tokens.json"), "utf8")).toBe(before);
    expect((await server.inject({ method: "PUT", url: "/api/uidesign/specs/example-shop/files/secrets.txt", payload: { content: "x" } })).statusCode).toBe(400);
    // A base whose change would break a spec that extends it.
    expect((await server.inject({ method: "PUT", url: "/api/uidesign/specs/base/files/rules.yaml", payload: { content: "extends: child\n" } })).statusCode).toBe(400);

    const tokens = { version: 1, color: { primary: "#123456" }, space: [0, 4, 8], radius: [2], font: { size: [12], weight: [400] }, source: { figma: { file: "demo-file" } } };
    const res = await server.inject({ method: "PUT", url: "/api/uidesign/specs/imported/tokens", payload: { tokens } });
    expect(res.statusCode, res.body).toBe(200);
    expect(readSpec(app, "imported").tokens).toMatchObject(tokens);
    const listed = (await server.inject({ url: "/api/uidesign/specs" })).json().specs;
    expect(listed.find((s: { name: string }) => s.name === "example-shop")).toMatchObject({ spaces: [{ id: "shop", name: "示例商城" }], error: null });
    expect(listed.find((s: { name: string }) => s.name === "bad-tokens").error.file).toBe("tokens.json");
    const one = (await server.inject({ url: "/api/uidesign/specs/child" })).json();
    expect(one.chain).toEqual(["child", "base"]);
    expect(one.own.components).toHaveLength(2);
    expect(one.merged.components).toHaveLength(3);
    expect(one.files["rules.yaml"]).toContain("extends: base");
  });

  it("删除页面模式和固定文件后读不到它们；一次只提交这份规范，重删返回 404", async () => {
    put("delete-pattern", { "patterns/refund.md": "---\ntitle: 退款\n---\n", "tokens.json": '{"space":[8]}' });
    commitLibrary(app.libraryDir, "test: 删除前", ["_uidesign/delete-pattern"]);
    put("delete-other", { "README.md": "项目 A 的规范" });
    expect(git(app.libraryDir, ["add", "--", "_uidesign/delete-other"]).ok).toBe(true);
    const before = git(app.libraryDir, ["rev-parse", "HEAD"]).stdout.trim();
    const url = "/api/uidesign/specs/delete-pattern";
    expect(readSpec(app, "delete-pattern").patterns).toHaveLength(1);

    const deleted = await server.inject({ method: "DELETE", url: `${url}/files/patterns/refund.md` });
    expect(deleted.statusCode, deleted.body).toBe(200);
    const { commit } = deleted.json();
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(app.libraryDir, ["rev-list", "--count", `${before}..HEAD`]).stdout.trim()).toBe("1");
    expect(git(app.libraryDir, ["diff", "--name-only", before, commit]).stdout.trim()).toBe("_uidesign/delete-pattern/patterns/refund.md");
    expect(git(app.libraryDir, ["diff", "--cached", "--name-only"]).stdout.trim()).toBe("_uidesign/delete-other/README.md");
    const read = (await server.inject({ url })).json();
    expect(read.merged.patterns).toEqual([]);
    expect(read.files).not.toHaveProperty(["patterns/refund.md"]);
    expect((await server.inject({ method: "DELETE", url: `${url}/files/patterns/refund.md` })).statusCode).toBe(404);
    expect((await server.inject({ method: "DELETE", url: `${url}/files/tokens.json` })).statusCode).toBe(200);
    expect(readSpec(app, "delete-pattern").tokens.space).toEqual([]);
    expect((await server.inject({ method: "DELETE", url: `${url}/files/tokens.json` })).statusCode).toBe(404);
  });

  it("继承者读不了时不删文件，也不提交", async () => {
    put("delete-base", { "README.md": "退款规范" });
    put("delete-child", { "rules.yaml": "extends: delete-base\n", "tokens.json": '{"space":"不是数组"}' });
    const before = git(app.libraryDir, ["rev-parse", "HEAD"]).stdout.trim();
    const res = await server.inject({ method: "DELETE", url: "/api/uidesign/specs/delete-base/files/README.md" });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("delete-child");
    expect(res.body).toContain("tokens.json");
    expect(readFileSync(join(dir("delete-base"), "README.md"), "utf8")).toBe("退款规范");
    expect(git(app.libraryDir, ["rev-parse", "HEAD"]).stdout.trim()).toBe(before);
  });

  it("没有编辑能力或看不到规范的人不能删文件", async () => {
    await createUser(app, { id: "refund-reader", name: "小林" });
    await addMember(app, "shop", "refund-reader", "reader");
    const url = "/api/uidesign/specs/example-shop/files/README.md";
    expect((await server.inject({ method: "DELETE", url, headers: await headersOf("refund-reader") })).statusCode).toBe(403);
    await createUser(app, { id: "refund-outsider", name: "小王" });
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,'uidesign.spec.edit','global','','allow','0','owner','0')", "refund-outsider");
    expect((await server.inject({ method: "DELETE", url, headers: await headersOf("refund-outsider") })).statusCode).toBe(404);
    expect(existsSync(join(dir("example-shop"), "README.md"))).toBe(true);
  });

  it("不能删除页面模式或自有块引用的样板，包括继承者引用的样板", async () => {
    const rel = "patterns/samples/refund.json";
    put("sample-base", { [rel]: "{}", "patterns/samples/unused.json": "{}" });
    put("sample-child", {
      "rules.yaml": "extends: sample-base\n",
      "patterns/refund.md": `---\ntitle: 退款列表\nsample: ${rel}\n---\n`,
      "components.yaml": `- name: 数据卡片\n  kind: custom\n  sample: ${rel}\n`,
    });
    const url = "/api/uidesign/specs/sample-base/files";
    expect(readSpec(app, "sample-child").patterns[0].sample).toBe(rel);
    const res = await server.inject({ method: "DELETE", url: `${url}/${rel}` });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("sample-child");
    expect(res.body).toContain("退款列表");
    expect(res.body).toContain("数据卡片");
    expect(existsSync(join(dir("sample-base"), rel))).toBe(true);
    expect((await server.inject({ method: "DELETE", url: `${url}/patterns/samples/unused.json` })).statusCode).toBe(200);
    expect(existsSync(join(dir("sample-base"), "patterns/samples/unused.json"))).toBe(false);
  });
});
