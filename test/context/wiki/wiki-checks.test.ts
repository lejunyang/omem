import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace, relateSpaces, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../src/core/users.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { checkPageWrite, citeIssues, codeRefIssues, lostEntries, HARD_LENGTH, mermaidIssues, staleCodeIndexes, textLength } from "../../../src/context/wiki/checks.ts";
import { pageBase, readPage, writePage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
await createSpace(app, { id: "biz", name: "业务 A", kind: "project" });
await createSpace(app, { id: "biz2", name: "业务 B", kind: "project" });
await createSpace(app, { id: "repo", name: "后端仓库", kind: "repo" });
await createSpace(app, { id: "wt", name: "交办分支", kind: "worktree" });
await updateSpace(app, "wt", { settings: { repo: "repo" } });
await createSpace(app, { id: "secret", name: "内部", kind: "project" });
await relateSpaces(app, "biz", "repo", { origin: "owner" });
await relateSpaces(app, "biz", "biz2", { origin: "owner" });
const src = async (spaceId: string, uri: string, text: string, kind: "doc" | "code" = "doc") => (await upsertSource(app, { spaceId, kind, uri, title: uri, text })).id;
const rule = await src("biz", "docs/退款规则.md", "第一行\n第二行\n第三行");
const mine = await src("personal", "notes/退款规则.md", "第一行\n第二行\n第三行");
const branch = await src("wt", "src/refund/apply.ts", "export function applyRefund() {\n  return 1;\n}\n", "code");
const code = await src("repo", "src/refund/apply.ts", "export function applyRefund() {\n  return 1;\n}\n", "code");
const hidden = await src("secret", "plan.md", "内部方案");
await run(app.db, "insert into symbols(source_id,space_id,name,qname,kind,line_start,line_end,exported) values(?,?,?,?,?,?,?,1)", code, "repo", "applyRefund", "applyRefund", "function", 1, 3);
const page = (spaceId: string, slug: string, body: string, kind = "guide") => writePage(app, spaceId, slug, { meta: { title: slug, kind }, body }, { base: pageBase(app, spaceId, slug), commit: false });
const agentCtx = async (runId: string | null, spaceId = "biz") => (await toolContextForToken(app, issueToolToken({ userId: "owner", runId, spaceId, spaces: null, tools: null, actor: "agent" })))!;
const doneRun = async () => {
  const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "biz", title: "改首页" });
  await run(app.db, "update runs set status = 'done' where id = ?", r.id);
  return r.id;
};

describe("entries a rewritten home or folder page loses", async () => {
  for (const s of ["flows/refund", "flows/ship", "cases/a", "cases/b"]) await page("biz", s, "正文");
  await page("biz", "cases/index", "排查案例", "index");
  const before = "- [[flows/refund|退款]]\n- [[flows/ship|发货]]\n- [[cases/a]]\n- [[cases/b]]\n- [[gone]]";

  it("finds pages still there that the new text neither links nor reaches through a folder index", async () => {
    const lost = await lostEntries(app, "biz", "index", "index", before, "- [[flows/refund|退款]]\n- [[cases/index|排查案例]]");
    expect(lost.map((l) => l.slug)).toEqual(["flows/ship"]);
    // A page that is not a home or folder page may drop links.
    expect(await lostEntries(app, "biz", "flows/refund", "guide", before, "")).toEqual([]);
  });

  it("共享目录只提醒、补回本次范围内全员仍能打开的页面，每次提交都重新判断", async () => {
    await createSpace(app, { id: "hub", name: "产品目录", kind: "project" });
    await createUser(app, { id: "reader-a", name: "小禾" });
    await addMember(app, "hub", "reader-a");
    await addMember(app, "biz2", "reader-a");
    await page("hub", "start", "从这里开始");
    await page("biz2", "terms", "术语");
    await page("personal", "notes/day", "私人笔记");
    await page("secret", "prep", "准备中的资料");
    const old = "[[start]]\n[术语](omem://spaces/biz2/wiki/terms.md)\n[[personal:notes/day]]\n[[secret:prep]]";
    const input = { spaceId: "hub", slug: "index", kind: "index", title: "导览", before: old, body: "从产品流程开始。", readable: null, restoreLost: false };
    const first = await checkPageWrite(app, input);
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0].text).toContain("biz2");
    expect(first.errors[0].text).not.toMatch(/notes\/day|secret|prep/);
    const limited = await checkPageWrite(app, { ...input, readable: ["hub"], restoreLost: true });
    expect(limited.body).toContain("start");
    expect(limited.body).not.toMatch(/terms|notes\/day|prep/);
    await removeMember(app, "biz2", "reader-a");
    const second = await checkPageWrite(app, { ...input, restoreLost: true });
    expect(second.body).toEqual(limited.body);
    expect(second.notes.join(" ")).not.toMatch(/terms|notes\/day|prep/);
    expect((await lostEntries(app, "personal", "index", "index", "[[notes/day]]", "")).map(p => p.slug)).toEqual(["notes/day"]);
  });

  it("write_page refuses the first time in a run, puts them back the second time, and at once outside a run", async () => {
    await page("biz", "index", before, "index");
    const runId = await doneRun();
    const args = { base: (await readPage(app, "biz", "index")).revision, page: "index", title: "首页", kind: "index", summary: "s", body: "- [[flows/refund|退款]]" };
    const first = await callTool(await agentCtx(runId), "write_page", args);
    expect(first.isError).toBe(true);
    expect(first.text).toContain("flows/ship");
    expect((await readPage(app, "biz", "index")).body).toContain("[[flows/ship");
    const second = await callTool(await agentCtx(runId), "write_page", args);
    expect(second.isError, second.text).toBe(false);
    expect(second.text).toContain("已补在页尾");
    const body = (await readPage(app, "biz", "index")).body;
    expect(body).toContain("## 其他页面");
    expect(body).toContain("[flows/ship](./flows/ship.md)");
    expect((await getRun(app, runId)).output.writeChecks).toEqual({ rejected: { "lost-entries": 1 }, restored: 1 });
    // Outside a run nobody would see a refusal: they go back at once.
    await page("biz", "cases/index", "排查案例", "index");
    await page("biz", "cases/index", "- [[cases/a]]\n- [[cases/b]]", "index");
    const direct = await callTool(await agentCtx(null), "write_page", { base: (await readPage(app, "biz", "cases/index")).revision, page: "cases/index", title: "排查案例", kind: "index", summary: "s", body: "- [[cases/a]]" });
    expect(direct.isError, direct.text).toBe(false);
    expect((await readPage(app, "biz", "cases/index")).body).toContain("[cases/b](./b.md)");
  });
});

