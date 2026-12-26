import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { applyCodeRun, codePatches, createBranchReview, discardCodeRun, worktreesOf } from "../../../../src/loops/coding/code.ts";
import { codeChainFor } from "../../../../src/loops/coding/tasks/code-chain.ts";
import { __testHandlers, addRunEvent, cancelRun, createRun, getRun, listRuns, runEvents, setRunOutput, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { branchIndexes, indexBranch, sweepWorktreeSpaces } from "../../../../src/loops/coding/branch/worktree-index.ts";
import { one, run, dbLater } from "../../../../src/core/db.ts";
import { getSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { listBranches, resolveRef } from "../../../../src/core/git.ts";
import { createSpace, getSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { managedSlot } from "../../../../src/loops/coding/branch/workspaces.ts";
import { search } from "../../../../src/context/search/search.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp, until } from "../../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const dir = mkdtempSync(join(tmpdir(), "omem-branch-"));
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
const commit = (files: Record<string, string | null>, message: string) => {
  for (const [f, text] of Object.entries(files)) text === null ? unlinkSync(join(dir, f)) : writeFileSync(join(dir, f), text);
  git("add", "-A");
  git("commit", "-q", "-m", message);
};

// main: refund.ts + legacy.ts. feature/refund changes refund.ts, adds lines.ts, deletes legacy.ts;
// main moves on afterwards (notes.md), which the branch's diff must not include.
git("init", "-q", "-b", "main");
// The owner's Git identity in this repository: the branches below are their own unless a test says otherwise.
git("config", "user.email", "t@example.com");
commit({ "refund.ts": "export function refundAmount() {\n  return 0;\n}\n", "legacy.ts": "export function oldRefundRule() {\n  return 'legacyRefundRule';\n}\n" }, "init");
git("checkout", "-q", "-b", "feature/refund");
commit({ "refund.ts": "export function refundAmount(lines: Line[]) {\n  return shippedOnly(lines).length;\n}\n", "lines.ts": "export function shippedOnly(lines: Line[]) {\n  return lines.filter((l) => !l.shipped);\n}\n", "legacy.ts": null }, "只退未发货的行");
git("checkout", "-q", "main");
commit({ "notes.md": "# 发布说明\n\nmainOnlyChange\n" }, "main 上的新提交");
await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
const repoFiles = ["refund.ts", "legacy.ts", "notes.md"];
for (const f of repoFiles) {
  const { upsertSource } = await import("../../../../src/context/sources/store.ts");
  await upsertSource(app, { spaceId: "shop-api", kind: f.endsWith(".md") ? "doc" : "code", uri: f, title: f, text: readFileSync(join(dir, f), "utf8") });
}

describe("branches of a repository space", () => {
  it("lists branches and resolves local names", () => {
    expect(listBranches(dir).map((b) => b.name).sort()).toEqual(["feature/refund", "main"]);
    expect(resolveRef(dir, "feature/refund")?.ref).toBe("refs/heads/feature/refund");
    expect(resolveRef(dir, "nope")).toBeNull();
  });

  it("indexes what a branch changed since it left main, and search shows the code as it is there", async () => {
    const idx = await indexBranch(app, "shop-api", "feature/refund");
    expect(idx).toMatchObject({ baseRef: "main", files: 2, deleted: 1, refreshed: true });
    const spaces = ["shop-api", idx.space];
    // The branch's copy stands in for the repository's: changed and deleted files come from the branch.
    const refund = await search(app, "refundAmount", { userId: "owner", spaces });
    expect(refund.filter((h) => h.uri === "refund.ts").map((h) => h.spaceId)).toEqual([idx.space]);
    expect((await search(app, "legacyRefundRule", { userId: "owner", spaces })).filter((h) => h.uri === "legacy.ts")).toEqual([]);
    expect((await search(app, "shippedOnly", { userId: "owner", spaces })).some((h) => h.spaceId === idx.space && h.uri === "lines.ts")).toBe(true);
    // Files the branch did not touch, and the repository on its own, are unchanged.
    expect((await search(app, "mainOnlyChange", { userId: "owner", spaces })).some((h) => h.spaceId === "shop-api")).toBe(true);
    expect((await search(app, "legacyRefundRule", { userId: "owner", spaces: ["shop-api"] })).some((h) => h.uri === "legacy.ts")).toBe(true);
    // Unchanged branch: nothing is re-read.
    expect((await indexBranch(app, "shop-api", "feature/refund")).refreshed).toBe(false);
  });

  it("gives agents a branch parameter on search and find_symbol, scoped by the repository", async () => {
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop-api", spaces: ["shop-api"], tools: null, actor: "agent" };
    const found = await callTool(ctx, "search", { query: "refundAmount", space: "shop-api", branch: "feature/refund" });
    expect(found.isError).toBeFalsy();
    expect(found.text).toContain("分支 feature/refund");
    expect(found.text).toContain("〔空间 br-shop-api-");
    const sym = await callTool(ctx, "find_symbol", { name: "refundAmount", space: "shop-api", branch: "feature/refund" });
    expect(sym.text).toContain("refundAmount(lines: Line[])");
    expect(sym.text).not.toContain("refundAmount()");
    // The index goes with the repository it is over: a run that may not read the repository may not read it.
    const other: ToolContext = { ...ctx, spaces: ["personal"] };
    expect((await callTool(other, "search", { query: "refundAmount", space: "shop-api", branch: "feature/refund" })).isError).toBe(true);
    const listed = await callTool(ctx, "list_branches", { space: "shop-api" });
    expect(listed.text).toContain("feature/refund");
    expect(listed.text).toContain("已建索引的分支");
    // Spaces the reviewers also read (requirement docs, the source of a migration) are the caller's to give.
    const queued = await callTool({ ...ctx, spaces: ["shop-api", "personal"] }, "review_branch", { repo_spaces: ["shop-api"], branch: "feature/refund", read_spaces: ["personal"], fetch: false });
    const runId = queued.text.match(/运行 (\S+)（/)![1];
    expect((await getRun(app, runId)).input.readSpaces).toEqual(["personal"]);
    await cancelRun(app, runId);
    expect((await callTool(ctx, "review_branch", { repo_spaces: ["shop-api"], branch: "feature/refund", read_spaces: ["personal"], fetch: false })).isError).toBe(true);
  });

  it("follows the branch when it moves, and goes when the branch is deleted", async () => {
    git("branch", "-q", "tmp/old", "feature/refund");
    const first = await indexBranch(app, "shop-api", "tmp/old");
    git("checkout", "-q", "tmp/old");
    commit({ "refund.ts": "export function refundAmount() {\n  return 'movedOn';\n}\n" }, "再改一次");
    git("checkout", "-q", "main");
    const moved = await indexBranch(app, "shop-api", "tmp/old");
    expect(moved.refreshed).toBe(true);
    expect(moved.commit).not.toBe(first.commit);
    expect((await search(app, "movedOn", { userId: "owner", spaces: ["shop-api", moved.space] })).some((h) => h.spaceId === moved.space)).toBe(true);
    const oldId = (await sourceAt(moved.space, "refund.ts"))!.id;
    git("branch", "-q", "-D", "tmp/old");
    await sweepWorktreeSpaces(app);
    expect((await branchIndexes(app, "shop-api")).map((s) => s.settings.branch)).toEqual(["feature/refund"]);
    // Never merged: its copies are gone, ids and all.
    await until(async () => !(await sourceAt(moved.space, "refund.ts")));
    await expect(() => getSource(app, oldId)).rejects.toThrow(/材料不存在/);
  });

  it("once a branch is merged into its base, citations of its copies resolve to the repository's files", async () => {
    // Merged into a base of their own (tmp/base), so main and the repository's other files stay as the other tests expect.
    git("checkout", "-q", "-b", "tmp/base", "main");
    commit({ "fees.ts": "export function fee() {\n  return 0;\n}\n" }, "基线上的文件");
    git("checkout", "-q", "main");
    const branch = (name: string, files: Record<string, string>) => {
      git("checkout", "-q", "-b", name, "tmp/base");
      commit(files, `改 ${name}`);
      git("checkout", "-q", "main");
    };
    const merge = async (name: string, files: string[]) => {
      git("checkout", "-q", "tmp/base");
      git("merge", "-q", "--no-ff", "-m", `合并 ${name}`, name);
      // The repository's index has the merged files (its baseline caught up).
      for (const f of files) await upsertSource(app, { spaceId: "shop-api", kind: "code", uri: f, title: f, text: readFileSync(join(dir, f), "utf8") });
      git("checkout", "-q", "main");
    };
    // Re-read after the merge: the copies become aliases of the repository's files.
    branch("tmp/merged", { "fees.ts": "export function fee() {\n  return 'mergedFee';\n}\n", "merged.ts": "export const mergedOnly = 1;\n" });
    const idx = await indexBranch(app, "shop-api", "tmp/merged", { base: "tmp/base" });
    const refund = (await sourceAt(idx.space, "fees.ts"))!;
    const added = (await sourceAt(idx.space, "merged.ts"))!;
    const note = await run(app.db, "insert into source_notes(source_id, line_start, line_end, kind, note, by, created_at) values(?, 2, 2, 'key', '退款金额', 'agent', ?)", refund.id, new Date().toISOString());
    await merge("tmp/merged", ["fees.ts", "merged.ts"]);
    const again = await indexBranch(app, "shop-api", "tmp/merged");
    expect(again).toMatchObject({ refreshed: true, files: 0 });
    expect(await sourceAt(idx.space, "fees.ts")).toBeUndefined();
    for (const [old, uri] of [[refund.id, "fees.ts"], [added.id, "merged.ts"]]) expect(await getSource(app, old)).toMatchObject({ spaceId: "shop-api", uri });
    const alias = JSON.parse((await one<{ detail: string }>(app.db, "select detail from source_aliases where alias_id = ?", refund.id))!.detail);
    expect(alias).toMatchObject({ commit: idx.commit, uri: "fees.ts" });
    // Notes on the copy moved with it, to the same passage in the repository's file.
    expect(await one(app.db, "select source_id sourceId, line_start lineStart from source_notes where id = ?", Number(note.lastInsertRowid))).toEqual({ sourceId: (await getSource(app, refund.id)).id, lineStart: 2 });

    // Merged and deleted before anyone re-read it: dropping the index does the same.
    branch("tmp/gone", { "gone.ts": "export const goneSoon = 1;\n" });
    const gone = await indexBranch(app, "shop-api", "tmp/gone", { base: "tmp/base" });
    const copy = (await sourceAt(gone.space, "gone.ts"))!;
    await merge("tmp/gone", ["gone.ts"]);
    git("branch", "-q", "-D", "tmp/gone");
    await sweepWorktreeSpaces(app);
    await until(async () => !(await sourceAt(gone.space, "gone.ts")));
    expect(await getSource(app, copy.id)).toMatchObject({ spaceId: "shop-api", uri: "gone.ts" });
    expect((await branchIndexes(app, "shop-api")).map((s) => s.settings.branch).sort()).toEqual(["feature/refund", "tmp/merged"]);
  });
});
const sourceAt = (space: string, uri: string) => one<{ id: string }>(app.db, "select id from sources where space_id = ? and uri = ?", space, uri);

describe("reviewing an existing branch", () => {
  // review-lead (the fake) picks `plan` for the review and leaves the findings to the host's merge.
  const fake = (plan = "reviewer,review-business") => {
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review", FAKE_PLAN: plan, FAKE_NO_RULING: "1" }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    app.config.agents.autoAdvance.codeRounds = 2;
    app.config.review = { rereviewAllEvery: 2, checks: {} };
  };
  const exec = async (r: Run) => {
    await run(app.db, "update runs set status = 'running' where id = ?", r.id);
    return __testHandlers.get("code")!({
      app, run: await getRun(app, r.id), signal: new AbortController().signal,
      event: (type, data) => dbLater(() => addRunEvent(app, r.id, type, data)),
      output: (data) => setRunOutput(app, r.id, data),
    }) as Promise<{ verdict: string; continuedRunId?: string }>;
  };

  it("checks the branch out, reviews only its own changes, never codes or continues, and leaves the branch alone", async () => {
    fake();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const t = await createThread(app, { channel: "web", spaceId: "shop-api", userId: "owner" });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop-api", title: "评审", input: { conversationId: t.id } });
      const r = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/refund", task: "退款只按未发货的行计算", fetch: false }, ask.id, "owner");
      await codeChainFor(app, r);
      const out = await exec(r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);

      const done = (await getRun(app, r.id)).output as { coderSummary: string; verdict: string; indexedSpaces: string[] };
      expect(out.verdict).toBe("changes-requested");
      expect(out.continuedRunId).toBeUndefined();
      expect(done.coderSummary).toContain("feature/refund");
      expect(done.coderSummary).toContain("只退未发货的行");
      expect(done.coderSummary).toContain("HEAD 特意放在分叉点");
      // The tier has the business check, and the requirement split still ran as a session of its own.
      expect(((await getRun(app, r.id)).output as { changePoints?: { points: { id: string }[] } }).changePoints?.points.map((p) => p.id)).toEqual(["C1"]);
      const [wt] = await worktreesOf(app, r.id);
      expect(wt).toMatchObject({ ref: "feature/refund", branch: "", baseRef: "main" });
      // The coder never ran (it would have appended to refund.ts).
      expect(readFileSync(join(wt.path, "refund.ts"), "utf8")).not.toContain("round");
      const patch = (await codePatches(app, r.id))[0].patch;
      expect(patch).toContain("shippedOnly");
      expect(patch).toContain("deleted file mode");
      expect(patch).not.toContain("mainOnlyChange");
      // Reviewers searched the branch: its index stands in for the repository's copies.
      expect(done.indexedSpaces).toHaveLength(1);
      expect((await search(app, "legacyRefundRule", { userId: "owner", spaces: ["shop-api", ...done.indexedSpaces] })).filter((h) => h.uri === "legacy.ts")).toEqual([]);

      await expect(applyCodeRun(app, r.id)).rejects.toThrow(/分支评审/);
      const ctx: ToolContext = { userId: "owner", app, runId: ask.id, spaceId: "shop-api", spaces: null, tools: null, actor: "agent" };
      // The review itself has no coder: words for a round in progress are refused (fixing it is a new
      // delegation on the branch, continue_code_run with fix / task, tested below).
      const cont = await callTool(ctx, "continue_code_run", { run_id: r.id, when: "now", task: "按意见改" });
      expect(cont.isError).toBe(true);
      expect(cont.text).toMatch(/分支评审不编码/);

      await discardCodeRun(app, r.id);
      // (On Windows the folder can outlive the worktree while review sessions still sit in it.)
      expect(git("worktree", "list", "--porcelain")).not.toContain(`/runs/${r.id}/`);
      expect(resolveRef(dir, "feature/refund")).not.toBeNull();
      expect(git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
    } finally {
      await server.close();
    }
  }, 120000);

  it("a review for an item reads its materials, joins it, and records the outcome on its timeline", async () => {
    fake();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const { upsertItem, itemEvents } = await import("../../../../src/context/items/store.ts");
      const { addMaterials, itemMaterials } = await import("../../../../src/context/items/work/materials.ts");
      const { upsertSource } = await import("../../../../src/context/sources/store.ts");
      const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "prd-refund.md", title: "退款需求", text: "# 退款\n\n只退未发货的行。\n" });
      const item = await upsertItem(app, undefined, { spaceId: "personal", title: "退款需求", kind: "todo" }, "user");
      await addMaterials(app, item.id, [{ kind: "source", ref: `src:${doc.id}#L1-L3`, note: "需求原文" }], "owner", "user");
      const r = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/refund", task: "评审退款分支", fetch: false, itemId: item.id }, undefined, "owner");
      expect((await itemMaterials(app, item.id)).map((m) => `${m.kind}:${m.ref}`).sort()).toEqual([`repo:shop-api#feature/refund`, `run:${r.id}`, `source:${doc.id}`].sort());
      await exec(r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);

      const { reviewsOf } = await import("../../../../src/loops/coding/review/review.ts");
      const reviews = await reviewsOf(app, [r.id]);
      expect(reviews.every((x) => x.summary.includes("读了事项材料"))).toBe(true);
      // The business check mapped the requirement to the code.
      expect(reviews.find((x) => x.check_name === "review-business")!.change_points).toEqual([expect.objectContaining({ id: "C1", status: "partial", locations: [{ file: "refund.ts", start: 1, end: 3 }] })]);
      expect((await itemEvents(app, item.id)).map((e) => e.text).join("\n")).toMatch(/分支评审要求修改/);
      // The run page links back to the item.
      const ctx = await (await fetch(`${app.baseUrl}/api/runs/${r.id}`)).json() as { context: { items: { id: string }[] } };
      expect(ctx.context.items.map((i) => i.id)).toEqual([item.id]);
      const page = await (await fetch(`${app.baseUrl}/api/items/${item.id}`)).json() as { materials: { kind: string; run?: { verdict: string; branchReview: boolean } }[] };
      expect(page.materials.find((m) => m.kind === "run")!.run).toMatchObject({ verdict: "changes-requested", branchReview: true });
      await discardCodeRun(app, r.id);
    } finally {
      await server.close();
    }
  }, 120000);

  it("the owner picks what to fix, sets some aside with a reason, and the fix codes on the branch", async () => {
    fake();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const { upsertItem, itemEvents } = await import("../../../../src/context/items/store.ts");
      const { materialsBrief } = await import("../../../../src/context/items/work/materials.ts");
      const { decisionsBrief, setFindingDecision, workRuns } = await import("../../../../src/loops/coding/review/review-fix.ts");
      const { reviewsOf } = await import("../../../../src/loops/coding/review/review.ts");
      const item = await upsertItem(app, undefined, { spaceId: "personal", title: "退款需求（修改）", kind: "todo" }, "user");
      const r = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/refund", task: "评审退款分支", fetch: false, itemId: item.id }, undefined, "owner");
      await exec(r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      const findings = (await reviewsOf(app, [r.id])).flatMap((x) => x.findings);
      const major = findings.find((f) => f.severity === "major")!;
      const nit = findings.find((f) => f.severity === "nit")!;
      const minor = findings.find((f) => f.severity === "minor")!;

      await expect(() => setFindingDecision(app, r.id, nit.id, "wontfix")).rejects.toThrow(/理由/);
      await setFindingDecision(app, r.id, nit.id, "wontfix", "命名沿用源仓库，运营已确认");
      // The reason is a business decision on the item, which later work reads.
      expect((await itemEvents(app, item.id)).some((e) => e.kind === "decision" && e.text.includes("运营已确认"))).toBe(true);
      expect(await materialsBrief(app, item.id, "owner")).toContain("命名沿用源仓库");

      const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop-api", spaces: null, tools: null, actor: "agent" };
      const res = await callTool(ctx, "continue_code_run", { run_id: r.id, fix: [major.id], later: [minor.id], task: "另外：部分退款要记操作日志" });
      expect(res.isError).toBeFalsy();
      const fixRun = await getRun(app, /运行 (r\w+)/.exec(res.text)![1]);
      const input = fixRun.input as { task: string; fromBranches: Record<string, string>; itemId: string; fromReview: string };
      expect(input).toMatchObject({ fromBranches: { "shop-api": "feature/refund" }, itemId: item.id, fromReview: r.id });
      expect(input.task).toContain(major.title);
      expect(input.task).toContain("部分退款要记操作日志");
      // The fix was started elsewhere: the review's card stops offering one.
      const { listAsks } = await import("../../../../src/kernel/asks/asks.ts");
      expect((await listAsks(app, { runId: r.id })).map((a) => a.status)).toEqual(["cancelled"]);
      const setAside = input.task.slice(input.task.indexOf("## 这次不改"));
      expect(setAside).toContain("[不改] 命名可以更具体");
      expect(setAside).toContain("[暂不改] 可以补一条测试");
      // The fix's own reviews are told what was decided on the branch review.
      expect(await decisionsBrief(app, [...await workRuns(app, fixRun.id), ...await workRuns(app, input.fromReview)])).toMatch(/不改\] 命名可以更具体.*运营已确认/);
      const read = await callTool(ctx, "read_run", { run_id: r.id });
      expect(read.text).toContain(`#${major.id} [严重`);
      expect(read.text).toMatch(/本人：要改/);
      await cancelRun(app, fixRun.id);
      await discardCodeRun(app, r.id);
    } finally {
      await server.close();
    }
  }, 120000);

  it("ends with a card to the owner: what the review found and buttons for the next step", async () => {
    fake();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const { listAsks, answerAsk } = await import("../../../../src/kernel/asks/asks.ts");
      const r = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/refund", task: "评审退款分支", fetch: false }, undefined, "owner");
      await exec(r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      const [card] = await listAsks(app, { runId: r.id, status: "pending" });
      expect(card.options.map((o) => o.label)).toEqual(["按评审修改", "先不改"]);
      expect(card.question).toMatch(/分支评审要求修改/);
      expect(card.question).toMatch(/\*\*问题\*\*：严重 1 · 一般 1 · 提示 1，默认要改 1 个/);
      // The problems to fix are a table under the question, not a list in it.
      const fixes = card.ui!.view!.find((c) => c.type === "table") as { title?: string; rows: unknown[][] };
      expect(fixes.title).toBe("默认要改的问题");
      // A line each: no file paths on the card, and neither the size of the diff nor a check that passed.
      expect((fixes as unknown as { columns: string[] }).columns).toEqual(["#", "级别", "问题"]);
      expect(JSON.stringify(fixes.rows)).not.toContain("refund.ts");
      expect(card.question).not.toMatch(/files? changed|insertions|检查通过|\*\*改动\*\*/);
      expect(card.question).not.toMatch(/^1\. \[/m);
      // A button with a note: the serious finding and the note become the fix, on the branch.
      await answerAsk(app, card.id, { choice: 0, text: "顺便把退款原因写进日志", by: "owner" });
      const fixRun = (await listRuns(app, { kind: "code" })).find((x) => (x.input as { fromReview?: string }).fromReview === r.id)!;
      const task = (fixRun.input as { task: string }).task;
      expect(task).toContain("顺便把退款原因写进日志");
      expect(task).toContain("[严重]");
      expect(task).not.toMatch(/选定要改的问题[\s\S]*\[一般\][\s\S]*## 本人补充/);
      await cancelRun(app, fixRun.id);
      await discardCodeRun(app, r.id);
    } finally {
      await server.close();
    }
  }, 120000);

  it("someone else's branch only gets a conclusion: no card asking to fix, nothing codes on it", async () => {
    fake();
    const server = await startServer(app, { port: 0, quiet: true });
    // A colleague's branch: none of its commits carry the owner's Git email.
    const theirs = { ...env, GIT_AUTHOR_NAME: "xiaowang", GIT_AUTHOR_EMAIL: "xiaowang@example.com" };
    git("checkout", "-q", "-b", "feature/xiaowang", "feature/refund~1");
    writeFileSync(join(dir, "refund.ts"), "export function refundAmount(lines: Line[]) {\n  return lines.length;\n}\n");
    execFileSync("git", ["commit", "-q", "-am", "按行数退款"], { cwd: dir, encoding: "utf8", env: theirs });
    git("checkout", "-q", "main");
    try {
      const { listAsks } = await import("../../../../src/kernel/asks/asks.ts");
      const { listNotifications } = await import("../../../../src/kernel/asks/notify.ts");
      const { isOthersReview } = await import("../../../../src/loops/coding/code.ts");
      const r = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/xiaowang", task: "评审小王的退款改动", title: "评审：小王的退款改动", fetch: false }, undefined, "owner");
      await exec(r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      const done = await getRun(app, r.id);
      expect(isOthersReview(done)).toBe(true);
      // Nobody is asked “按评审修改？”: the code is the author's.
      expect(await listAsks(app, { runId: r.id })).toEqual([]);
      // The conclusion is on the run for whoever passes it on, and reaches the owner as a plain notification.
      const conclusion = done.output.reviewConclusion as { others: boolean; approved: boolean; title: string; findings: { title: string }[]; counts: Record<string, number> };
      expect(conclusion).toMatchObject({ others: true, approved: false });
      expect(conclusion.title).toBe("分支评审要求修改：评审：小王的退款改动");
      expect(conclusion.findings.length).toBeGreaterThan(0);
      const note = (await listNotifications(app, "owner")).find((n) => n.title === conclusion.title)!;
      expect(note.askId).toBeUndefined();
      expect(note.body).toMatch(/\*\*问题\*\*：/);
      expect(note.body).not.toMatch(/files? changed|检查通过/);
      // An agent cannot start a fix on it, and neither can an old card; the owner's own hand on the page can.
      const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop-api", spaces: ["shop-api"], tools: null, actor: "agent" };
      const res = await callTool(ctx, "continue_code_run", { run_id: r.id, task: "顺手改掉" });
      expect(res.isError).toBe(true);
      expect(res.text).toContain("别人分支");
      const { startFix } = await import("../../../../src/loops/coding/review/review-fix.ts");
      await expect(startFix(app, r.id, { findingIds: [], text: "顺手改掉" }, "owner")).rejects.toThrow(/别人的分支/);
      expect((await listRuns(app, { kind: "code" })).some((x) => (x.input as { fromReview?: string }).fromReview === r.id)).toBe(false);
      // A review from before this was looked at (nothing on the run): the commits are looked at when it matters,
      // and a “按评审修改？” card it left open is closed at the next start instead of waiting for a click.
      await run(app.db, "update runs set output = json_remove(output, '$.othersWork') where id = ?", r.id);
      const { createAsk, getAsk } = await import("../../../../src/kernel/asks/asks.ts");
      const stale = await createAsk(app, { userId: "owner", runId: r.id, question: "**分支评审要求修改**", options: [{ label: "按评审修改" }, { label: "先不改" }], context: { handler: "review-done", codeRunId: r.id, labels: ["按评审修改", "先不改"] } });
      const { reconcileWaiting } = await import("../../../../src/loops/coding/code-loop.ts");
      await reconcileWaiting(app);
      expect(await getAsk(app, stale.id)).toMatchObject({ status: "cancelled", result: expect.stringContaining("别人的分支") });
      expect((await getRun(app, r.id)).output.othersWork).toBe(true);
      const fix = await startFix(app, r.id, { findingIds: [], text: "我自己接手改", ownHand: true }, "owner");
      expect((fix.input as { fromReview?: string }).fromReview).toBe(r.id);
      await cancelRun(app, fix.id);
      await discardCodeRun(app, r.id);
      // Whoever starts the review can say so outright, whatever the commits look like; a re-review keeps it.
      const said = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/refund", task: "评审退款分支", fetch: false, othersWork: true }, undefined, "owner");
      expect(isOthersReview(said)).toBe(true);
      const mine = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/xiaowang", fetch: false, othersWork: false }, undefined, "owner");
      expect(isOthersReview(mine)).toBe(false);
      await cancelRun(app, said.id);
      await cancelRun(app, mine.id);
    } finally {
      git("branch", "-q", "-D", "feature/xiaowang");
      await server.close();
    }
  }, 120000);

  it("splits the requirement into change points next to the checks, or on request for an earlier review", async () => {
    // A plan without the business check: the split runs on its own.
    fake("reviewer");
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/refund", task: "评审退款分支", fetch: false }, undefined, "owner");
      await exec(r);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      const reviews = async () => (await (await fetch(`${app.baseUrl}/api/runs/${r.id}/reviews`)).json()) as { rounds: { changePoints: { id: string }[] | null }[] };
      expect((await reviews()).rounds[0].changePoints?.map((p) => p.id)).toEqual(["C1"]);
      // The made-up source id was refused, the corrected submission kept.
      expect((await runEvents(app, r.id)).some((e) => JSON.stringify(e.data).includes("拆分完成 true"))).toBe(true);
      // The split and the check ran side by side; their text stays apart, each tagged with its check.
      // (review-lead's planning and ruling are tagged as the lead's phase, not a check.)
      const texts = ((await runEvents(app, r.id)).filter((e) => e.type === "text") as unknown as { data: { check?: string; phase?: string; text: string } }[]).filter((e) => e.data.phase !== "lead");
      expect(new Set(texts.map((e) => e.data.check))).toEqual(new Set(["split", "reviewer"]));
      expect(texts.filter((e) => e.data.check === "reviewer").some((e) => e.data.text.includes("拆分完成"))).toBe(false);

      await setRunOutput(app, r.id, { changePoints: null });
      const res = await fetch(`${app.baseUrl}/api/runs/${r.id}/change-points`, { method: "POST" });
      const splitRun = (await res.json()) as { id: string; kind: string };
      expect(splitRun.kind).toBe("review");
      await run(app.db, "update runs set status = 'running' where id = ?", splitRun.id);
      await __testHandlers.get("review")!({ app, run: await getRun(app, splitRun.id), signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, splitRun.id, type, data)), output: (data) => setRunOutput(app, splitRun.id, data) });
      expect((await reviews()).rounds[0].changePoints?.map((p) => p.id)).toEqual(["C1"]);
      // The run page finds the split's process through the round.
      expect(((await reviews()).rounds[0] as unknown as { reviewRuns: { id: string }[] }).reviewRuns.map((x) => x.id)).toEqual([splitRun.id]);

      // Reworking the split by the owner's note: refused while a split is still running, then the
      // points as they stand and the note reach the splitter, which nests the point under a page.
      const again = () => fetch(`${app.baseUrl}/api/runs/${r.id}/change-points`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ revise: true, note: "按页面分组" }) });
      expect((await again()).status).toBe(409);
      await run(app.db, "update runs set status = 'done' where id = ?", splitRun.id);
      const resplit = (await (await again()).json()) as { id: string; title: string };
      expect(resplit.title).toMatch(/^重新整理需求拆分/);
      await run(app.db, "update runs set status = 'running' where id = ?", resplit.id);
      await __testHandlers.get("review")!({ app, run: await getRun(app, resplit.id), signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, resplit.id, type, data)), output: (data) => setRunOutput(app, resplit.id, data) });
      const tree = (await reviews()).rounds[0].changePoints as { id: string; parent?: string }[];
      expect(tree.map((p) => [p.id, p.parent])).toEqual([["M1", undefined], ["C1", "M1"]]);
      expect((await runEvents(app, resplit.id)).some((e) => JSON.stringify(e.data).includes("重新整理 true true"))).toBe(true);
      await run(app.db, "update runs set status = 'done' where id = ?", resplit.id);
      await discardCodeRun(app, r.id);
    } finally {
      await server.close();
    }
  }, 120000);

  it("codes on top of a branch when asked (from_branch)", async () => {
    const tip = resolveRef(dir, "feature/refund")!.commit;
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "按评审意见修改", input: { task: "按评审意见修改", repos: ["shop-api"], fromBranches: { "shop-api": "feature/refund" } } });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      await exec(r);
      const [wt] = await worktreesOf(app, r.id);
      expect(wt.base).toBe(tip);
      expect(wt.targetBranch).toBe("feature/refund");
      // The change is relative to the branch: only the coder's line, not the branch's own commits.
      const patch = (await codePatches(app, r.id))[0].patch;
      expect(patch).toContain("export const round");
      expect(patch).not.toContain("lines.ts");
      await discardCodeRun(app, r.id);
    } finally {
      await server.close();
    }
  }, 120000);

  it("codes in a reused workspace: dependencies are prepared once and stay for the next run", async () => {
    fake();
    writeFileSync(join(dir, ".git", "info", "exclude"), "node_modules/\n");
    const before = (await getSpace(app, "shop-api")).settings;
    const setup = `node -e "const fs=require('fs');fs.mkdirSync('node_modules',{recursive:true});fs.appendFileSync('node_modules/installs','x')"`;
    await updateSpace(app, "shop-api", { settings: { ...before, pool: 1, setupCommand: setup } });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      for (const n of [1, 2]) {
        const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: `第 ${n} 次`, input: { task: "按评审意见修改", repos: ["shop-api"], fromBranches: { "shop-api": "feature/refund" } } });
        await exec(r);
        const [wt] = await worktreesOf(app, r.id);
        expect(wt.slot).toBe(managedSlot(app, "shop-api", 1));
        const prepared = (await runEvents(app, r.id)).filter((e) => String((e.data as { text?: string }).text ?? "").startsWith("准备依赖"));
        expect(prepared).toHaveLength(n === 1 ? 1 : 0);
        expect(readFileSync(join(wt.slot!, "node_modules", "installs"), "utf8")).toBe("x");
        expect((await codePatches(app, r.id))[0].patch).not.toContain("node_modules");
        await run(app.db, "update runs set status = 'done' where id = ?", r.id);
        await discardCodeRun(app, r.id);
      }
    } finally {
      await updateSpace(app, "shop-api", { settings: before });
      await server.close();
    }
  }, 120000);

  it("codes on a work branch: commits per round, the main directory that has the branch follows, then squash and confirm", async () => {
    fake();
    const server = await startServer(app, { port: 0, quiet: true });
    const status = () => git("status", "--porcelain").trim();
    const on = () => git("symbolic-ref", "--short", "HEAD").trim();
    const start = on();
    try {
      // A new delegation: a temporary branch cut from the main directory's HEAD, in a lent workspace.
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "只退未发货行", input: { task: "按评审意见修改", repos: ["shop-api"] } });
      await exec(r);
      const [wt] = await worktreesOf(app, r.id);
      expect(wt).toMatchObject({ commits: true, newBranch: true, branch: `omem/${r.id}`, cutFrom: start, slot: managedSlot(app, "shop-api", 1) });
      expect(git("log", "-1", "--format=%s", wt.branch)).toContain("第 1 轮没提交的改动");
      expect(git("show", `${wt.branch}:refund.ts`)).toContain("round = 1");
      // The main directory is untouched until the owner checks the branch out there.
      expect(status()).toBe("");
      expect(on()).toBe(start);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);

      const { renameWorkBranch, checkoutInMain, siblingsText, branchStatus } = await import("../../../../src/loops/coding/branch/code-branch.ts");
      await renameWorkBranch(app, r.id, "shop-api", "feat/refund-shipped");
      expect((await worktreesOf(app, r.id))[0].branch).toBe("feat/refund-shipped");
      await checkoutInMain(app, r.id, "shop-api");
      expect(on()).toBe("feat/refund-shipped");
      expect((await branchStatus(app, r.id))[0]).toMatchObject({ branch: "feat/refund-shipped", inMain: true, pushed: false, remote: false });

      // A parallel delegation gets its own branch and workspace, and is told about this one.
      const r2 = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "另一处", input: { task: "按评审意见修改", repos: ["shop-api"] } });
      await exec(r2);
      const [wt2] = await worktreesOf(app, r2.id);
      expect(wt2.slot).toBe(managedSlot(app, "shop-api", 2));
      expect(await siblingsText(app, "shop-api", r2.id)).toContain("feat/refund-shipped：只退未发货行");
      await run(app.db, "update runs set status = 'done' where id = ?", r2.id);

      // The next round works detached at the branch's tip and fast-forwards the main directory.
      const next = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "只退未发货行", input: { task: "上一轮评审要求修改", repos: ["shop-api"], continueFrom: r.id, round: 2 } });
      await exec(next);
      expect(git("log", "-1", "--format=%s")).toContain("第 2 轮没提交的改动");
      expect(git("rev-parse", "HEAD").trim()).toBe(git("rev-parse", "feat/refund-shipped").trim());
      expect(status()).toBe("");
      expect(readFileSync(join(dir, "refund.ts"), "utf8")).toContain("round = 1");
      await run(app.db, "update runs set status = 'done' where id = ?", next.id);
      expect((await branchStatus(app, next.id))[0].commits).toHaveLength(2);

      // Confirming squashes when asked; with no origin it stays local. The workspace is given back.
      const res = await applyCodeRun(app, next.id, { squash: "退款只按未发货的行计算" }) as Awaited<ReturnType<typeof applyCodeRun>> & { notes: string[] };
      expect(res.notes.join("\n")).toMatch(/2 个提交压缩成一个[\s\S]*没有 origin/);
      expect(git("log", "-1", "--format=%s").trim()).toBe("退款只按未发货的行计算");
      expect(status()).toBe("");
      expect((await getRun(app, r.id)).output.appliedAt).toBeTruthy();
      await expect(() => discardCodeRun(app, r.id)).rejects.toThrow(/确认过/);

      // The item the other one was for ends: its workspace is given back, its branch stays.
      const { upsertItem } = await import("../../../../src/context/items/store.ts");
      const { linkRunToItem } = await import("../../../../src/context/items/work/materials.ts");
      const item = await upsertItem(app, undefined, { spaceId: "personal", title: "另一处", kind: "todo" }, "user");
      await linkRunToItem(app, await getRun(app, r2.id), item.id, "owner");
      await upsertItem(app, item.id, { status: "done" }, "user");
      await new Promise((ok) => setTimeout(ok, 200));
      expect(existsSync(wt2.path)).toBe(false);
      expect(git("branch", "--list", wt2.branch).trim()).not.toBe("");
      // Discarding the other one deletes the branch it made (never pushed, checked out nowhere).
      await discardCodeRun(app, r2.id);
      expect(git("branch", "--list", wt2.branch).trim()).toBe("");
      git("checkout", "-q", start);
    } finally {
      await server.close();
    }
  }, 180000);

  it("re-reviews a branch that moved: the change since, the open findings ruled one by one, the comments to resolve", async () => {
    fake();
    const server = await startServer(app, { port: 0, quiet: true });
    const start = git("rev-parse", "--abbrev-ref", "HEAD").trim();
    git("branch", "-q", "-f", "feature/rr", "feature/refund");
    try {
      const { upsertItem, itemEvents } = await import("../../../../src/context/items/store.ts");
      const { reviewsOf } = await import("../../../../src/loops/coding/review/review.ts");
      const { openPrior, rereviewText } = await import("../../../../src/loops/coding/review/rereview.ts");
      const item = await upsertItem(app, undefined, { spaceId: "shop-api", title: "退款需求的评审", kind: "todo" }, "user");
      const first = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/rr", task: "评审退款分支", fetch: false, itemId: item.id }, undefined, "owner");
      await exec(first);
      await run(app.db, "update runs set status = 'done' where id = ?", first.id);
      const findings = (await reviewsOf(app, [first.id])).flatMap((r) => r.findings);
      const shipped = findings.find((f) => f.title === "已发货行不能退")!;
      // The assistant posted it on the platform the change is reviewed on and says which comment it is.
      const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop-api", spaces: ["shop-api"], tools: null, actor: "agent" };
      const linked = await callTool(ctx, "revise_finding", { run_id: first.id, finding_id: shipped.id, comment: { url: "https://code.example.com/shop/merge_requests/7#note_11", ref: "note_11" } });
      expect(linked.isError).toBeFalsy();
      // A comment only: the description stays as the check wrote it.
      expect((await reviewsOf(app, [first.id])).flatMap((r) => r.findings).find((f) => f.id === shipped.id)!.revised).toBeNull();

      // The author pushes a fix and answers.
      git("checkout", "-q", "feature/rr");
      commit({ "refund.ts": "export function refundAmount(lines: Line[]) {\n  return lines.filter((l) => !l.shipped).length;\n}\n" }, "过滤已发货的行");
      git("checkout", "-q", start);
      // The owner names an AI for one check: unknown names are refused, the named one is kept.
      expect((await callTool(ctx, "review_branch", { rereview_of: first.id, fetch: false, review_executions: { nope: { profile: "fake", source: "user", reason: "x" } } })).text).toMatch(/没有这些评审项：nope/);
      const queued = await callTool(ctx, "review_branch", { rereview_of: first.id, note: "命名的事和作者说好了下个需求改", inputs: "作者在 MR 上回复：已发货的行已经过滤", fetch: false, review_executions: { "review-business": { profile: "fake", source: "user", reason: "本人点名业务评审用它" } } });
      expect(queued.isError).toBeFalsy();
      const second = await getRun(app, queued.text.match(/运行 (\S+)（/)![1]);
      expect(second.input).toMatchObject({ rereviewOf: first.id, itemId: item.id, rereviewNote: expect.stringContaining("命名"), previousTips: { "shop-api": expect.any(String) }, reviewExecutions: { "review-business": { profile: "fake" } } });
      expect((await openPrior(app, second.id)).map((f) => f.title).sort()).toEqual(["已发货行不能退", "命名可以更具体", "可以补一条测试"].sort());
      await exec(await getRun(app, second.id));
      await run(app.db, "update runs set status = 'done' where id = ?", second.id);

      // The checks read the change since the first review and the open findings.
      const reviews = await reviewsOf(app, [second.id]);
      expect(reviews.find((r) => r.check_name === "review-business")!.summary).toContain("看了增量");
      const state = async (title: string) => (await reviewsOf(app, [first.id])).flatMap((r) => r.findings).find((f) => f.title === title)!;
      expect(await state("已发货行不能退")).toMatchObject({ resolution: "fixed", resolved_run: second.id, checked_run: second.id });
      expect(await state("命名可以更具体")).toMatchObject({ resolution: "still", resolution_note: "名字还是 refundAmount", resolved_run: null });
      expect(await state("可以补一条测试")).toMatchObject({ resolution: "unchecked", checked_run: second.id });
      // Still there is the same row, not a new one; the new one is new.
      expect(reviews.flatMap((r) => r.findings).map((f) => f.title)).toEqual(["复审时发现的新问题"]);
      const out = (await getRun(app, second.id)).output as { rereview: { fixed: number[]; still: number[]; unchecked: number[]; added: number; stillBlocking: number; resolvable: { id: number; ref?: string }[] } };
      expect(out.rereview).toMatchObject({ fixed: [shipped.id], added: 1, resolvable: [{ id: shipped.id, ref: "note_11" }] });
      // The naming one still there is a nit and the new one minor: the branch passes this time.
      expect(out.rereview.stillBlocking).toBe(0);
      expect((await itemEvents(app, item.id)).map((e) => e.text).join("\n")).toMatch(/分支复审通过.*上次留下 3 条：已修 1、仍在 1、没复核 1；新问题 1 条；评审平台上可以 resolve 的评论 1 条/);

      // A third look: what is fixed is done with; a rewritten history is read in full.
      git("branch", "-q", "-f", "feature/rr", "main");
      git("checkout", "-q", "feature/rr");
      commit({ "refund.ts": "export const rewritten = 1;\n" }, "重写");
      git("checkout", "-q", start);
      const third = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/rr", fetch: false, rereviewOf: second.id, previousTips: ((await getRun(app, second.id)).output as { worktrees: { space: string; tip: string }[] }).worktrees.reduce((m, w) => ({ ...m, [w.space]: w.tip }), {}) }, undefined, "owner");
      expect((await openPrior(app, third.id)).map((f) => f.title).sort()).toEqual(["命名可以更具体", "可以补一条测试", "复审时发现的新问题"].sort());
      const tip = git("rev-parse", "feature/rr").trim();
      expect(await rereviewText(app, third.id, [{ space: "shop-api", path: dir, tip }])).toContain("历史被改写");
      await cancelRun(app, third.id);
      // Not a branch review: nothing to re-review.
      const plain = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "交办", input: { task: "x", repos: ["shop-api"] } });
      expect((await callTool(ctx, "review_branch", { rereview_of: plain.id })).text).toMatch(/不是分支评审/);
      expect((await callTool(ctx, "review_branch", { fetch: false })).text).toMatch(/要写 repo_spaces 和 branch/);
      await cancelRun(app, plain.id);
      await discardCodeRun(app, first.id);
      await discardCodeRun(app, second.id);
    } finally {
      git("checkout", "-q", start);
      git("branch", "-q", "-D", "feature/rr");
      await server.close();
    }
  }, 180000);
});

