import { seqFilter, seqMap } from "../../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { recordReview } from "../../../../src/loops/coding/review/review.ts";
import { addRunEvent, createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { dropWorktreeSpace, indexWorktree } from "../../../../src/loops/coding/branch/worktree-index.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { citeText, findingHolder, gitBlobId, holderAnchors, type Anchor } from "../../../../src/context/sources/links/cite-anchors.ts";
import { backfillSlice, citeBackfillDone, citeBackfillReport, citeBackfillState, resumeCiteBackfill, setBackfillSliceForTests, startCiteBackfill } from "../../../../src/context/sources/links/cite-backfill.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { testApp } from "../../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());

const env = (date?: string) => ({ ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) });
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: env() });
const commit = (root: string, date: string, msg: string) => {
  execFileSync("git", ["add", "-A"], { cwd: root, env: env(date) });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: root, env: env(date) });
  return sh(root, "rev-parse", "HEAD").trim();
};
const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: null, actor: "agent" };
const read = async (args: Record<string, unknown>) => (await callTool(ctx, "read_source", args)).text;
/** As if written before anchors existed. */
const unanchor = (holder: string) => run(app.db, "delete from cite_anchors where holder = ?", holder);
const anchor = async (holder: string): Promise<Anchor> => (await holderAnchors(app, holder))[0];
const report = async () => {
  const r = await citeBackfillReport(app);
  if (r.status === "never") throw new Error("没有跑过");
  return r;
};
const finish = async () => { await startCiteBackfill(app, { fresh: true }); await citeBackfillDone(); return report(); };

const refund = [
  "export function refund(order) {",
  "  if (order.paid) {",
  "    return issueRefund(order.id);",
  "  }",
  "  return null;",
  "}",
].join("\n");

await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });

/** A coding run with a review whose one finding cites `cite`; returns the finding's holder and the run. */
async function finding(cite: string, space: string, opts: { file?: string } = {}) {
  const r = await createRun(app, { userId: "owner", kind: "code", spaceId: space, title: "示例退款改造", input: { task: "退款改造", repos: [space] } });
  await recordReview(app, { codeRunId: r.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "发现问题",
    findings: [{ severity: "major", title: "退款没有检查状态", detail: `已支付分支直接退款，见 [退款](${cite})`, suggestion: "先查状态", evidence: [cite], confidence: "high", file: opts.file }] });
  const id = (await one<{ id: number }>(app.db, "select f.id from review_findings f join reviews v on v.id = f.review_id where v.code_run_id = ?", r.id))!.id;
  return { holder: (await findingHolder(app, id))!, id, runId: r.id };
}