describe("citations", () => {
  it("accepts a citation in the page's own space with lines that exist", async () => {
    expect(await citeIssues(app, "biz", `见 [规则](src:${rule}#L1-L3)`)).toEqual([]);
    // A personal page may cite the owner's personal notes.
    expect(await citeIssues(app, "personal", `见 [笔记](src:${mine}#L1-L2)`)).toEqual([]);
  });

  it("turns away lines past the end, originals that are not there or were deleted", async () => {
    expect((await citeIssues(app, "biz", `[规则](src:${rule}#L2-L9)`))[0]).toMatchObject({ kind: "cite-range" });
    expect((await citeIssues(app, "biz", `[x](src:s_nothere#L1)`))[0]).toMatchObject({ kind: "cite-missing" });
  });

  it("turns away personal and temporary branch originals on a shared page, pointing at the same one in the business space", async () => {
    const personal = await citeIssues(app, "biz", `[笔记](src:${mine}#L1-L2)`);
    expect(personal[0]).toMatchObject({ kind: "cite-unreachable" });
    expect(personal[0].text).toContain(`src:${rule}`);
    const fromBranch = await citeIssues(app, "biz", `[代码](src:${branch}#L1-L3)`);
    expect(fromBranch[0].text).toContain("临时分支");
    expect(fromBranch[0].text).toContain(`src:${code}`);
  });

  it("turns away an original some readers of the page cannot open", async () => {
    expect(await citeIssues(app, "biz", `[方案](src:${hidden}#L1)`)).toEqual([]);
    await createUser(app, { id: "xiaowang", name: "小王" });
    await addMember(app, "biz", "xiaowang", "reader");
    expect((await citeIssues(app, "biz", `[方案](src:${hidden}#L1)`))[0]).toMatchObject({ kind: "cite-unreachable" });
    await addMember(app, "secret", "xiaowang", "reader");
    expect(await citeIssues(app, "biz", `[方案](src:${hidden}#L1)`)).toEqual([]);
  });
});

describe("code named in plain text", () => {
  it("asks for a src: citation where the index has the file or the symbol", async () => {
    const r = await codeRefIssues(app, "biz", "退款入口在 src/refund/apply.ts:1-3，由 `applyRefund()` 处理。", ["biz", "repo"]);
    expect(r.issues.map((i) => i.kind)).toEqual(["plain-code", "plain-code"]);
    expect(r.issues[0].text).toContain(`src:${code}#L1-L3`);
    expect(r.issues[1].text).toContain("applyRefund");
  });

  it("leaves cited code, short words and code blocks alone, and reports what the index does not have", async () => {
    const ok = await codeRefIssues(app, "biz", `入口 [apply.ts:1](src:${code}#L1-L3) 里的 \`applyRefund\`，\`id\` 字段。\n\n\`\`\`\nsrc/refund/apply.ts:2\n\`\`\``, ["biz", "repo"]);
    expect(ok.issues).toEqual([]);
    expect((await codeRefIssues(app, "biz", "见 lib/missing.go:12", ["biz", "repo"])).unresolved).toEqual(["lib/missing.go:12"]);
  });
});

