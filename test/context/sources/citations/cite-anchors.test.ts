import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { recordReview } from "../../../../src/loops/coding/review/review.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { dropWorktreeSpace, indexWorktree } from "../../../../src/loops/coding/branch/worktree-index.ts";
import { all, one } from "../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { anchorSummary, citeText, findingHolder, gitBlobId, holderAnchors, type Anchor } from "../../../../src/context/sources/links/cite-anchors.ts";
import { mergeSources } from "../../../../src/context/sources/links/duplicates.ts";
import { deleteSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { pageBase, writePage } from "../../../../src/context/wiki/store.ts";
import { testApp } from "../../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: null, actor: "agent" };
const read = async (args: Record<string, unknown>) => (await callTool(ctx, "read_source", args)).text;

await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });

const refund = [
  "export function refund(order) {",
  "  if (order.paid) {",
  "    return issueRefund(order.id);",
  "  }",
  "  return null;",
  "}",
].join("\n");

async function code(uri: string, text: string, spaceId = "shop") {
  return (await upsertSource(app, { spaceId, kind: "code", uri, title: uri, text })).id;
}

/** A review finding of a coding run, citing `cite`; returns its holder. */
async function finding(cite: string, space = "shop") {
  const r = await createRun(app, { userId: "owner", kind: "code", spaceId: space, title: "示例退款改造", input: { task: "退款改造", repos: [space] } });
  await recordReview(app, { codeRunId: r.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "发现问题",
    findings: [{ severity: "major", title: "退款没有检查状态", detail: `已支付分支直接退款，见 [退款](${cite})`, suggestion: "先查状态", evidence: [cite], confidence: "high" }] });
  const id = (await one<{ id: number }>(app.db, "select f.id from review_findings f join reviews v on v.id = f.review_id where v.code_run_id = ?", r.id))!.id;
  return (await findingHolder(app, id))!;
}

const anchor = async (holder: string, sourceId?: string): Promise<Anchor> => (await holderAnchors(app, holder)).find((a) => !sourceId || a.source_id === sourceId)!;

