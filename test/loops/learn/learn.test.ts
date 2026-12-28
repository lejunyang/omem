import { seqMap } from "../../../src/core/seq.ts";
import { describe, expect, it, vi } from "vitest";
import { callTool, contextToolNames } from "../../../src/agents/tools.ts";
import { peerToolContext } from "../../../src/kernel/agent/host/peer-agent.ts";
import { addMember, createUser, removeMember, updateUser } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { learningTick } from "../../../src/loops/learn/jobs/cards.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { __testHandlers, createRun, listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { run, one } from "../../../src/core/db.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { createCard, getCard, learningProgress, reviewCard, studyStats, updateCard } from "../../../src/loops/learn/cards.ts";
import { getGoal, listGoals, upsertGoal } from "../../../src/loops/learn/goals.ts";
import { testApp } from "../../helpers.ts";

describe("learning goals", () => {
  it("成员默认能用自己的学习工具，目标、材料和写入空间仍逐项核对", async () => {
    const app = await testApp();
    try {
      const userId = (await createUser(app, { id: "learner", name: "学员" })).id;
      const member = await peerToolContext(app, { userId, session: "学习" }, null);
      const owner = await peerToolContext(app, { userId: "owner", session: "学习" }, null);
      const goal = await upsertGoal(app, undefined, { userId: "owner", title: "基础练习", spaceId: "personal" });
      const actions = {
        create_card: { goal: goal.id, front: "问题", back: "答案", source_refs: [] },
        set_learning_goal: { id: goal.id, status: "paused" },
        learning_progress: { goal: goal.id },
      };
      for (const [tool, args] of Object.entries(actions)) {
        expect(await contextToolNames(member)).toContain(tool);
        expect((await callTool(member, tool, args)).isError).toBe(true);
        expect((await callTool({ ...owner, spaces: ["personal-learner"] }, tool, args)).isError).toBe(true);
      }
      expect((await getGoal(app, goal.id)).status).toBe("active");
      expect((await one(app.db, "select count(*) n from cards"))?.n).toBe(0);
      const space = "personal-learner";
      expect(await callTool(member, "set_learning_goal", { title: "项目 A", space })).toMatchObject({ isError: false });
      const [own] = await listGoals(app, userId);
      const card = { ...actions.create_card, goal: own.id };
      expect(await callTool(member, "create_card", { ...card, source_refs: ["src:missing"] })).toMatchObject({ isError: true });
      expect(await callTool({ ...member, writable: [] }, "create_card", card)).toMatchObject({ isError: true });
      expect(await callTool(member, "create_card", card)).toMatchObject({ isError: false });
      expect((await callTool(member, "learning_progress", {})).text).toContain("1 张卡");
      expect(await callTool(owner, "learning_progress", { goal: own.id })).toMatchObject({ isError: true });
      for (const role of ["viewer", "observer"]) {
        const account = await createUser(app, { id: "learn-" + role, name: "读者", role });
        const denied = { ...member, userId: account.id };
        for (const name of Object.keys(actions)) expect(await contextToolNames(denied)).not.toContain(name);
        expect(await callTool(denied, "create_card", card)).toMatchObject({ isError: true });
      }
    } finally { app.db.close(); }
  });

  it("同一空间的卡片和目标按人隔离，知道编号也不能代改或代打分", async () => {
    const app = await testApp();
    try {
      const userId = (await createUser(app, { id: "learner", name: "学员" })).id;
      const spaceId = "personal-learner";
      const g = await upsertGoal(app, undefined, { userId, title: "练习", spaceId });
      const card = (await createCard(app, { userId, spaceId, front: "问题", back: "答案", goalId: g.id })).card;
      expect((await studyStats(app, { userId: "owner", spaceId })).total).toBe(0);
      expect(await listGoals(app, "owner")).toEqual([]);
      expect(await listGoals(app, userId)).toEqual([g]);
      await expect(() => upsertGoal(app, g.id, { userId: "owner", status: "paused" })).rejects.toThrow("学习目标不存在");
      await expect(() => reviewCard(app, card.id, 3, "owner")).rejects.toThrow("卡片不存在");
      await expect(() => updateCard(app, card.id, { back: "改写" }, "owner")).rejects.toThrow("卡片不存在");
      expect((await getGoal(app, g.id)).status).toBe("active");
      expect(await getCard(app, card.id)).toMatchObject({ reps: 0, back: "答案" });
      await reviewCard(app, card.id, 3, userId);
      expect((await studyStats(app, { userId })).reviewedToday).toBe(1);
    } finally { app.db.close(); }
  });

  it("目标换空间后，进度、聊天复习和自动补卡都不带出原空间的卡片", async () => {
    const app = await testApp();
    const role = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("没有新材料，不应调用模型"));
    try {
      const userId = "owner";
      const spaceId = "practice";
      await createSpace(app, { id: spaceId, name: "练习" });
      const goal = await upsertGoal(app, undefined, { userId, title: "练习", spaceId: "personal" });
      const old = (await createCard(app, { userId, spaceId: "personal", front: "原空间例句", back: "释义", goalId: goal.id })).card;
      await run(app.db, "update cards set state = ? where id = ?", JSON.stringify({ lapses: 3 }), old.id);
      await upsertGoal(app, goal.id, { userId, lastFedAt: new Date().toISOString(), lastRemindedAt: new Date().toISOString() });
      const moved = await upsertGoal(app, goal.id, { userId, spaceId });
      expect(moved).toMatchObject({ lastFedAt: null, lastRemindedAt: null });
      const owner = await peerToolContext(app, { userId, session: "学习" }, null);
      const result = await callTool({ ...owner, spaces: [spaceId] }, "learning_progress", { goal: goal.id });
      expect(result.text).toContain("0 张卡");
      expect(result.text).not.toContain(old.front);
      const review = await receive(app, { userId, channel: "lark", chatId: "oc_me", text: `/review ${goal.id}` });
      expect(review.reply).toContain("没有到期的卡片");
      const job = await createRun(app, { kind: "learn-feed", userId, spaceId, title: "补卡", input: { goalId: goal.id } });
      await __testHandlers.get("learn-feed")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
      expect(role).not.toHaveBeenCalled();
      await createCard(app, { userId, spaceId, front: "新例句", back: "释义", goalId: goal.id });
      expect(await studyStats(app, { userId, goalId: goal.id })).toMatchObject({ total: 1, due: 1 });
      expect(await studyStats(app, { userId })).toMatchObject({ total: 2, due: 2 });
    } finally { role.mockRestore(); app.db.close(); }
  });

  it("排队后目标换人、换空间或成员失去权限，不能按旧授权出卡", async () => {
    const app = await testApp();
    const role = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("不应调用模型"));
    try {
      const spaceId = "team";
      const userId = (await createUser(app, { id: "learner", name: "学员" })).id;
      await createSpace(app, { id: spaceId, name: "练习" });
      await addMember(app, spaceId, userId, "editor");
      const goal = await upsertGoal(app, undefined, { userId, spaceId, title: "练习", remindAt: "00:00" });
      const queue = (userId: string) => createRun(app, { kind: "learn-feed", userId, spaceId, title: "出卡", input: { goalId: goal.id } });
      const feed = (job: Awaited<ReturnType<typeof queue>>) => __testHandlers.get("learn-feed")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
      await expect(feed(await queue("owner"))).rejects.toThrow("不属于这次运行");
      const job = await queue(userId);
      await upsertGoal(app, goal.id, { userId, spaceId: "personal-learner" });
      await expect(feed(job)).rejects.toThrow("不属于这次运行");
      await upsertGoal(app, goal.id, { userId, spaceId });
      await removeMember(app, spaceId, userId);
      await expect(feed(job)).rejects.toThrow("不能在该空间出卡");
      expect((await getGoal(app, goal.id)).lastFedAt).toBeNull();
      await updateUser(app, userId, { disabled: true });
      const before = (await listRuns(app, { kind: "learn-feed" })).length;
      await learningTick(app);
      expect(await listRuns(app, { kind: "learn-feed" })).toHaveLength(before);
      expect((await getGoal(app, goal.id)).lastRemindedAt).toBeNull();
      expect(role).not.toHaveBeenCalled();
    } finally { role.mockRestore(); app.db.close(); }
  });

  it("成员出卡前复核材料权限，自动出卡在取前二十条之前就排除受限材料", async () => {
    const app = await testApp();
    const role = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "已出卡", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>);
    try {
      const spaceId = "team";
      const userId = (await createUser(app, { id: "learner", name: "学员" })).id;
      await createSpace(app, { id: spaceId, name: "练习" });
      await addMember(app, spaceId, userId, "editor");
      const goal = await upsertGoal(app, undefined, { userId, spaceId, title: "练习" });
      const note = async (title: string) => (await upsertSource(app, { spaceId, kind: "note", uri: "note:" + title, title, text: title })).id;
      const visible = await note("可见例题");
      await run(app.db, "update sources set updated_at=? where id=?", new Date(Date.now() - 60000).toISOString(), visible);
      const ids = await seqMap(Array.from({ length: 20 }), (_, i) => note("仅限老师" + i));
      const tutor = await createRun(app, { kind: "tutor", userId, spaceId, title: "手动出卡", input: { sourceIds: [ids[0]] } });
      const job = await createRun(app, { kind: "learn-feed", userId, spaceId, title: "自动出卡", input: { goalId: goal.id } });
      for (const id of ids) await setVisibility(app, id, "restricted");
      const handle = (job: typeof tutor) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
      await expect(handle(tutor)).rejects.toThrow("不可读");
      expect(role).not.toHaveBeenCalled();
      await handle(job);
      expect(role).toHaveBeenCalledTimes(1);
      const request = role.mock.calls[0][1];
      expect(request.task).toContain("可见例题");
      expect(request.task).not.toContain("仅限老师");
      expect(request.readScope).toEqual([spaceId]);
    } finally { role.mockRestore(); app.db.close(); }
  });

  it("拒绝无效的提醒时间和新卡数，设为零只提醒复习", async () => {
    const app = await testApp();
    try {
      const userId = "owner", spaceId = "personal";
      const goal = await upsertGoal(app, undefined, { userId, spaceId, title: "练习", remindAt: "0:00", dailyNew: 0 });
      for (const remindAt of ["", "24:00", "13:60", "8:99"])
        await expect(upsertGoal(app, goal.id, { userId, remindAt })).rejects.toThrow("提醒时间");
      for (const dailyNew of [-1, 1.5, 101])
        await expect(upsertGoal(app, goal.id, { userId, dailyNew })).rejects.toThrow("新卡");
      await createCard(app, { userId, spaceId, front: "例句", back: "释义", goalId: goal.id });
      await learningTick(app);
      expect(await listRuns(app, { kind: "learn-feed" })).toHaveLength(0);
      expect((await listNotifications(app, userId)).some(n => n.body.includes("1 张卡到期"))).toBe(true);
    } finally { app.db.close(); }
  });

  it("出卡执行中不再排队，失败不跳过材料，卡片备好后再提醒", async () => {
    const app = await testApp();
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-21T12:00:00Z") });
    const role = vi.spyOn(runner, "runRole").mockRejectedValueOnce(new Error("出卡失败"))
      .mockResolvedValue({ text: "已出卡", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>);
    try {
      const userId = "owner", spaceId = "personal";
      const goal = await upsertGoal(app, undefined, { userId, spaceId, title: "练习", remindAt: "00:00" });
      const note = await upsertSource(app, { spaceId, kind: "note", uri: "note:practice", title: "例题", text: "练习" });
      await run(app.db, "update sources set updated_at=? where id=?", "2026-08-15T00:00:00.000Z", note.id);
      const job = await createRun(app, { kind: "learn-feed", userId, spaceId, title: "出卡", taken: true, input: { goalId: goal.id } });
      const feed = (run: typeof job) => __testHandlers.get("learn-feed")!({ app, run, signal: new AbortController().signal, event() {}, output() {} });
      await learningTick(app);
      expect(await listRuns(app, { kind: "learn-feed" })).toHaveLength(1);
      expect((await getGoal(app, goal.id)).lastRemindedAt).toBeNull();
      await expect(feed(job)).rejects.toThrow("出卡失败");
      expect((await getGoal(app, goal.id)).lastFedAt).toBeNull();
      await run(app.db, "update runs set status='failed' where id=?", job.id);
      await learningTick(app);
      expect(await listRuns(app, { kind: "learn-feed" })).toHaveLength(1);
      vi.setSystemTime(new Date("2026-08-22T12:00:00Z"));
      await learningTick(app);
      const retry = await listRuns(app, { kind: "learn-feed", status: "queued" });
      expect(retry).toHaveLength(1);
      await feed(retry[0]);
      expect(role).toHaveBeenCalledTimes(2);
      expect(role.mock.calls[1][1].task).toContain("例题");
      expect((await getGoal(app, goal.id)).lastFedAt).toBeTruthy();
      await feed(retry[0]);
      expect(role).toHaveBeenCalledTimes(2);
      await createCard(app, { userId, spaceId, front: "例句", back: "释义", goalId: goal.id });
      await learningTick(app);
      await learningTick(app);
      expect((await listNotifications(app, userId)).filter(n => n.body.includes("1 张卡到期"))).toHaveLength(1);
      // Returning to this space later must not resurrect a failure that was already retried.
      await run(app.db, "update runs set status='done' where id=?", retry[0].id);
      vi.setSystemTime(new Date("2026-09-24T12:00:00Z"));
      await createSpace(app, { id: "practice", name: "练习" });
      await upsertGoal(app, goal.id, { userId, spaceId: "practice" });
      await upsertGoal(app, goal.id, { userId, spaceId });
      await learningTick(app);
      const [back] = await listRuns(app, { kind: "learn-feed", status: "queued" });
      await feed(back);
      expect(role).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); role.mockRestore(); app.db.close(); }
  });

  it("23:59 的提醒在跨过午夜的那次检查补上，每晚只发一次", async () => {
    const app = await testApp();
    app.config.timezone = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-08T04:57:00Z") }); // 3 月 7 日 23:57
    try {
      const userId = "owner", spaceId = "personal";
      const goal = await upsertGoal(app, undefined, { userId, spaceId, title: "睡前练习", remindAt: "23:59", dailyNew: 0 });
      await createCard(app, { userId, spaceId, front: "例句", back: "释义", goalId: goal.id });
      const reminders = async () => (await listNotifications(app, userId)).filter(n => n.title.includes(goal.title));
      await learningTick(app);
      expect(await reminders()).toHaveLength(0);
      vi.setSystemTime(new Date("2026-03-08T05:12:00Z"));
      await learningTick(app);
      await learningTick(app);
      expect(await reminders()).toHaveLength(1);
      vi.setSystemTime(new Date("2026-03-09T04:12:00Z")); // 夏令时，次日 00:12
      await learningTick(app);
      expect(await reminders()).toHaveLength(2);
    } finally { vi.useRealTimers(); app.db.close(); }
  });

  it("冬令时多出的一小时不重复计算复习天数", async () => {
    const app = await testApp();
    app.config.timezone = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-02T04:30:00Z") }); // 11 月 1 日 23:30
    try {
      const userId = "owner";
      const { card } = await createCard(app, { userId, spaceId: "personal", front: "例句", back: "释义" });
      await reviewCard(app, card.id, 3, userId);
      expect((await learningProgress(app, { userId })).streak).toBe(1);
    } finally { vi.useRealTimers(); app.db.close(); }
  });

  it("feeds once a day, reminds at the goal's time, and tracks progress", async () => {
    const app = await testApp();
    app.config.timezone = "UTC";
    const g = await upsertGoal(app, undefined, { userId: "owner", title: "英语会议表达", spaceId: "personal", remindAt: "00:00", dailyNew: 5 });
    const c1 = (await createCard(app, { userId: "owner", spaceId: "personal", front: "follow up on", back: "跟进", goalId: g.id })).card;
    await createCard(app, { userId: "owner", spaceId: "personal", front: "circle back", back: "回头再讨论", goalId: g.id });
    await run(app.db, "update cards set due_at = ?", new Date(Date.now() - 1000).toISOString());

    await learningTick(app);
    expect(await listRuns(app, { kind: "learn-feed" })).toHaveLength(1);
    expect((await listNotifications(app, "owner")).some((n) => n.title.includes("英语会议表达") && n.body.includes("2 张卡到期"))).toBe(true);
    // Not again the same day.
    await learningTick(app);
    expect((await listNotifications(app, "owner")).filter((n) => n.title.includes("英语会议表达"))).toHaveLength(1);
    expect((await getGoal(app, g.id)).lastRemindedAt).toBeTruthy();

    await reviewCard(app, c1.id, 1, "owner");
    await reviewCard(app, c1.id, 3, "owner");
    const p = await learningProgress(app, { userId: "owner", goalId: g.id });
    expect(p.reviews).toBe(2);
    expect(p.recall).toBe(0.5);
    expect(p.streak).toBe(1);
    expect((await studyStats(app, { userId: "owner", goalId: g.id })).reviewedToday).toBe(2);
    expect(await listGoals(app, "owner")).toHaveLength(1);
  });

  it("reviews in chat with /review, plain replies and ratings", async () => {
    const app = await testApp();
    await createCard(app, { userId: "owner", spaceId: "personal", front: "touch base", back: "简单沟通一下" });
    await run(app.db, "update cards set due_at = ?", new Date(Date.now() - 1000).toISOString());
    const start = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_me", text: "/review" });
    expect(start.reply).toMatch(/touch base/);
    const back = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_me", text: "不记得了" });
    expect(back.runId).toBeNull();
    expect(back.reply).toMatch(/简单沟通一下/);
    expect((await receive(app, { userId: "owner", channel: "lark", chatId: "oc_me", text: "好" })).reply).toMatch(/回复 1～4/);
    const done = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_me", text: "3" });
    expect(done.reply).toMatch(/复习完了，本次 1 张/);
    expect((await studyStats(app, { userId: "owner" })).reviewedToday).toBe(1);
  });
});