describe("backfilling citation anchors", () => {
  setBackfillSliceForTests(5);

  it("anchors a page and a memory written before anchors existed, as they are now", async () => {
    const doc = (await upsertSource(app, { spaceId: "shop", kind: "doc", uri: "https://tenant.larkoffice.com/docx/refund-rules", title: "退款规则", text: "# 退款规则\n\n已支付订单可退款。\n未支付订单关闭即可。" })).id;
    await writePage(app, "shop", "refund-rules", { meta: { title: "退款规则" }, body: `已支付才退款，见 [规则](src:${doc}#L3-L4)。` }, { commit: false });
    const m = await remember(app, { spaceId: "shop", kind: "fact", content: `已支付订单可以退款（src:${doc}#L3）`, sourceRefs: [`src:${doc}#L3`] });
    await unanchor("page:shop/refund-rules");
    await unanchor(`mem:${m.id}`);

    const r = await finish();
    expect(r.status).toBe("done");
    expect(await anchor("page:shop/refund-rules")).toMatchObject({ source_id: doc, line_start: 3, line_end: 4, state: "same", origin: "backfill", snapshot: null });
    expect(await anchor(`mem:${m.id}`)).toMatchObject({ source_id: doc, line_start: 3, line_end: 3, state: "same", origin: "backfill" });
    expect(r.kinds.page).toMatchObject({ holders: 1, anchored: 1, anchors: 1, oldCommit: 0 });
    expect(r.kinds.mem).toMatchObject({ holders: 1, anchors: 1, states: { same: 1, moved: 0, changed: 0, gone: 0 } });
  });

  it("reads a code citation at the commit of the material's time: lines added above it since show as moved", async () => {
    const root = mkdtempSync(join(tmpdir(), "omem-backfill-"));
    sh(root, "init", "-q");
    writeFileSync(join(root, "refund.ts"), refund);
    const c1 = commit(root, "2026-01-01T00:00:00Z", "退款");
    const now = `import { issueRefund } from "./pay";\n// 退款入口\n\n${refund}`;
    writeFileSync(join(root, "refund.ts"), now);
    const c2 = commit(root, "2026-02-01T00:00:00Z", "加导入");
    await createSpace(app, { id: "shop-repo", name: "示例商城仓库", kind: "repo", rootPath: root });
    await updateSpace(app, "shop-repo", { settings: { codeIndexState: { mode: "baseline", ref: "HEAD", commit: c2 } } });
    const id = (await upsertSource(app, { spaceId: "shop-repo", kind: "code", uri: "refund.ts", title: "refund.ts", text: now, meta: { blob: gitBlobId(now) } })).id;

    // Written in January, citing the lines as they were then.
    const m = await remember(app, { spaceId: "shop", kind: "fact", content: `已支付订单直接退款（src:${id}#L2-L4）`, sourceRefs: [`src:${id}#L2-L4`] });
    await run(app.db, "update memories set created_at = ? where id = ?", "2026-01-15T00:00:00Z", m.id);
    await unanchor(`mem:${m.id}`);
    const f = await finding(`src:${id}#L3-L3`, "shop-repo");
    await run(app.db, "update reviews set created_at = ? where code_run_id = ?", "2026-01-20T00:00:00Z", f.runId);
    await unanchor(f.holder);
    // Written after the change: the same lines, as they are now.
    const later = await remember(app, { spaceId: "shop", kind: "fact", content: `退款前先导入支付（src:${id}#L1-L1）`, sourceRefs: [`src:${id}#L1-L1`] });
    await run(app.db, "update memories set created_at = ? where id = ?", "2026-02-10T00:00:00Z", later.id);
    await unanchor(`mem:${later.id}`);

    const r = await finish();
    expect(await anchor(`mem:${m.id}`)).toMatchObject({ state: "moved", line_start: 2, line_end: 4, cur_start: 5, cur_end: 7, version: `git:${c1}:refund.ts`, origin: "git-backfill", snapshot: null });
    expect(await anchor(`mem:${later.id}`)).toMatchObject({ state: "same", version: `git:${c2}:refund.ts`, origin: "git-backfill" });
    // A record keeps the passage as it was then.
    expect(await anchor(f.holder)).toMatchObject({ state: "moved", cur_start: 6, snapshot: "    return issueRefund(order.id);", version: `git:${c1}:refund.ts` });
    expect(await citeText(app, `mem:${m.id}`, `见 src:${id}#L2-L4`)).toBe(`见 src:${id}#L5-L7`);
    expect(r.kinds.mem).toMatchObject({ holders: 2, oldCommit: 2, fellBack: 0, states: { same: 1, moved: 1 }, drift: { moved: 1, median: 3, max: 3, down: 1 } });
    expect(r.kinds.finding).toMatchObject({ oldCommit: 1, drift: { moved: 1, median: 3 } });
    expect(r.anchors["git-backfill"]).toMatchObject({ moved: 2, same: 1 });
  });

  it("repairs a review finding whose worktree index was dropped, from the commit it reviewed", async () => {
    const root = mkdtempSync(join(tmpdir(), "omem-backfill-wt-"));
    sh(root, "init", "-q");
    writeFileSync(join(root, "refund.ts"), "export function refund() {\n  return 0;\n}\n");
    const base = commit(root, "2026-01-01T00:00:00Z", "init");
    await createSpace(app, { id: "shop-api", name: "示例订单服务", kind: "repo", rootPath: root });
    const code = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "退款改造", input: { task: "退款改造", repos: ["shop-api"] } });
    const path = join(app.runsDir, code.id, "work", "shop-api");
    mkdirSync(join(app.runsDir, code.id, "work"), { recursive: true });
    sh(root, "worktree", "add", "-q", "-b", `omem/${code.id}`, path, base);
    writeFileSync(join(path, "refund.ts"), "export function refund(order) {\n  if (!order.paid) return 0;\n  return pay(order);\n}\n");
    writeFileSync(join(path, "pay.ts"), "export function pay(order) {\n  return order.amount;\n}\n");
    const head = commit(path, "2026-01-02T00:00:00Z", "退款检查");
    const { space } = await indexWorktree(app, code.id, { space: "shop-api", path, branch: `omem/${code.id}`, base });
    const copy = (await one<{ id: string }>(app.db, "select id from sources where space_id = ? and uri = 'refund.ts'", space))!.id;
    const pay = (await one<{ id: string }>(app.db, "select id from sources where space_id = ? and uri = 'pay.ts'", space))!.id;

    // One finding whose reviewer read the copy (the run's events say where it was), one that names its file, one with nothing to go on.
    const viaEvents = await finding(`src:${copy}#L2-L3`, "shop-api");
    await addRunEvent(app, viaEvents.runId, "tool", { type: "tool", id: "t1", title: "Tool: omem/read_source", status: "completed",
      output: `材料 ${copy} · ${space}:refund.ts · code · 共 4 行 · 更新于 2026-01-02\n代码来自：交办 ${code.id} 工作区里的改动\n引用格式：[refund.ts:1-4](src:${copy}#L1-L4)\n\n    1│export function refund(order) {` });
    const viaFile = await finding(`src:${pay}#L2-L2`, "shop-api", { file: "pay.ts" });
    const nothing = await finding(`src:s0nothinghere00#L1-L2`, "shop-api");
    for (const f of [viaEvents, viaFile, nothing]) {
      await run(app.db, "update review_findings set reviewed_head = ? where id = ?", head, f.id);
      await unanchor(f.holder);
    }
    await dropWorktreeSpace(app, space);
    expect(await one(app.db, "select 1 from sources where id = ?", copy)).toBeUndefined();

    // A design citing a branch index's copy, long expired: the run that wrote it read the copy and printed the index's commit.
    sh(root, "checkout", "-q", "-b", "feat/refund-note");
    writeFileSync(join(root, "note.ts"), "// 退款备注\nexport const note = (order) => order.note ?? \"\";\n");
    const branchHead = commit(root, "2026-01-03T00:00:00Z", "退款备注");
    sh(root, "checkout", "-q", "-");
    const writer = await createRun(app, { userId: "owner", kind: "agent", spaceId: "shop-api", title: "写方案", input: {} });
    await addRunEvent(app, writer.id, "tool", { type: "tool", id: "t2", title: "Tool: omem/read_source", status: "completed",
      output: `材料 s0brcopy00000000 · br-shop-api-feat-refund-note-1a2b3c:note.ts · code · 共 2 行 · 更新于 2026-01-03\n代码来自：分支 feat/refund-note 的提交 ${branchHead.slice(0, 8)}（2026-01-03），相对 origin/main 改过的文件；其余文件按 shop-api；依据写法：分支 feat/refund-note（01-03）\n\n    1│// 退款备注` });
    await run(app.db, "insert into designs(id, space_id, title, origin, status, revision, body, created_at, updated_at) values('dg-note', 'shop-api', '退款备注', 'owner', 'draft', 1, '{}', '2026-01-03', '2026-01-03')");
    await run(app.db, "insert into design_revisions(design_id, revision, body, run_id, at) values('dg-note', 1, ?, ?, '2026-01-03T12:00:00Z')",
      JSON.stringify({ summary: "备注取订单上的字段，见 [备注](src:s0brcopy00000000#L2-L2)" }), writer.id);

    const r = await finish();
    expect(await anchor("design:dg-note@1")).toMatchObject({ source_id: "s0brcopy00000000", state: "gone", origin: "git-repair", version: `git:${branchHead}:note.ts`, snapshot: "export const note = (order) => order.note ?? \"\";" });
    expect(r.kinds.design).toMatchObject({ holders: 1, dead: 1, repaired: 1 });
    expect(r.repairedVia).toMatchObject({ "运行记录+分支索引的提交": 1 });
    expect(await anchor(viaEvents.holder)).toMatchObject({ source_id: copy, state: "gone", origin: "git-repair", space_id: "shop-api", version: `git:${head}:refund.ts`, snapshot: "  if (!order.paid) return 0;\n  return pay(order);" });
    expect(await anchor(viaFile.holder)).toMatchObject({ source_id: pay, state: "gone", origin: "git-repair", snapshot: "  return order.amount;" });
    expect(await holderAnchors(app, nothing.holder)).toEqual([]);

    const cited = await read({ source: copy, as_cited: viaEvents.holder, from: 2, to: 3 });
    expect(cited).toContain("材料已删");
    expect(cited).toContain("    2│  if (!order.paid) return 0;");
    expect(await citeText(app, viaEvents.holder, `[退款](src:${copy}#L2-L3)`)).toContain("（材料已删）");

    expect(r.kinds.finding).toMatchObject({ dead: 3, repaired: 2, unrecoverable: 1 });
    expect(r.repairedVia).toMatchObject({ "运行记录+reviewed_head": 1, "评审意见的文件+reviewed_head": 1 });
    expect(r.unrecoverable).toEqual([expect.objectContaining({ holder: nothing.holder, sourceId: "s0nothinghere00", lines: [1, 2], reason: expect.stringContaining("找不到这个材料当时是哪个文件") })]);

    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const got = (await server.inject({ url: `/api/sources/${copy}?from=2&to=3&holder=${encodeURIComponent(viaEvents.holder)}` })).json();
      expect(got).toMatchObject({ gone: true, cite: { state: "gone", snapshot: "  if (!order.paid) return 0;\n  return pay(order);" } });
    } finally { await server.close(); }
  });

  it("adds nothing twice when run again, and continues after a restart where it was", async () => {
    const before = (await one<{ n: number }>(app.db, "select count(*) n from cite_anchors"))!.n;
    const again = await finish();
    expect(again.totals.holders).toBe(1); // only the finding nothing could be found for comes round again
    expect(again.totals.anchors).toBe(0);
    expect((await one<{ n: number }>(app.db, "select count(*) n from cite_anchors"))!.n).toBe(before);

    // Three memories written before anchors; the job does one and the service restarts.
    const doc = (await upsertSource(app, { spaceId: "shop", kind: "doc", uri: "https://tenant.larkoffice.com/docx/refund-faq", title: "退款问答", text: "问：多久到账？\n答：三个工作日。\n问：能改地址吗？\n答：发货前可以。" })).id;
    const ms = await seqMap([1, 2, 3], (i) => remember(app, { spaceId: "shop", kind: "fact", content: `退款问答第 ${i} 条（src:${doc}#L${i}-L${i + 1}）`, sourceRefs: [`src:${doc}#L${i}-L${i + 1}`] }));
    for (const m of ms) await unanchor(`mem:${m.id}`);
    await run(app.db, "delete from kv where key = 'cite_anchors_backfill'");
    const st = { status: "running" as const, startedAt: "", updatedAt: "", finishedAt: null, error: null, kind: 0, after: null, kinds: {}, repairedVia: {}, lost: [], lostTotal: 0 };
    let slices = 0;
    while (!st.kinds || !(st.kinds as { mem?: { holders: number } }).mem?.holders) { await backfillSlice(app, st, 0); slices++; }
    expect(await citeBackfillState(app)).toMatchObject({ status: "running", kinds: { mem: { holders: 1 } } });
    expect(await seqFilter(ms, async (m) => (await holderAnchors(app, `mem:${m.id}`)).length)).toHaveLength(1);

    // At start: carried on, not started over.
    expect(await resumeCiteBackfill(app)).toBe(true);
    await citeBackfillDone();
    const r = await report();
    expect(r).toMatchObject({ status: "done", kinds: { mem: { holders: 3, anchors: 3 } } });
    for (const m of ms) expect(await holderAnchors(app, `mem:${m.id}`)).toHaveLength(1);
    // Done: not started again at the next start.
    expect(await resumeCiteBackfill(app)).toBe(false);
    expect(slices).toBeGreaterThan(0);
  });

  it("serves the report and starts it again", async () => {
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const got = (await server.inject({ url: "/api/cite-anchors/backfill" })).json();
      expect(got).toMatchObject({ status: "done", running: false, totals: expect.objectContaining({ holders: expect.any(Number) }) });
      expect(got.anchors.backfill.same).toBeGreaterThan(0);
      expect(got.anchors["git-repair"]).toEqual({ gone: 3 });
      const started = (await server.inject({ method: "POST", url: "/api/cite-anchors/backfill", payload: {} })).json();
      expect(started).toMatchObject({ started: true, status: "running" });
      await citeBackfillDone();
      expect((await citeBackfillReport(app)).status).toBe("done");
    } finally { await server.close(); }
    expect(await all(app.db, "select holder from cite_anchors group by holder, source_id, line_start, line_end having count(*) > 1")).toEqual([]);
  });
});