describe("length and the same topic elsewhere", () => {
  it("turns away a page past the hard limit, not an index page", async () => {
    const long = "这是一句话。".repeat(Math.ceil(HARD_LENGTH / 5));
    expect(textLength(long)).toBeGreaterThan(HARD_LENGTH);
    const base = { spaceId: "biz", title: "长", before: null, readable: null, restoreLost: false };
    expect((await checkPageWrite(app, { ...base, slug: "flows/long", kind: "guide", body: long })).errors.map((e) => e.kind)).toContain("too-long");
    expect((await checkPageWrite(app, { ...base, slug: "flows/index", kind: "index", body: long })).errors).toEqual([]);
  });

  it("tells the writer of a new page that a related space has one on the same topic", async () => {
    await page("biz2", "guides/refund-rules", "正文");
    await run(app.db, "update pages set title = '退款规则' where id = 'biz2/guides/refund-rules'");
    const r = await checkPageWrite(app, { spaceId: "biz", slug: "guides/refund", kind: "guide", title: "退款规则", body: "正文", before: null, readable: null, restoreLost: false });
    expect(r.notes.join("")).toContain("biz2:guides/refund-rules");
  });

  it("submit_plan asks why a page is written again here, and records topics linked instead", async () => {
    const plan = await createRun(app, { userId: "owner", kind: "wiki-plan", spaceId: "biz", title: "规划" });
    await run(app.db, "update runs set status = 'done' where id = ?", plan.id);
    const ctx = await agentCtx(plan.id);
    const p = { slug: "guides/refund", title: "退款规则", kind: "guide", question: "怎么退？", outline: "按一次退款讲", entry_points: [] };
    expect(await callTool(ctx, "submit_plan", { pages: [{ ...p, slug: "A+/refund" }] })).toMatchObject({ isError: true, text: expect.stringContaining("页面路径不合法：A+/refund（只能用文字、数字") });
    const refused = await callTool(ctx, "submit_plan", { pages: [p] });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("biz2:guides/refund-rules");
    const ok = await callTool(ctx, "submit_plan", { pages: [{ ...p, overlap: { pages: ["biz2:guides/refund-rules"], decision: "write-here", reason: "本空间只讲 A 业务特有的退款入口" } }] });
    expect(ok.isError, ok.text).toBe(false);
    const linked = await callTool(ctx, "submit_plan", { pages: [], reuse: [{ topic: "退款规则", page: "biz2:guides/refund-rules", reason: "那边已经讲全" }] });
    expect(linked.text).toContain("1 个主题链接到相关空间");
    expect((await getRun(app, plan.id)).output.reuse).toHaveLength(1);
  });
});

describe("diagrams", () => {
  const page = (diagram: string) => `开头一句。\n\n\`\`\`mermaid\n${diagram}\n\`\`\`\n`;
  it("turns away mermaid that mermaid itself cannot parse, saying on which line", async () => {
    // Unquoted parentheses in a node or an edge label, and a label starting with / (read as a shape).
    const paren = await mermaidIssues(page("flowchart TD\n  A[调用 apply(order)] --> B[完成]"));
    expect(paren).toHaveLength(1);
    expect(paren[0].text).toContain("正文第 5 行");
    expect((await mermaidIssues(page("flowchart TD\n  A -->|成功(200)| B"))).length).toBe(1);
    expect((await mermaidIssues(page("flowchart TD\n  A[/api/refund 接口] --> B[完成]"))).length).toBe(1);
    expect((await mermaidIssues(page("flowchart TD\n  A --> "))).length).toBe(1);
  }, 60000);

  it("lets through what draws: quoted text, a slash inside a label, a parallelogram with a line break, other diagram types", async () => {
    for (const ok of [
      "flowchart TD\n  A[\"调用 apply(order)\"] --> B[完成]",
      "flowchart TD\n  A[退款/取消] --> B[完成]",
      // Checked with mermaid 11's parser: <br/> inside [/…/] parses.
      "flowchart TD\n  A[/输入<br/>订单号/] --> B[完成]",
      "sequenceDiagram\n  A->>B: 申请退款",
    ])
      expect(await mermaidIssues(page(ok))).toEqual([]);
    expect(await mermaidIssues("没有图的页面")).toEqual([]);
  }, 60000);

  it("write_page refuses a page whose diagram will not draw", async () => {
    const r = await callTool({ ...await agentCtx(null), role: "wiki-writer" }, "write_page", { page: "flows/diagram", title: "图", summary: "s", body: page("flowchart TD\n  A[调用 f(x)] --> B") + `[说明](src:${rule}#L1)` });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("mermaid");
  }, 60000);
});

describe("the code index", () => {
  it("finds a repository whose index is behind its checkout or was never built", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-repo-"));
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...a], { cwd: dir });
    git("init", "-q");
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    git("add", ".");
    git("commit", "-qm", "one");
    await createSpace(app, { id: "repo2", name: "前端仓库", kind: "repo", rootPath: dir });
    expect((await staleCodeIndexes(app, ["repo2"]))[0].reason).toContain("还没有建过索引");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir }).toString().trim();
    await updateSpace(app, "repo2", { settings: { lastSync: "2026-10-19T00:00:00.000Z", commit: head } });
    expect(await staleCodeIndexes(app, ["repo2"])).toEqual([]);
    writeFileSync(join(dir, "b.ts"), "export const b = 2;\n");
    git("add", ".");
    git("commit", "-qm", "two");
    expect((await staleCodeIndexes(app, ["repo2"]))[0].reason).toContain("索引停在 2026-10-19");
  });
});