describe("a branch review an outside Agent on another device does itself", () => {
  it("prepares the branch here, waits for the Agent's submissions without asking a model here, then rules", async () => {
    // No backend at all: anything that asked a model here would fail.
    app.config.agents.default = "no-such-backend";
    app.config.review = { rereviewAllEvery: 2, checks: {} };
    const peerCtx = (caller: string): ToolContext => ({ userId: "owner", app, runId: null, spaceId: "shop-api", spaces: null, tools: null, actor: "agent", agentProfile: `peer:${caller}`, model: "claude-test", peer: { caller, session: "评审" } });
    const ctx = peerCtx("laptop");
    expect((await callTool(ctx, "review_branch", { repo_spaces: ["shop-api"], branch: "feature/refund", fetch: false, review_execution: { profile: "x", reason: "y" } })).text).toMatch(/它自己做/);
    const started = await callTool(ctx, "review_branch", { repo_spaces: ["shop-api"], branch: "feature/refund", task: "退款只按未发货的行计算", fetch: false, review_checks: ["review-style"] });
    expect(started.isError).toBeFalsy();
    const runId = started.text.match(/运行 (r\w+)/)![1];
    expect((await callTool(ctx, "review_task", { run_id: runId })).text).toMatch(/还在准备/);

    await run(app.db, "update runs set status = 'running' where id = ?", runId);
    const out = (await __testHandlers.get("code")!({
      app, run: await getRun(app, runId), signal: new AbortController().signal,
      event: (type, data) => dbLater(() => addRunEvent(app, runId, type, data)),
      output: (data) => setRunOutput(app, runId, data),
    })) as { verdict: string };
    await run(app.db, "update runs set status = 'done' where id = ?", runId);
    expect(out.verdict).toBe("awaiting-peer");
    // Nobody here picks the checks: the functional one and the one the owner named.
    const plan = (await getRun(app, runId)).output.reviewPlan as { checks: string[] };
    expect(plan.checks).toEqual(["reviewer", "review-style"]);

    // The brief: the materials, each check's own guide, how to hand in; the diff by pages.
    const brief = (await callTool(ctx, "review_task", { run_id: runId })).text;
    expect(brief).toContain("退款只按未发货的行计算");
    expect(brief).toContain("你是规范评审者");
    expect(brief).toMatch(/还没提交：.*、/);
    const diff = (await callTool(ctx, "review_task", { run_id: runId, part: "diff" })).text;
    expect(diff).toContain("shippedOnly");
    expect(diff).toContain("diff 到此为止");
    // Another device, or this machine's own reviewers, cannot hand in for it.
    expect((await callTool(peerCtx("other"), "review_task", { run_id: runId })).text).toMatch(/不是 other/);
    expect((await callTool({ ...ctx, peer: undefined }, "review_task", { run_id: runId })).isError).toBe(true);
    expect((await callTool(ctx, "submit_review", { verdict: "approved", summary: "x", findings: [], run_id: runId, check: "review-arch" })).text).toMatch(/没有评审项 review-arch/);

    const points = await callTool(ctx, "submit_change_points", { run_id: runId, change_points: [{ id: "C1", title: "只退未发货的行", status: "done", locations: [{ file: "refund.ts", start: 1, end: 3 }] }] });
    expect(points.isError).toBeFalsy();
    const first = await callTool(ctx, "submit_review", { run_id: runId, check: "reviewer", verdict: "changes_requested", summary: "过滤条件反了", findings: [{ severity: "blocker", file: "lines.ts", line: 2, title: "过滤了已发货的行", suggestion: "改成 l.shipped === false 的反面" }] });
    expect(first.text).toMatch(/还差：review-style/);
    expect((await listRuns(app, { includeQuiet: true })).filter((r) => r.kind === "review" && r.parentId === runId)).toHaveLength(0);
    const last = await callTool(ctx, "submit_review", { run_id: runId, check: "review-style", verdict: "approved", summary: "写法和相邻代码一致", findings: [] });
    expect(last.text).toMatch(/都交齐了/);
    expect((await callTool(ctx, "submit_review", { run_id: runId, check: "review-style", verdict: "approved", summary: "again", findings: [] })).text).toMatch(/不再接收/);

    // The queued ruling reads the submissions; the host merges them (no lead, no model).
    const ruling = (await listRuns(app, { includeQuiet: true })).find((r) => r.kind === "review" && r.parentId === runId)!;
    await __testHandlers.get("review")!({ app, run: ruling, signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, ruling.id, type, data)), output: () => {} });
    const done = (await getRun(app, runId)).output as { verdict: string; reviewStage: string; reviewLead: { by: string }; changePoints: { points: unknown[] } };
    expect(done).toMatchObject({ verdict: "changes-requested", reviewStage: "done", reviewLead: { by: "host" } });
    expect(done.changePoints.points).toHaveLength(1);
    const { reviewsOf } = await import("../../../../src/loops/coding/review/review.ts");
    expect((await reviewsOf(app, [runId])).map((r) => [r.check_name, r.profile_id, r.model])).toEqual(expect.arrayContaining([["reviewer", "peer:laptop", "claude-test"], ["review-style", "peer:laptop", "claude-test"]]));
    await discardCodeRun(app, runId);
  }, 120000);
});