describe("citation anchors", () => {
  it("follows a cited code passage when lines are inserted above it, and translates the citation", async () => {
    const id = await code("src/refund.ts", refund);
    const m = await remember(app, { spaceId: "shop", kind: "fact", content: `已支付订单直接退款（src:${id}#L2-L4）`, sourceRefs: [`src:${id}#L2-L4`] });
    expect(await anchor(`mem:${m.id}`)).toMatchObject({ source_id: id, line_start: 2, line_end: 4, state: "same", snapshot: null });

    await code("src/refund.ts", `import { issueRefund } from "./pay";\n// 退款入口\n\n${refund}`);
    expect(await anchor(`mem:${m.id}`)).toMatchObject({ state: "moved", cur_start: 5, cur_end: 7, line_start: 2 });
    // Stored text is not rewritten; readers get the lines as they are now.
    expect((await one<{ content: string }>(app.db, "select content from memories where id = ?", m.id))!.content).toContain(`#L2-L4`);
    const out = await read({ source: `mem:${m.id}` });
    expect(out).toContain(`src:${id}#L5-L7`);
    expect(out).not.toContain(`src:${id}#L2-L4`);

    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = (await server.inject({ url: `/api/sources/${id}?from=2&to=4&holder=mem:${m.id}` })).json();
      expect(r.cite).toMatchObject({ state: "moved", lines: [2, 4], current: [5, 7], class: "current" });
    } finally { await server.close(); }
  });

  it("marks a citation whose passage was edited as changed, and keeps a record's passage", async () => {
    const id = await code("src/refund-check.ts", refund);
    const holder = await finding(`src:${id}#L2-L4`);
    expect(await anchor(holder)).toMatchObject({ state: "same", snapshot: "  if (order.paid) {\n    return issueRefund(order.id);\n  }", version: null });

    await code("src/refund-check.ts", refund.replace("issueRefund(order.id)", "issueRefund(order.id, { reason: order.reason })"));
    expect(await anchor(holder)).toMatchObject({ state: "changed", cur_start: null });
    const shown = await citeText(app, holder, `见 [退款](src:${id}#L2-L4) 和 src:${id}#L2-L4`);
    expect(shown).toContain(`[退款](src:${id}#L2-L4)（材料已改）`);
    expect(shown).toContain(`as_cited="${holder}"`);
    const cited = await read({ source: id, as_cited: holder, from: 2, to: 4 });
    expect(cited).toContain("材料已改");
    expect(cited).toContain("return issueRefund(order.id);");

    // The passage restored: found again.
    await code("src/refund-check.ts", refund);
    expect((await anchor(holder)).state).toBe("same");
    await deleteSource(app, id);
    expect((await anchor(holder)).state).toBe("gone");
  });

  it("counts each material's moved, changed and gone citations for a list's marks, within the spaces allowed", async () => {
    const a = await code("src/refund-mark.ts", refund);
    const b = await code("src/refund-mark2.ts", refund);
    const m = await remember(app, { spaceId: "shop", kind: "fact", content: `已支付订单直接退款（src:${a}#L2-L4，src:${b}#L5-L6）`, sourceRefs: [`src:${a}#L2-L4`, `src:${b}#L5-L6`] });
    const f = await finding(`src:${a}#L2-L4`);
    await code("src/refund-mark.ts", refund.replace("issueRefund(order.id)", "issueRefund(order.id, true)"));
    await code("src/refund-mark2.ts", `// 退款\n${refund}`);
    const holders = [`mem:${m.id}`, f, "mem:nothing"];
    expect(await anchorSummary(app, holders, null)).toEqual({ [`mem:${m.id}`]: { moved: 1, changed: 1, gone: 0 }, [f]: { moved: 0, changed: 1, gone: 0 } });
    expect(await anchorSummary(app, holders, ["elsewhere"])).toEqual({});
    expect(await anchorSummary(app, holders, [])).toEqual({});
    await deleteSource(app, a);
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = (await server.inject({ url: `/api/cite-anchors/summary?holders=${encodeURIComponent(holders.join(","))}` })).json();
      expect(r.holders).toEqual({ [`mem:${m.id}`]: { moved: 1, changed: 0, gone: 1 }, [f]: { moved: 0, changed: 0, gone: 1 } });
    } finally { await server.close(); }
  });

  it("keeps a review finding's cited text after the delegation's worktree index is dropped", async () => {
    const root = mkdtempSync(join(tmpdir(), "omem-cite-"));
    sh(root, "init", "-q");
    writeFileSync(join(root, "refund.ts"), "export function refund() {\n  return 0;\n}\n");
    sh(root, "add", "-A");
    sh(root, "commit", "-q", "-m", "init");
    await createSpace(app, { id: "shop-api", name: "示例订单服务", kind: "repo", rootPath: root });
    const base = sh(root, "rev-parse", "HEAD").trim();
    const run = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "退款改造", input: { task: "退款改造", repos: ["shop-api"] } });
    const path = join(app.runsDir, run.id, "work", "shop-api");
    mkdirSync(join(app.runsDir, run.id, "work"), { recursive: true });
    sh(root, "worktree", "add", "-q", "-b", `omem/${run.id}`, path, base);
    writeFileSync(join(path, "refund.ts"), "export function refund(order) {\n  if (!order.paid) return 0;\n  return pay(order);\n}\n");
    const { space } = await indexWorktree(app, run.id, { space: "shop-api", path, branch: `omem/${run.id}`, base });
    const copy = (await one<{ id: string }>(app.db, "select id from sources where space_id = ? and uri = 'refund.ts'", space))!.id;
    const holder = await finding(`src:${copy}#L2-L3`, "shop-api");
    // A worktree copy has no commit to point at: the text is kept, under the repository's space.
    expect(await anchor(holder)).toMatchObject({ space_id: "shop-api", version: null, snapshot: "  if (!order.paid) return 0;\n  return pay(order);" });

    await dropWorktreeSpace(app, space);
    expect(await one(app.db, "select 1 from sources where id = ?", copy)).toBeUndefined();
    expect(await anchor(holder)).toMatchObject({ state: "gone" });
    const cited = await read({ source: copy, as_cited: holder, from: 2, to: 3 });
    expect(cited).toContain("材料已删");
    expect(cited).toContain("    2│  if (!order.paid) return 0;");
    expect(await citeText(app, holder, `[退款](src:${copy}#L2-L3)`)).toContain("（材料已删）");

    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = (await server.inject({ url: `/api/sources/${copy}?from=2&to=3&holder=${encodeURIComponent(holder)}` })).json();
      expect(r).toMatchObject({ gone: true, cite: { state: "gone", class: "record", snapshot: "  if (!order.paid) return 0;\n  return pay(order);" } });
    } finally { await server.close(); }
  });

  it("in git mode keeps a commit and a ref instead of the text, and falls back to text for an uncommitted file", async () => {
    const root = mkdtempSync(join(tmpdir(), "omem-cite-git-"));
    sh(root, "init", "-q");
    writeFileSync(join(root, "orders.ts"), refund);
    sh(root, "add", "-A");
    sh(root, "commit", "-q", "-m", "init");
    const commit = sh(root, "rev-parse", "HEAD").trim();
    await createSpace(app, { id: "shop-orders", name: "示例订单仓库", kind: "repo", rootPath: root });
    await updateSpace(app, "shop-orders", { settings: { codeIndexState: { mode: "baseline", commit } } });
    const id = (await upsertSource(app, { spaceId: "shop-orders", kind: "code", uri: "orders.ts", title: "orders.ts", text: refund, meta: { blob: gitBlobId(refund), directoryRoot: root } })).id;
    app.config.citations.codeSnapshot = "git";
    try {
      const holder = await finding(`src:${id}#L2-L4`, "shop-orders");
      expect(await anchor(holder)).toMatchObject({ version: `git:${commit}:orders.ts`, snapshot: null, truncated: 0 });
      expect(sh(root, "rev-parse", `refs/omem/cited/${commit}`).trim()).toBe(commit);
      // Read back from Git, even after the source is gone.
      await deleteSource(app, id);
      const cited = await read({ source: id, as_cited: holder });
      expect(cited).toContain(`来自 git:${commit}:orders.ts`);
      expect(cited).toContain("    3│    return issueRefund(order.id);");

      // Not committed (the working copy as read differs from the commit): the text is kept.
      const edited = refund.replace("return null;", "return { refunded: false };");
      const id2 = (await upsertSource(app, { spaceId: "shop-orders", kind: "code", uri: "orders-local.ts", title: "orders-local.ts", text: edited })).id;
      const h2 = await finding(`src:${id2}#L5-L5`, "shop-orders");
      expect(await anchor(h2)).toMatchObject({ version: null, snapshot: "  return { refunded: false };" });
    } finally { app.config.citations.codeSnapshot = "text"; }
  });

  it("stores at most 8 KB of a record's passage", async () => {
    const long = Array.from({ length: 400 }, (_, i) => `  const line${i} = "示例退款数据第 ${i} 行";`).join("\n");
    const id = await code("src/long.ts", long);
    const holder = await finding(`src:${id}#L1-L400`);
    const a = await anchor(holder);
    expect(a.truncated).toBe(1);
    expect(Buffer.byteLength(a.snapshot!, "utf8")).toBeLessThanOrEqual(8192);
    expect(long.startsWith(a.snapshot!)).toBe(true);
  });

  it("re-anchors a changed passage when the page is saved again, keeps what is unchanged, and drops what the page no longer cites", async () => {
    const id = await code("src/page-cited.ts", refund);
    const other = await code("src/page-other.ts", "export const a = 1;\nexport const b = 2;\n");
    await writePage(app, "shop", "refund", { meta: { title: "退款流程" }, body: `已支付才退款，见 [退款](src:${id}#L2-L4)。` }, { commit: false });
    const first = await anchor("page:shop/refund", id);
    expect(first).toMatchObject({ state: "same", quote: "if (order.paid) { return issueRefund(order.id); }" });

    await code("src/page-cited.ts", refund.replace("order.paid", "order.status === 'paid'"));
    expect((await anchor("page:shop/refund", id)).state).toBe("changed");
    await writePage(app, "shop", "refund", { meta: { title: "退款流程" }, body: `已支付才退款，见 [退款](src:${id}#L2-L4)，另见 [常量](src:${other}#L1-L2)。` }, { base: pageBase(app, "shop", "refund"), commit: false });
    // A save that is a re-check (cite-anchors.md §11): the changed passage is anchored again at the lines the page names.
    expect(await anchor("page:shop/refund", id)).toMatchObject({ state: "same", line_start: 2, line_end: 4, quote: "if (order.status === 'paid') { return issueRefund(order.id); }" });
    expect(await anchor("page:shop/refund", other)).toMatchObject({ state: "same" });

    await writePage(app, "shop", "refund", { meta: { title: "退款流程" }, body: `另见 [常量](src:${other}#L1-L2)。` }, { base: pageBase(app, "shop", "refund"), commit: false });
    expect((await holderAnchors(app, "page:shop/refund")).map((a) => a.source_id)).toEqual([other]);
  });

  it("does not anchor chats, nor citations without lines", async () => {
    const chat = (await upsertSource(app, { spaceId: "shop", kind: "chat", uri: "lark:chat:demo", title: "示例群", text: "[10:00] 小王: 退款先查状态\n[10:01] 小林: 好" })).id;
    const file = await code("src/whole.ts", refund);
    const m = await remember(app, { spaceId: "shop", kind: "fact", content: "退款先查状态", sourceRefs: [`src:${chat}#L1-L2`, `src:${file}`] });
    expect(await holderAnchors(app, `mem:${m.id}`)).toEqual([]);
  });

  it("moves anchors to the copy kept when duplicates merge", async () => {
    const drop = (await upsertSource(app, { spaceId: "shop", kind: "doc", uri: "https://tenant.larkoffice.com/docx/demo", title: "退款规则", text: "# 退款规则\n\n已支付订单可退款。\n未支付订单关闭即可。" })).id;
    const keep = (await upsertSource(app, { spaceId: "shop", kind: "doc", uri: "https://tenant.larkoffice.com/wiki/demo", title: "退款规则", text: "# 退款规则\n\n适用范围：示例商城。\n\n已支付订单可退款。\n未支付订单关闭即可。" })).id;
    const holder = await finding(`src:${drop}#L3-L4`);
    await mergeSources(app, drop, keep, "docx-wiki");
    expect(await all<{ source_id: string }>(app.db, "select source_id from cite_anchors where holder = ?", holder)).toEqual([{ source_id: keep }]);
    expect(await anchor(holder)).toMatchObject({ state: "moved", cur_start: 5, cur_end: 6 });
    // The old id in the finding's text still finds its anchor.
    expect(await citeText(app, holder, `src:${drop}#L3-L4`)).toBe(`src:${drop}#L5-L6`);
  });
});
