import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { commitLibrary } from "../../../src/core/git.ts";
import { createSpace, getSpace, setSpaceParent, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER } from "../../../src/core/users.ts";
import { lintWorkspaces } from "../../../src/loops/uidesign/lint.ts";
import { saveProbe } from "../../../src/loops/uidesign/probe/store.ts";
import { listSpecProposals, proposeSpecChange } from "../../../src/loops/uidesign/spec-proposals.ts";
import { pageWhere, scopeTakes } from "../../../src/loops/uidesign/spec-scope.ts";
import { loadSpec, spaceSpecs, specNameFor, specSpaces, visibleSpecs } from "../../../src/loops/uidesign/spec.ts";
import type { Probe, ProbeNode } from "../../../src/loops/uidesign/types.ts";
import type { WalkAnswer } from "../../../src/loops/uidesign/walk.ts";
import { registerUiDesignWalkRoutes } from "../../../src/loops/uidesign/http/walk.ts";
import { testApp } from "../../helpers.ts";

const FIXTURES = join(import.meta.dirname, "../../fixtures", "uidesign");
const MOBILE = { spec: "example-shop-mobile", label: "移动端 H5", paths: ["wap/**", "libs/h5_lib"], pages: ["/m/**", "*.m.example.test/**"], maxWidth: 500 };

