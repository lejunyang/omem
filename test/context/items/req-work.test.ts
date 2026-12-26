import { seqMap } from "../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { recordReview, roundFindings } from "../../../src/loops/coding/review/review.ts";
import { codeHere, fixedByInfo, inheritedSplit, markFindingsFixed, newerWork, reviseFinding, sameBranchWork, setFindingSuggestion, startFix, sweepRoundAsks } from "../../../src/loops/coding/review/review-fix.ts";
import { createAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { listTasks, taskText } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { OWNER } from "../../../src/core/users.ts";
import { addLocalMaterials } from "../../../src/context/items/work/materials.ts";
import { saveReqs } from "../../../src/context/items/work/requirements.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { reqWork, reqWorkMarks } from "../../../src/context/items/work/work.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const dir = mkdtempSync(join(tmpdir(), "omem-req-work-"));
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
git("init", "-q", "-b", "main");
writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
git("add", "-A");
git("commit", "-q", "-m", "init");
await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });

describe("coding seen from the requirement tree", () => {
  it("puts an item's delegation in the item's space, lists it on the item's nodes, and follows the owner's rewritten suggestion", async () => {
    const tree = await saveReqs(app, [
      { op: "add", key: "page", kind: "page", title: "退款申请页" },
      { op: "add", key: "amount", parent: "$page", kind: "feature", title: "退款金额只算未发货的行" },
    ], { by: "user", label: "本人" }, { canWrite: () => {}, canRead: () => {}, defaultSpace: "shop" });
    const page = tree.keys.page, amount = tree.keys.amount;
    const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "退款改造", userId: OWNER }, "user");
    await addLocalMaterials(app, item.id, [{ kind: "req", ref: page }], OWNER, "user");

    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: null, actor: "agent" };
    const started = await callTool(ctx, "delegate_code", { repo_spaces: ["shop-api"], task: "退款只按未发货的行计算", conditions: [], item_id: item.id });
    expect(started.isError).toBeFalsy();
    const id = started.text.match(/运行 (r\w+)/)![1];
    // The business of the item's requirement tree: not the first repository, nor the item's own (personal) space.
    expect((await getRun(app, id)).spaceId).toBe("shop");

    // The item is about the page: the feature under it and the page itself both show the work.
    expect((await reqWork(app, amount, OWNER)).map((w) => [w.rootId, w.stage])).toEqual([[id, "coding"]]);
    expect(await reqWork(app, page, OWNER)).toHaveLength(1);
    expect((await reqWorkMarks(app, "shop", OWNER)).get(page)).toEqual({ total: 1, waiting: 0 });

    // Reviewed and waiting for the owner, with one finding to decide.
    await run(app.db, "update runs set status = 'done' where id = ?", id);
    await setRunOutput(app, id, { verdict: "changes-requested", worktrees: [{ space: "shop-api", path: dir, branch: "omem/refund", base: "main", targetBranch: "main" }] });
    await recordReview(app, { codeRunId: id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "运费没按比例", findings: [{ severity: "major", file: "refund.ts", line: 1, title: "运费没有按比例退", detail: "整单运费都退了", suggestion: "按已发货金额扣掉运费", evidence: [], confidence: "high" }] });
    const [w] = await reqWork(app, amount, OWNER);
    expect(w).toMatchObject({ stage: "owner", open: 1, branch: "main", rounds: [id], branchWork: false });
    expect((await reqWorkMarks(app, "shop", OWNER)).get(page)).toEqual({ total: 1, waiting: 1 });
    // Rounds committed on a work branch: the list says “confirm and push”, not “apply”.
    const patchTree = { space: "shop-api", path: dir, branch: "omem/refund", base: "main", targetBranch: "main" };
    await setRunOutput(app, id, { worktrees: [{ ...patchTree, commits: true }] });
    expect((await reqWork(app, amount, OWNER))[0].branchWork).toBe(true);
    await setRunOutput(app, id, { worktrees: [patchTree] });

    // The owner rewrites the suggestion: kept beside the original, the finding is now one to fix.
    const f = (await roundFindings(app, id, 1))[0];
    expect(await setFindingSuggestion(app, id, f.id, "运费按未发货金额占比退，不是扣掉已发货的")).toMatchObject({ decision: "fix" });
    expect((await roundFindings(app, id, 1))[0]).toMatchObject({ suggestion: "按已发货金额扣掉运费", owner_suggestion: "运费按未发货金额占比退，不是扣掉已发货的" });
    expect((await reqWork(app, amount, OWNER))[0].open).toBe(0);
    // The same text as the reviewer's is no rewrite; empty goes back to the original.
    expect((await setFindingSuggestion(app, id, f.id, "按已发货金额扣掉运费")).ownerSuggestion).toBeNull();
    await setFindingSuggestion(app, id, f.id, "运费按未发货金额占比退，不是扣掉已发货的");

    // The next round acts on the owner's version only: the finding is a task whose text carries it.
    const next = await startFix(app, id, { findingIds: [f.id] }, OWNER);
    const fixTask = (await listTasks(app, id)).find((x) => x.origin.findings?.includes(f.id))!;
    const task = await taskText(app, fixTask);
    expect(fixTask.doneWhen).toBe("运费按未发货金额占比退，不是扣掉已发货的");
    expect(task).toContain("建议（本人改写，以此为准）：运费按未发货金额占比退");
    expect(task).not.toContain("按已发货金额扣掉运费");
    expect(next.spaceId).toBe("shop");
    expect((await reqWork(app, amount, OWNER))[0]).toMatchObject({ rounds: [id, next.id], stage: "coding" });

    await setFindingSuggestion(app, id, f.id, "");
    expect((await roundFindings(app, id, 1))[0].owner_suggestion).toBeNull();
  });

  it("fixes findings of two reviews of the same branch in one go", async () => {
    const review = async (title: string) => {
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title, input: { branches: { "shop-api": { branch: "feat/refund" } }, repos: ["shop-api"] } });
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      return r;
    };
    const a = await review("评审 A"), b = await review("评审 B");
    await recordReview(app, { codeRunId: a.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "", findings: [{ severity: "minor", title: "A 说的问题", detail: "", suggestion: "", evidence: [], confidence: "high" }] });
    await recordReview(app, { codeRunId: b.id, round: 1, check: "review-style", verdict: "changes_requested", summary: "", findings: [{ severity: "nit", title: "B 说的风格问题", detail: "", suggestion: "改成查表", evidence: [], confidence: "high" }, { severity: "minor", title: "B 没选的问题", detail: "", suggestion: "", evidence: [], confidence: "high" }] });
    expect((await sameBranchWork(app, a.id, OWNER)).map((w) => w.rootId)).toEqual([b.id]);
    const [fa] = await roundFindings(app, a.id, 1);
    const [fb, fb2] = await roundFindings(app, b.id, 1);
    // Both reviews wait for the owner on the home page.
    const card = (runId: string, handler: string) => createAsk(app, { userId: "owner", runId, conversationId: null, question: "怎么继续？", options: [{ label: "按评审修改" }], context: { handler, codeRunId: runId } });
    const cardA = await card(a.id, "review-done"), cardB = await card(b.id, "review-done"), retryB = await card(b.id, "review-retry");
    // Without saying so, another review's finding is not this one's.
    await expect(startFix(app, a.id, { findingIds: [fa.id, fb.id] }, OWNER)).rejects.toThrow(/同一分支/);
    const fix = await startFix(app, a.id, { findingIds: [fa.id, fb.id], withSameBranch: true }, OWNER);
    const task = String((fix.input as { task: string }).task);
    expect(task).toMatch(/A 说的问题[\s\S]*B 说的风格问题[\s\S]*改成查表/);
    expect(task).toContain(`以及同一分支的 ${b.id}`);
    expect((await roundFindings(app, b.id, 1)).map((f) => f.decision)).toEqual(["fix", "later"]);
    expect(fb2.title).toBe("B 没选的问题");
    // Taken up in one fix: neither review's cards wait any longer, the other one's included.
    expect(await seqMap([cardA, cardB, retryB], async (c) => (await getAsk(app, c.id)).status)).toEqual(["cancelled", "cancelled", "cancelled"]);

    // B, opened later, shows the chosen finding as taken on by the fix and names the fix as the newer code.
    await run(app.db, "update runs set created_at = ? where id = ?", new Date(Date.now() + 1000).toISOString(), fix.id);
    expect((await roundFindings(app, b.id, 1)).map((f) => f.fixed_by ?? null)).toEqual([fix.id, null]);
    expect((await fixedByInfo(app, [fix.id]))[fix.id]).toMatchObject({ rootId: fix.id, applied: false, discarded: false });
    expect((await newerWork(app, b.id, OWNER))?.rootId).toBe(fix.id);
    expect(await newerWork(app, fix.id, OWNER)).toBeNull();
    // Fixed elsewhere: the owner marks the other one too, and can take it back; only code on the branch counts.
    await markFindingsFixed(app, b.id, [fb2.id], fix.id, OWNER);
    expect((await roundFindings(app, b.id, 1))[1].fixed_by).toBe(fix.id);
    await markFindingsFixed(app, b.id, [fb2.id], null, OWNER);
    expect((await roundFindings(app, b.id, 1))[1].fixed_by).toBeNull();
    const elsewhere = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "别的分支", input: { branches: { "shop-api": { branch: "feat/other" } }, repos: ["shop-api"] } });
    await expect(() => markFindingsFixed(app, b.id, [fb2.id], elsewhere.id, OWNER)).rejects.toThrow(/同一分支/);
    await expect(() => markFindingsFixed(app, b.id, [fa.id], fix.id, OWNER)).rejects.toThrow(/不属于/);
    // A discarded fix no longer counts.
    await setRunOutput(app, fix.id, { ...(await getRun(app, fix.id)).output, discardedAt: new Date().toISOString() });
    expect((await fixedByInfo(app, [fix.id]))[fix.id].discarded).toBe(true);
  });

  it("closes the cards of rounds a work has moved past, left open before", async () => {
    const first = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "交办", input: { task: "x", repos: ["shop-api"] } });
    await run(app.db, "update runs set status = 'done' where id = ?", first.id);
    const second = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "交办第 2 轮", input: { task: "y", repos: ["shop-api"], continueFrom: first.id, round: 2 } });
    const old = await createAsk(app, { userId: "owner", runId: first.id, conversationId: null, question: "停下来了", context: { handler: "review-escalation", codeRunId: first.id } });
    const current = await createAsk(app, { userId: "owner", runId: second.id, conversationId: null, question: "评审计划", context: { handler: "review-plan", codeRunId: second.id } });
    const agentQuestion = await createAsk(app, { userId: "owner", runId: first.id, conversationId: null, question: "要改哪个文件？" });
    expect(await sweepRoundAsks(app)).toBe(1);
    expect(await seqMap([old, current, agentQuestion], async (c) => (await getAsk(app, c.id)).status)).toEqual(["cancelled", "pending", "pending"]);
    // Discarded: the latest round's card goes too.
    await setRunOutput(app, second.id, { discardedAt: new Date().toISOString() });
    await sweepRoundAsks(app);
    expect((await getAsk(app, current.id)).status).toBe("cancelled");
  });

  it("lets a round without a requirement split borrow the latest one of the branch", async () => {
    const reviewRun = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "分支评审", input: { branches: { "shop-api": { branch: "feat/split" } }, repos: ["shop-api"] } });
    await recordReview(app, { codeRunId: reviewRun.id, round: 1, check: "review-business", verdict: "approved", summary: "", findings: [], changePoints: [{ id: "C1", title: "退款金额", status: "done", requirement: "", implementation: "", refs: [], locations: [{ file: "refund.ts" }] }] });
    const tidy = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "整理代码", input: { task: "改风格", repos: ["shop-api"], fromBranches: { "shop-api": "feat/split" } } });
    await run(app.db, "update runs set created_at = ? where id = ?", new Date(Date.now() + 2000).toISOString(), tidy.id);
    expect(await inheritedSplit(app, tidy.id, OWNER)).toMatchObject({ runId: reviewRun.id, rootId: reviewRun.id, title: "分支评审", sameWork: false, branchReview: true });
    // Another branch's split is not borrowed.
    const other = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "别的分支", input: { task: "x", repos: ["shop-api"], fromBranches: { "shop-api": "feat/none" } } });
    expect(await inheritedSplit(app, other.id, OWNER)).toBeNull();
  });
  it("codes a fix here after an outside Agent coded the rounds before, and re-describes a finding", async () => {
    const peerCoder = { caller: "laptop", session: "s" };
    const root = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "外部编码", input: { task: "改退款", repos: ["shop-api"], peerCoder } });
    await run(app.db, "update runs set status = 'done' where id = ?", root.id);
    await setRunOutput(app, root.id, { verdict: "changes-requested", worktrees: [{ space: "shop-api", path: dir, branch: "omem/peer", base: "main", targetBranch: "main" }] });
    await recordReview(app, { codeRunId: root.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "", findings: [{ severity: "major", file: "refund.ts", line: 1, title: "入口消失", detail: "重新审核后入口消失", suggestion: "", evidence: [], confidence: "high" }] });
    const f = (await roundFindings(app, root.id, 1))[0];

    // Re-described: new wording, the first one kept; again keeps the first.
    await reviseFinding(app, root.id, f.id, { title: "工具重新提交审核后，『取消挂载』按钮不再显示", detail: "**现在的实现**\n- [按钮条件](refund.ts:1)" });
    await reviseFinding(app, root.id, f.id, { detail: "**问题**\n- 按钮不显示" });
    const revised = (await roundFindings(app, root.id, 1))[0];
    expect(revised).toMatchObject({ title: "工具重新提交审核后，『取消挂载』按钮不再显示", detail: "**问题**\n- 按钮不显示" });
    expect(JSON.parse(revised.revised!)).toMatchObject({ title: "入口消失", detail: "重新审核后入口消失" });

    // The owner's fix round is coded and reviewed here, not left for the outside Agent.
    const next = await startFix(app, root.id, { findingIds: [f.id] }, OWNER);
    expect((next.input as { peerCoder?: unknown }).peerCoder).toBeUndefined();

    // A round that did wait for it can be handed to this machine; the finding follows.
    await run(app.db, "update runs set status = 'done' where id = ?", next.id);
    await setRunOutput(app, next.id, { verdict: "awaiting-peer-code" });
    await run(app.db, "update runs set input = json_set(input, '$.peerCoder', json(?)) where id = ?", JSON.stringify(peerCoder), next.id);
    const here = await codeHere(app, next.id, OWNER);
    expect(here.input).toMatchObject({ task: (next.input as { task: string }).task, continueFrom: root.id, round: 3 });
    expect((here.input as { peerCoder?: unknown }).peerCoder).toBeUndefined();
    expect((await roundFindings(app, root.id, 1))[0].fixed_by).toBe(here.id);
    await expect(() => codeHere(app, root.id, OWNER)).rejects.toThrow(/不是在等/);
  });
});

