import { describe, expect, it } from "vitest";
import { codeWork, listCodeWorks, readCodeWorks } from "../../../src/loops/coding/tasks/code-works.ts";
import { cleanItems, cleanupCandidates } from "../../../src/loops/coding/code-cleanup.ts";
import { latestRound } from "../../../src/loops/coding/code-steer.ts";
import { addTask } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { addRunEvent, createRun, runUser, listRuns, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { recordReview } from "../../../src/loops/coding/review/review.ts";
import { run } from "../../../src/core/db.ts";
import { OWNER } from "../../../src/core/users.ts";
import { addLocalMaterials } from "../../../src/context/items/work/materials.ts";
import { saveReqs } from "../../../src/context/items/work/requirements.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { testApp } from "../../helpers.ts";

const done = async (app: Awaited<ReturnType<typeof testApp>>, ...ids: string[]) => { for (const id of ids) await run(app.db, "update runs set status = 'done', finished_at = created_at where id = ?", id); };
const wt = (space: string, branch: string) => ({ space, path: "work", branch, targetBranch: branch, base: "abc", cutFrom: "main", newBranch: true, commits: true });

describe("coding work for the run page", () => {
  it("orders a same-millisecond delegation by round, with insertion order for unnumbered continuations", async () => {
    const app = await testApp();
    try {
      const at = new Date().toISOString();
      const add = async (id: string, input: Record<string, unknown>) => {
        await run(app.db, "insert into runs(id,kind,space_id,user_id,status,title,input,created_at,finished_at) values (?,'code','personal','owner','done',?,?,?,?)",
          id, id, JSON.stringify(input), at, at);
      };
      // ID suffixes run backwards. A restored numbered chain can also arrive out of order.
      await add("round-z", { task: "修复入口" });
      await add("round-a", { continueFrom: "round-z", round: 10 });
      await add("round-b", { continueFrom: "round-z", round: 2 });
      await add("old-z", { task: "核对旧入口" });
      await add("old-b", { continueFrom: "old-z" });
      await add("old-a", { continueFrom: "old-z" });
      for (const [root, second, last, finalRound] of [["round-z", "round-b", "round-a", 10], ["old-z", "old-b", "old-a", 3]] as const) {
        await setRunOutput(app, root, { worktrees: [wt("personal", "feat/refund")] });
        await setRunOutput(app, last, { verdict: "approved" });
        expect((await codeWork(app, second))!.roundList.map(r => [r.id, r.round])).toEqual([[root, 1], [second, 2], [last, finalRound]]);
        expect(await listCodeWorks(app, { roots: [root] })).toMatchObject([{ latestId: last }]);
        expect((await readCodeWorks(app)).find(w => w.rootId === root)?.latestId).toBe(last);
        expect((await latestRound(app, root)).id).toBe(last);
        const found = await cleanupCandidates(app, { userId: null, spaces: null, runIds: [root] });
        expect(found.items).toMatchObject([{ run: last }]);
        expect((await cleanItems(app, found.items)).failed).toEqual([]);
      }
    } finally { app.db.close(); }
  });

  it("puts each delegation in one entry with who it waits on and what comes next", async () => {
    const app = await testApp();
    try {
      // Coding now.
      const coding = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款只按已发货的行计算", input: { task: "退款按行算", taskMode: true, repos: ["personal"] } });
      await setRunOutput(app, coding.id, { worktrees: [wt("personal", "feat/refund-shipped")] });
      await run(app.db, "update runs set status = 'running' where id = ?", coding.id);
      await addTask(app, coding.id, { title: "可退金额只算未发货的行", kind: "build", state: "done" }, "coder");
      await addTask(app, coding.id, { title: "优惠券按行均摊", kind: "build", state: "coding" }, "coder");
      await addTask(app, coding.id, { title: "重复提交只退一次", kind: "fix", state: "todo" }, "review-lead");
      // Done, waiting to be confirmed (two rounds).
      const ready = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "取消后恢复重新申请入口", input: { task: "恢复入口", taskMode: true } });
      await setRunOutput(app, ready.id, { worktrees: [wt("personal", "feat/refund-reapply")] });
      const round2 = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "交办第 2 轮：修改项 T2", input: { continueFrom: ready.id, round: 2, taskMode: true } });
      await setRunOutput(app, round2.id, { verdict: "approved" });
      await done(app, ready.id, round2.id);
      // Stopped by the owner on the web.
      const stopped = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "清理旧的退款接口", input: { task: "清理" } });
      await setRunOutput(app, stopped.id, { stoppedByOwner: "本人在网页上停下", worktrees: [wt("personal", "chore/drop-old-api")] });
      await run(app.db, "update runs set status = 'cancelled' where id = ?", stopped.id);
      // A question for the owner, but nothing has happened for a week.
      const asked = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "订单导出加上售后状态", input: { task: "导出", taskMode: true } });
      await addTask(app, asked.id, { title: "部分退款的导出状态", kind: "build", state: "owner", question: "写什么？", options: ["部分退款", "按最后一笔"] }, "coder");
      await done(app, asked.id);
      await run(app.db, "update runs set created_at = '2026-01-01T00:00:00Z', finished_at = '2026-01-01T00:00:00Z' where id = ?", asked.id);
      // Pushed long ago.
      const pushed = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "售后单列表加筛选", input: { task: "筛选" } });
      await setRunOutput(app, pushed.id, { verdict: "approved", appliedAt: "2026-10-01T00:00:00Z", worktrees: [wt("personal", "feat/filter")], pushed: [{ space: "personal", branch: "feat/filter", at: "2026-10-01T00:00:00Z" }] });
      await done(app, pushed.id);

      const works = await readCodeWorks(app);
      const by = (id: string) => works.find((w) => w.rootId === id)!;
      expect(works).toHaveLength(5);
      expect(by(coding.id)).toMatchObject({ stage: { key: "running", text: "编码中", group: "active" }, progress: { build: [1, 2], fix: [0, 1] }, next: { actions: ["stop"] }, repos: [{ branch: "feat/refund-shipped", cutFrom: "main" }] });
      expect(by(ready.id)).toMatchObject({ latestId: round2.id, rounds: 2, branchWork: true, stage: { text: "完成，等你确认", group: "owner" }, next: { actions: ["confirm", "discard"] } });
      expect(by(ready.id).next.text).toContain("feat/refund-reapply");
      expect(by(stopped.id)).toMatchObject({ stage: { text: "你停下的", group: "idle" }, next: { actions: ["retry", "discard"] } });
      expect(by(asked.id).stage).toMatchObject({ key: "owner-tasks", group: "idle" });
      expect(by(asked.id).stage.text).toMatch(/^等你决定 1 项 · \d+ 天没动$/);
      expect(by(pushed.id)).toMatchObject({ stage: { text: "已推送", group: "ended" }, repos: [{ pushedAt: "2026-10-01T00:00:00Z" }] });
      // Read on the main thread for a few works, the same entries: by their ids, or by when a round of theirs moved.
      expect(await listCodeWorks(app, { roots: works.map((w) => w.rootId), ended: true })).toEqual(works);
      expect(await listCodeWorks(app, { changedSince: "2026-06-01", ended: true })).toEqual(works.filter((w) => w.updatedAt >= "2026-06-01"));
      expect(works.filter((w) => w.updatedAt < "2026-06-01").map((w) => w.rootId)).toEqual([asked.id]);
      // The first round is old, the second is not.
      await run(app.db, "update runs set created_at = '2026-01-02T00:00:00Z', finished_at = '2026-01-02T00:00:00Z' where id = ?", ready.id);
      expect((await listCodeWorks(app, { changedSince: "2026-06-01" })).map((w) => w.rootId)).toContain(ready.id);
      // Ended work comes last.
      expect(works.at(-1)!.rootId).toBe(pushed.id);
      // Searching finds a work by one of its later rounds.
      expect((await readCodeWorks(app, { q: "修改项 T2" })).map((w) => w.rootId)).toEqual([ready.id]);
    } finally { app.db.close(); }
  });

  it("finds work by the repository it changes and opens it from any round with its requirement points", async () => {
    const app = await testApp();
    try {
      const { keys } = await saveReqs(app, [{ op: "add", key: "m", kind: "module", title: "售后" }, { op: "add", key: "f", parent: "$m", kind: "feature", title: "可退金额只算未发货的行" }], { by: "user", label: "本人" }, { canWrite: () => {}, canRead: () => {}, defaultSpace: "personal" });
      const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "退款改造", userId: OWNER }, "user");
      await addLocalMaterials(app, item.id, [{ kind: "req", ref: keys.m }], OWNER, "user");
      const root = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款", input: { task: "退款按行算", itemId: item.id, repos: ["mall-web"] } });
      const round = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "交办第 2 轮", input: { continueFrom: root.id, round: 2 } });
      await done(app, root.id, round.id);
      expect((await readCodeWorks(app, { spaces: ["mall-web"] })).map((w) => w.rootId)).toEqual([root.id]);
      expect(await readCodeWorks(app, { spaces: ["english"] })).toEqual([]);
      const w = (await codeWork(app, round.id))!;
      expect(w).toMatchObject({ rootId: root.id, task: "退款按行算", item: { id: item.id, title: "退款改造" }, reqs: [{ id: keys.m, title: "售后" }] });
      expect(w.roundList.map((r) => r.id)).toEqual([root.id, round.id]);
      expect(w.points).toEqual([{ id: keys.f, title: "可退金额只算未发货的行", status: null, at: null }]);
      // Someone else sees only their own work and the spaces they may read.
      expect(await codeWork(app, root.id, { userId: "u-guest", spaces: [] })).toBeNull();
    } finally { app.db.close(); }
  });

  it("says the same phase in the badge and the next step: the host's check, the stage review with its checks", async () => {
    const app = await testApp();
    try {
      const w = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款按行算", input: { task: "退款按行算", taskMode: true } });
      await run(app.db, "update runs set status = 'running' where id = ?", w.id);
      expect(await codeWork(app, w.id)).toMatchObject({ phase: "coding", stage: { text: "编码中" } });
      // The coder is done; the host runs the check command.
      await addRunEvent(app, w.id, "status", { text: "运行检查：npm test" });
      expect(await codeWork(app, w.id)).toMatchObject({ phase: "checking", stage: { text: "宿主检查中" } });
      expect((await codeWork(app, w.id))!.next.text).toContain("检查命令");
      await addRunEvent(app, w.id, "check", { command: "npm test", code: 0, output: "ok" });
      expect((await codeWork(app, w.id))!.phase).toBe("coding");
      // The stage review: three checks, one handed in.
      await setRunOutput(app, w.id, { reviewStage: "checks", reviewPlan: { checks: ["reviewer", "review-business", "review-arch"], reasons: [], metrics: {} } });
      await recordReview(app, { codeRunId: w.id, round: 1, check: "reviewer", verdict: "approved", summary: "没有问题", findings: [] });
      const reviewing = (await codeWork(app, w.id))!;
      expect(reviewing).toMatchObject({ phase: "review", stage: { text: "阶段评审中" }, review: { checks: 3, done: 1 } });
      expect(reviewing.next.text).toContain("3 个评审项，已完成 1 个");
      expect(reviewing.next.text).not.toContain("编码 Agent 在做");
      await setRunOutput(app, w.id, { reviewStage: "lead" });
      expect((await codeWork(app, w.id))!.next.text).toContain("评审负责人在汇总");
      // Ended: no phase.
      await run(app.db, "update runs set status = 'done' where id = ?", w.id);
      expect((await codeWork(app, w.id))!.phase).toBeNull();
    } finally { app.db.close(); }
  });

  it("leaves coding and review runs out of the plain run list when asked", async () => {
    const app = await testApp();
    try {
      const code = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "交办", input: {} });
      await createRun(app, { userId: await runUser(app, code.id), kind: "review", spaceId: "personal", title: "评审", input: {}, parentId: code.id });
      await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "问答", input: {} });
      expect((await listRuns(app, { exclude: "code,review" })).map((r) => r.kind)).toEqual(["ask"]);
      expect(await listRuns(app, { exclude: "code,review", id: code.id })).toEqual([]);
    } finally { app.db.close(); }
  });
});