describe("一个空间按目录和页面用几份设计规范", async () => {
  const app = await testApp();
  const web = Fastify();
  registerUiDesignWalkRoutes(web, app, (req) => String(req.headers["x-user"] ?? OWNER));
  const ctx: ToolContext = { app, userId: OWNER, runId: null, spaceId: "shop", spaces: null, actor: "agent", tools: null };
  const dirs: string[] = [];

  beforeAll(async () => {
    cpSync(join(FIXTURES, "example-spec"), join(app.libraryDir, "_uidesign", "example-shop"), { recursive: true });
    cpSync(join(FIXTURES, "example-spec-mobile"), join(app.libraryDir, "_uidesign", "example-shop-mobile"), { recursive: true });
    commitLibrary(app.libraryDir, "test: specs");
    await createSpace(app, { id: "shop", name: "示例商城" });
    await updateSpace(app, "shop", { settings: { uidesign: { spec: "example-shop", specs: [MOBILE] }, sites: [{ host: "shop.example.test" }, { host: "shop.m.example.test" }] } });
    const repoDir = mkdtempSync(join(tmpdir(), "omem-specscope-repo-"));
    dirs.push(repoDir);
    await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: repoDir });
    await setSpaceParent(app, "shop-web", "shop");
    await createSpace(app, { id: "project-a", name: "项目 A" });
  });
  afterAll(async () => {
    await web.close();
    app.db.close();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  describe("匹配", () => {
    it("目录名和 glob、页面路径和主机/路径两种写法、视口宽度上限", () => {
      expect(scopeTakes(MOBILE, { file: "wap/src/pages/refund.vue" })).toBe(true);
      expect(scopeTakes(MOBILE, { file: "libs/h5_lib/button.less" })).toBe(true);
      expect(scopeTakes(MOBILE, { file: "libs/h5_lib" })).toBe(true);
      expect(scopeTakes(MOBILE, { file: "libs/h5_library/x.css" })).toBe(false);
      expect(scopeTakes(MOBILE, { file: "apps/admin/src/a.vue" })).toBe(false);
      expect(scopeTakes(MOBILE, { file: "./wap/a.css" })).toBe(true);
      // A file goes by folders only: a narrow viewport does not make a PC file mobile.
      expect(scopeTakes(MOBILE, { file: "apps/a.vue", width: 375 })).toBe(false);
      expect(scopeTakes(MOBILE, { page: "/m/refund/1" })).toBe(true);
      expect(scopeTakes(MOBILE, { page: "/m" })).toBe(true);
      expect(scopeTakes(MOBILE, { page: "https://shop.example.test/m/refund?x=1#top" })).toBe(true);
      expect(scopeTakes(MOBILE, { page: "https://shop.m.example.test/refund/1" })).toBe(true);
      expect(scopeTakes(MOBILE, { page: "https://shop.example.test/refund/1" })).toBe(false);
      // A host glob needs a whole address.
      expect(scopeTakes(MOBILE, { page: "/refund/1" })).toBe(false);
      expect(scopeTakes(MOBILE, { page: "https://shop.example.test/refund/1", width: 375 })).toBe(true);
      expect(scopeTakes(MOBILE, { page: "https://shop.example.test/refund/1", width: 500 })).toBe(true);
      expect(scopeTakes(MOBILE, { page: "https://shop.example.test/refund/1", width: 501 })).toBe(false);
      // An omem preview is the page inside it.
      expect(pageWhere("http://127.0.0.1:4327/pv/pv123/m/refund", 1440)).toEqual({ page: "/m/refund", width: 1440 });
    });

    it("靠前的先中，都不中用默认那份；不给位置时和原来一样是默认那份", async () => {
      const first = { spec: "first-one", paths: ["wap/special/**"] };
      await updateSpace(app, "project-a", { settings: { uidesign: { spec: "example-shop", specs: [first, MOBILE] } } });
      expect((await specNameFor(app, "project-a", { file: "wap/special/a.css" }))?.name).toBe("first-one");
      expect(await specNameFor(app, "project-a", { file: "wap/a.css" })).toMatchObject({ name: "example-shop-mobile", label: "移动端 H5", from: "project-a" });
      expect(await specNameFor(app, "project-a", { file: "apps/a.css" })).toEqual({ name: "example-shop", from: "project-a" });
      expect(await specNameFor(app, "project-a")).toEqual({ name: "example-shop", from: "project-a" });
      expect((await loadSpec(app, "project-a"))?.name).toBe("example-shop");
      expect((await loadSpec(app, "project-a", { page: "/m/x" }))?.name).toBe("example-shop-mobile");
      // Only scoped specs, no default: a place none covers has no spec.
      await updateSpace(app, "project-a", { settings: { uidesign: { specs: [MOBILE] } } });
      expect(await specNameFor(app, "project-a")).toBeNull();
      expect(await specNameFor(app, "project-a", { file: "apps/a.css" })).toBeNull();
      expect(await spaceSpecs(app, "project-a")).toEqual([{ name: "example-shop-mobile", label: "移动端 H5", paths: MOBILE.paths, pages: MOBILE.pages, maxWidth: 500, default: false, from: "project-a" }]);
      await updateSpace(app, "project-a", { settings: {} });
    });

    it("仓库沿用业务空间的 specs；仓库自己有设置时整个用自己的，不和上一级混合", async () => {
      expect(await specNameFor(app, "shop-web", { file: "wap/a.css" })).toMatchObject({ name: "example-shop-mobile", from: "shop" });
      expect(await specNameFor(app, "shop-web")).toEqual({ name: "example-shop", from: "shop" });
      expect((await spaceSpecs(app, "shop-web")).map((s) => [s.name, s.default])).toEqual([["example-shop-mobile", false], ["example-shop", true]]);
      await updateSpace(app, "shop-web", { settings: { ...(await getSpace(app, "shop-web")).settings, uidesign: { spec: "example-shop" } } });
      expect(await specNameFor(app, "shop-web", { file: "wap/a.css" })).toEqual({ name: "example-shop", from: "shop-web" });
      expect(await spaceSpecs(app, "shop-web")).toEqual([{ name: "example-shop", default: true, from: "shop-web" }]);
      await updateSpace(app, "shop-web", { settings: { ...(await getSpace(app, "shop-web")).settings, uidesign: { specs: [MOBILE] } } });
      // Its own scoped specs and no default: the business space's default does not come in.
      expect(await specNameFor(app, "shop-web", { file: "apps/a.css" })).toBeNull();
      const { uidesign: _u, ...rest } = (await getSpace(app, "shop-web")).settings;
      await updateSpace(app, "shop-web", { settings: rest });
      expect((await specNameFor(app, "shop-web", { file: "apps/a.css" }))?.name).toBe("example-shop");
    });

    it("保存时校验规范名、glob 和视口宽度；指到还没建的规范照样能存", async () => {
      const save = (specs: unknown) => () => updateSpace(app, "project-a", { settings: { uidesign: { specs } } });
      await expect(save([{ spec: "Bad Name", paths: ["wap/**"] }])).rejects.toThrow(/按目录或页面用的设计规范有误：uidesign\.specs\[0\]\.spec/);
      await expect(save([{ spec: "mobile", paths: [" "] }])).rejects.toThrow(/uidesign\.specs\[0\]\.paths\[0\]/);
      await expect(save([{ spec: "mobile", paths: ["../x/**"] }])).rejects.toThrow(/相对路径/);
      await expect(save([{ spec: "mobile", maxWidth: -1 }])).rejects.toThrow(/正数/);
      await expect(save([{ spec: "mobile" }])).rejects.toThrow(/至少写目录、页面地址、视口宽度上限中的一项/);
      await expect(save([{ spec: "mobile", paths: ["wap/**"], extra: 1 }])).rejects.toThrow(/uidesign\.specs/);
      await save([{ spec: "not-built-yet", label: " 小程序 ", pages: ["/mini/**"] }])();
      expect((await getSpace(app, "project-a")).settings.uidesign).toEqual({ specs: [{ spec: "not-built-yet", label: "小程序", pages: ["/mini/**"] }] });
      expect(await loadSpec(app, "project-a", { page: "/mini/a" })).toBeNull();
      await updateSpace(app, "project-a", { settings: {} });
    });

    it("成员能看到按范围用的那份；规范列表写出它在哪个空间按什么范围用", async () => {
      await createUser(app, { id: "xiaowang", name: "小王" });
      await addMember(app, "shop-web", "xiaowang", "reader");
      const seen = (await visibleSpecs(app, "xiaowang"))!;
      expect([...seen].sort()).toEqual(["example-shop", "example-shop-mobile"]);
      expect((await specSpaces(app)).get("example-shop-mobile")).toEqual([{ id: "shop", name: "示例商城", default: false, label: "移动端 H5", paths: MOBILE.paths, pages: MOBILE.pages, maxWidth: 500 }]);
      expect((await specSpaces(app)).get("example-shop")).toEqual([{ id: "shop", name: "示例商城", default: true }]);
    });
  });

  describe("源码检查", () => {
    /** PC files and mobile files with the same 15px: on the mobile scale, off the PC one. */
    function workspace(files: Record<string, string>) {
      const dir = mkdtempSync(join(tmpdir(), "omem-specscope-ws-"));
      dirs.push(dir);
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        writeFileSync(join(dir, rel), text);
      }
      return dir;
    }
    const FIFTEEN = ".title {\n  font-size: 15px;\n}\n";

    it("每个文件按自己的路径用规范，分组各查各的", async () => {
      const dir = workspace({ "apps/admin/a.css": FIFTEEN, "apps/admin/b.css": FIFTEEN, "wap/src/c.css": FIFTEEN, "libs/h5_lib/d.css": FIFTEEN });
      const out = await lintWorkspaces(app, [{ dir, space: "shop-web" }], { paths: ["apps", "wap", "libs"], all: true });
      const files = (rule: string) => out.result!.findings.filter((f) => f.rule === rule).map((f) => f.file).sort();
      expect(files("font-scale")).toEqual(["apps/admin/a.css", "apps/admin/b.css"]);
      expect(out.result!.files).toBe(4);
      expect(out.roots[0]).toMatchObject({ spec: expect.stringMatching(/^(example-shop,example-shop-mobile|example-shop-mobile,example-shop)$/), unmatched: 0 });
      expect(out.roots[0].groups).toEqual(expect.arrayContaining([{ spec: "example-shop", files: 2 }, { spec: "example-shop-mobile", label: "移动端 H5", files: 2 }]));
      expect(out.text).toContain("规范 example-shop-mobile（移动端 H5）：查了 2 个文件，没有发现问题。");
      expect(out.text).toMatch(/规范 example-shop：查了 2 个文件，2 处问题/);
    });

    it("没有对应规范的文件不查，末尾写明", async () => {
      await updateSpace(app, "project-a", { settings: { uidesign: { specs: [MOBILE] } } });
      const dir = workspace({ "apps/a.css": FIFTEEN, "wap/b.css": ".b {\n  font-size: 16px;\n}\n" });
      const out = await lintWorkspaces(app, [{ dir, space: "project-a" }], { paths: ["apps", "wap"], all: true });
      expect(out.result!.findings.map((f) => [f.file, f.rule])).toEqual([["wap/b.css", "font-scale"]]);
      expect(out.roots[0]).toMatchObject({ spec: "example-shop-mobile", unmatched: 1 });
      expect(out.text).toContain("另有 1 个文件没有对应的设计规范，没有查：apps/a.css");
      // Nothing covered at all: not checked, said why.
      const none = await lintWorkspaces(app, [{ dir, space: "project-a" }], { paths: ["apps"], all: true });
      expect(none.result).toBeNull();
      expect(none.roots[0]).toMatchObject({ note: "no-spec", unmatched: 1 });
      await updateSpace(app, "project-a", { settings: {} });
    });

    it("空间只有一份规范时和原来一样", async () => {
      await updateSpace(app, "project-a", { settings: { uidesign: { spec: "example-shop" } } });
      const dir = workspace({ "wap/a.css": FIFTEEN });
      const out = await lintWorkspaces(app, [{ dir, space: "project-a" }], { paths: ["wap"], all: true });
      expect(out.roots[0]).toEqual({ space: "project-a", result: expect.anything(), spec: "example-shop" });
      expect(out.text).toMatch(/^整个文件：查了 1 个文件，1 处问题/);
      await updateSpace(app, "project-a", { settings: {} });
    });
  });

  describe("页面检查和走查", () => {
    const node = (id: string, fields: Partial<ProbeNode> = {}): ProbeNode => ({ id, sel: `.${id}`, tag: "div", box: [0, 0, 240, 40], style: {}, children: [], ...fields });
    const ROOT = node("n0", { sel: "body", tag: "body", children: [node("t", { sel: "body > p.title", tag: "p", text: "申请退款", style: { fontSize: 15 } })] });
    const probeAt = (url: string, width: number): Probe => ({ source: "server", url, viewport: [width, 800], dpr: 1, at: new Date().toISOString(), root: ROOT });
    const fontFindings = (text: string) => /font-scale/.test(text);

    it("页面检查按快照的地址和视口宽度选规范；spec 参数盖过；不在清单里的报错并列出可选的", async () => {
      const pc = saveProbe(app, null, probeAt("https://shop.example.test/refund/1", 1440), "shop");
      const r1 = await callTool(ctx, "uidesign_check", { probe: pc });
      expect(r1.isError, r1.text).toBe(false);
      expect(r1.text).toContain("用的是默认的规范 example-shop");
      expect(fontFindings(r1.text)).toBe(true);

      const narrow = saveProbe(app, null, probeAt("https://shop.example.test/refund/1", 375), "shop");
      const r2 = await callTool(ctx, "uidesign_check", { probe: narrow });
      expect(r2.text).toContain("按页面地址和视口宽度选的（移动端 H5）规范 example-shop-mobile");
      expect(r2.text).toContain("规范 example-shop-mobile）");
      expect(fontFindings(r2.text)).toBe(false);

      const byPath = saveProbe(app, null, probeAt("https://shop.example.test/m/refund/1", 1440), "shop");
      expect((await callTool(ctx, "uidesign_check", { probe: byPath })).text).toContain("规范 example-shop-mobile");

      const forced = await callTool(ctx, "uidesign_check", { probe: narrow, spec: "example-shop", target: "退款详情 · 指定 PC" });
      expect(forced.text).toContain("用的是指定的规范 example-shop");
      expect(fontFindings(forced.text)).toBe(true);

      const wrong = await callTool(ctx, "uidesign_check", { probe: narrow, spec: "other-spec" });
      expect(wrong.isError).toBe(true);
      expect(wrong.text).toContain("规范 other-spec 不是这个空间能用的；可选：example-shop-mobile（移动端 H5：wap/**、libs/h5_lib、/m/**、*.m.example.test/**、视口 ≤500px）、example-shop（默认）");
    });

    it("走查按地址和扩展报的视口选，返回用的那份和可选清单；可以指定", async () => {
      const post = async (payload: Record<string, unknown>) => {
        const res = await web.inject({ method: "POST", url: "/api/uidesign/walk", payload });
        return { status: res.statusCode, body: res.json() as WalkAnswer & { message?: string } };
      };
      const pc = await post({ url: "https://shop.example.test/refund/1" });
      expect(pc.body).toMatchObject({ state: "ready", spec: "example-shop" });
      if (pc.body.state !== "ready") throw new Error("not ready");
      expect(pc.body.specs.map((s) => [s.name, s.default])).toEqual([["example-shop-mobile", false], ["example-shop", true]]);
      expect((await post({ url: "https://shop.example.test/refund/1", width: 390 })).body).toMatchObject({ state: "ready", spec: "example-shop-mobile" });
      expect((await post({ url: "https://shop.m.example.test/refund/1" })).body).toMatchObject({ state: "ready", spec: "example-shop-mobile" });
      expect((await post({ url: "https://shop.m.example.test/refund/1", spec: "example-shop" })).body).toMatchObject({ state: "ready", spec: "example-shop" });

      // With the probe: its own viewport picks.
      const probe = JSON.stringify({ ok: true, url: "https://shop.example.test/refund/9", title: "退款", viewport: [375, 800], dpr: 2, root: ROOT, nodes: 2, truncated: false, notes: [] });
      const done = await post({ url: "https://shop.example.test/refund/9", probe });
      expect(done.body).toMatchObject({ state: "done", spec: "example-shop-mobile" });
      if (done.body.state !== "done") throw new Error("not done");
      expect(done.body.findings.some((f) => f.rule === "font-scale")).toBe(false);

      const bad = await post({ url: "https://shop.example.test/refund/1", spec: "other-spec" });
      expect(bad.status).toBe(400);
    });
  });

  describe("读规范、提议例外", () => {
    it("uidesign_spec：先列几份和范围再给默认那份；spec 或 for 选其中一份", async () => {
      const all = await callTool(ctx, "uidesign_spec", {});
      expect(all.text).toContain("这个空间能用 2 份设计规范");
      expect(all.text).toContain("- example-shop-mobile：移动端 H5：wap/**");
      expect(all.text).toContain("- example-shop：默认");
      expect(all.text).toContain("下面是默认那份");
      const forFile = await callTool(ctx, "uidesign_spec", { for: "wap/src/pages/refund.vue", part: "tokens" });
      expect(forFile.text).toContain("17");
      expect(forFile.text).not.toContain("这个空间能用");
      const forPage = await callTool(ctx, "uidesign_spec", { for: "https://shop.example.test/refund/1", part: "tokens" });
      expect(forPage.text).toContain("24");
      const named = await callTool(ctx, "uidesign_spec", { spec: "example-shop-mobile", part: "readme" });
      expect(named.text).toContain("移动端 H5");
      expect((await callTool(ctx, "uidesign_spec", { spec: "nope" })).isError).toBe(true);
    });

    it("例外按它的文件或页面落到对应的那份；spec 可以指这个空间能用的任意一份", async () => {
      const by = { userId: OWNER, runId: null, conversationId: null };
      const ex = (value: Record<string, string>) => ({ kind: "exception" as const, reason: "活动页的大促字号", value: { rule: "font-scale" as const, reason: "活动页", ...value } });
      expect((await proposeSpecChange(app, { space: "shop-web", change: ex({ file: "wap/src/promo.css" }) }, by)).spec).toBe("example-shop-mobile");
      expect((await proposeSpecChange(app, { space: "shop-web", change: ex({ page: "/m/promo" }) }, by)).spec).toBe("example-shop-mobile");
      expect((await proposeSpecChange(app, { space: "shop-web", change: ex({ file: "apps/admin/promo.css" }) }, by)).spec).toBe("example-shop");
      expect((await proposeSpecChange(app, { space: "shop-web", spec: "example-shop-mobile", change: { kind: "rule", reason: "移动端先放宽", value: { id: "raw-control", level: "off" } } }, by)).spec).toBe("example-shop-mobile");
      await expect(() => proposeSpecChange(app, { space: "project-a", spec: "example-shop-mobile", change: { kind: "rule", reason: "x", value: { id: "raw-control", level: "off" } } }, by)).rejects.toThrow(/还没有设计规范/);
      expect((await listSpecProposals(app, { spec: "example-shop-mobile", spaces: null })).length).toBe(3);
    });
  });
});