describe("a delegation in another repository than the item's code", () => {
  it("has the item only as background: no requirement points, flow or material link", async () => {
    const toolDir = mkdtempSync(join(tmpdir(), "omem-req-work-tool-"));
    const tgit = (...args: string[]) => execFileSync("git", args, { cwd: toolDir, encoding: "utf8", env });
    tgit("init", "-q", "-b", "main");
    writeFileSync(join(toolDir, "mock.ts"), "export const mock = 0;\n");
    tgit("add", "-A");
    tgit("commit", "-q", "-m", "init");
    await createSpace(app, { id: "mock-tool", name: "联调用的 Mock 工具", kind: "repo", rootPath: toolDir });
    const tree = await saveReqs(app, [{ op: "add", key: "page", kind: "page", title: "订单详情页" }, { op: "add", parent: "$page", kind: "feature", title: "详情页显示可退金额" }],
      { by: "user", label: "本人" }, { canWrite: () => {}, canRead: () => {}, defaultSpace: "shop" });
    const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "订单详情改造", userId: OWNER }, "user");
    await addLocalMaterials(app, item.id, [{ kind: "req", ref: tree.keys.page }], OWNER, "user");
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: null, actor: "agent" };
    const { workItem, materialsBrief, itemsOfRun } = await import("../../../src/context/items/work/materials.ts");
    const { readCodeWorks } = await import("../../../src/loops/coding/tasks/code-works.ts");

    // No code of its own yet: any repository is the item's.
    expect(await workItem(app, item.id, ["mock-tool"])).toEqual({ itemId: item.id });
    const own = await callTool(ctx, "delegate_code", { repo_spaces: ["shop-api"], task: "订单详情接上退款接口", conditions: [], item_id: item.id });
    const ownId = own.text.match(/运行 (r\w+)/)![1];
    expect((await getRun(app, ownId)).input).toMatchObject({ itemId: item.id });
    expect(own.text).not.toMatch(/只作背景/);

    // A bug of the mock tool found while testing it: another repository, so background only.
    const side = await callTool(ctx, "delegate_code", { repo_spaces: ["mock-tool"], task: "Mock 工具沿原型链找原生 getter", conditions: [], item_id: item.id });
    expect(side.isError).toBeFalsy();
    expect(side.text).toMatch(/只作背景/);
    const sideId = side.text.match(/运行 (r\w+)/)![1];
    const input = (await getRun(app, sideId)).input as { itemId?: string; contextItemId?: string };
    expect(input.itemId).toBeUndefined();
    expect(input.contextItemId).toBe(item.id);
    expect(await itemsOfRun(app, sideId)).toEqual([]);
    expect((await itemsOfRun(app, ownId)).map((i) => i.id)).toEqual([item.id]);
    const works = new Map((await readCodeWorks(app)).map((w) => [w.rootId, w]));
    expect(works.get(sideId)).toMatchObject({ item: null, background: { id: item.id, title: "订单详情改造" }, reqs: [] });
    expect(works.get(ownId)).toMatchObject({ item: { id: item.id }, background: null });
    expect((await reqWork(app, tree.keys.page, OWNER)).map((w) => w.rootId)).toEqual([ownId]);

    // The coder still reads the item, without its requirement points.
    const background = await materialsBrief(app, item.id, OWNER, { background: true });
    expect(background).toMatch(/背景：事项「订单详情改造」/);
    expect(background).not.toMatch(/详情页显示可退金额/);
    expect(await materialsBrief(app, item.id, OWNER)).toMatch(/详情页显示可退金额/);
    // The repository the item's own delegation changed counts from now on.
    expect(await workItem(app, item.id, ["shop-api", "mock-tool"])).toEqual({ itemId: item.id });
  });
});
