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
import { run } from "../../../src/core/db.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { createCard, getCard, learningProgress, reviewCard, studyStats, updateCard } from "../../../src/loops/learn/cards.ts";
import { getGoal, listGoals, upsertGoal } from "../../../src/loops/learn/goals.ts";
import { testApp } from "../../helpers.ts";

describe("learning goals", () => {
  it("restricts learning tools to the owner and to goals inside the run scope", async () => {
    const app = testApp();
    try {
      const userId = createUser(app, { id: "learner", name: "学员" }).id;
      const member = peerToolContext(app, { userId, session: "学习" }, null);
      const owner = peerToolContext(app, { userId: "owner", session: "学习" }, null);
      const goal = upsertGoal(app, undefined, { userId: "owner", title: "基础练习", spaceId: "personal" });
      const actions = {
        create_card: { goal: goal.id, front: "问题", back: "答案", source_refs: [] },
        set_learning_goal: { id: goal.id, status: "paused" },
        learning_progress: { goal: goal.id },
      };
      for (const [tool, args] of Object.entries(actions)) {
        expect(contextToolNames(member)).not.toContain(tool);
        expect((await callTool(member, tool, args)).isError).toBe(true);
        expect((await callTool({ ...owner, spaces: ["personal-learner"] }, tool, args)).isError).toBe(true);
      }
      expect(getGoal(app, goal.id).status).toBe("active");
      expect(app.db.prepare("select count(*) n from cards").get()?.n).toBe(0);
    } finally { app.db.close(); }
  });

  it("同一空间的卡片和目标按人隔离，知道编号也不能代改或代打分", () => {
    const app = testApp();
    try {
      const userId = createUser(app, { id: "learner", name: "学员" }).id;
      const spaceId = "personal-learner";
      const g = upsertGoal(app, undefined, { userId, title: "练习", spaceId });
      const card = createCard(app, { userId, spaceId, front: "问题", back: "答案", goalId: g.id }).card;
      expect(studyStats(app, { userId: "owner", spaceId }).total).toBe(0);
      expect(listGoals(app, "owner")).toEqual([]);
      expect(listGoals(app, userId)).toEqual([g]);
      expect(() => upsertGoal(app, g.id, { userId: "owner", status: "paused" })).toThrow("学习目标不存在");
      expect(() => reviewCard(app, card.id, 3, "owner")).toThrow("卡片不存在");
      expect(() => updateCard(app, card.id, { back: "改写" }, "owner")).toThrow("卡片不存在");
      expect(getGoal(app, g.id).status).toBe("active");
      expect(getCard(app, card.id)).toMatchObject({ reps: 0, back: "答案" });
      reviewCard(app, card.id, 3, userId);
      expect(studyStats(app, { userId }).reviewedToday).toBe(1);
    } finally { app.db.close(); }
  });

  it("排队后目标换人、换空间或成员失去权限，不能按旧授权出卡", async () => {
    const app = testApp();
    const role = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("不应调用模型"));
    try {
      const spaceId = "team";
      const userId = createUser(app, { id: "learner", name: "学员" }).id;
      createSpace(app, { id: spaceId, name: "练习" });
      addMember(app, spaceId, userId, "editor");
      const goal = upsertGoal(app, undefined, { userId, spaceId, title: "练习", remindAt: "00:00" });
      const queue = (userId: string) => createRun(app, { kind: "learn-feed", userId, spaceId, title: "出卡", input: { goalId: goal.id } });
      const feed = (job: ReturnType<typeof queue>) => __testHandlers.get("learn-feed")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
      await expect(feed(queue("owner"))).rejects.toThrow("不属于这次运行");
      const job = queue(userId);
      upsertGoal(app, goal.id, { userId, spaceId: "personal-learner" });
      await expect(feed(job)).rejects.toThrow("不属于这次运行");
      upsertGoal(app, goal.id, { userId, spaceId });
      removeMember(app, spaceId, userId);
      await expect(feed(job)).rejects.toThrow("不能在该空间出卡");
      expect(getGoal(app, goal.id).lastFedAt).toBeNull();
      updateUser(app, userId, { disabled: true });
      const before = listRuns(app, { kind: "learn-feed" }).length;
      learningTick(app);
      expect(listRuns(app, { kind: "learn-feed" })).toHaveLength(before);
      expect(getGoal(app, goal.id).lastRemindedAt).toBeNull();
      expect(role).not.toHaveBeenCalled();
    } finally { role.mockRestore(); app.db.close(); }
  });

  it("成员出卡前复核材料权限，自动出卡在取前二十条之前就排除受限材料", async () => {
    const app = testApp();
    const role = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "已出卡", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>);
    try {
      const spaceId = "team";
      const userId = createUser(app, { id: "learner", name: "学员" }).id;
      createSpace(app, { id: spaceId, name: "练习" });
      addMember(app, spaceId, userId, "editor");
      const goal = upsertGoal(app, undefined, { userId, spaceId, title: "练习" });
      const note = (title: string) => upsertSource(app, { spaceId, kind: "note", uri: "note:" + title, title, text: title }).id;
      const visible = note("可见例题");
      run(app.db, "update sources set updated_at=? where id=?", new Date(Date.now() - 60000).toISOString(), visible);
      const ids = Array.from({ length: 20 }, (_, i) => note("仅限老师" + i));
      const tutor = createRun(app, { kind: "tutor", userId, spaceId, title: "手动出卡", input: { sourceIds: [ids[0]] } });
      const job = createRun(app, { kind: "learn-feed", userId, spaceId, title: "自动出卡", input: { goalId: goal.id } });
      for (const id of ids) setVisibility(app, id, "restricted");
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

  it("feeds once a day, reminds at the goal's time, and tracks progress", () => {
    const app = testApp();
    app.config.timezone = "UTC";
    const g = upsertGoal(app, undefined, { userId: "owner", title: "英语会议表达", spaceId: "personal", remindAt: "00:00", dailyNew: 5 });
    const c1 = createCard(app, { userId: "owner", spaceId: "personal", front: "follow up on", back: "跟进", goalId: g.id }).card;
    createCard(app, { userId: "owner", spaceId: "personal", front: "circle back", back: "回头再讨论", goalId: g.id });
    run(app.db, "update cards set due_at = ?", new Date(Date.now() - 1000).toISOString());

    learningTick(app);
    expect(listRuns(app, { kind: "learn-feed" })).toHaveLength(1);
    expect(listNotifications(app, "owner").some((n) => n.title.includes("英语会议表达") && n.body.includes("2 张卡到期"))).toBe(true);
    // Not again the same day.
    learningTick(app);
    expect(listNotifications(app, "owner").filter((n) => n.title.includes("英语会议表达"))).toHaveLength(1);
    expect(getGoal(app, g.id).lastRemindedAt).toBeTruthy();

    reviewCard(app, c1.id, 1, "owner");
    reviewCard(app, c1.id, 3, "owner");
    const p = learningProgress(app, { userId: "owner", goalId: g.id });
    expect(p.reviews).toBe(2);
    expect(p.recall).toBe(0.5);
    expect(p.streak).toBe(1);
    expect(studyStats(app, { userId: "owner", goalId: g.id }).reviewedToday).toBe(2);
    expect(listGoals(app, "owner")).toHaveLength(1);
  });

  it("reviews in chat with /review, plain replies and ratings", async () => {
    const app = testApp();
    createCard(app, { userId: "owner", spaceId: "personal", front: "touch base", back: "简单沟通一下" });
    run(app.db, "update cards set due_at = ?", new Date(Date.now() - 1000).toISOString());
    const start = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_me", text: "/review" });
    expect(start.reply).toMatch(/touch base/);
    const back = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_me", text: "不记得了" });
    expect(back.runId).toBeNull();
    expect(back.reply).toMatch(/简单沟通一下/);
    expect((await receive(app, { userId: "owner", channel: "lark", chatId: "oc_me", text: "好" })).reply).toMatch(/回复 1～4/);
    const done = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_me", text: "3" });
    expect(done.reply).toMatch(/复习完了，本次 1 张/);
    expect(studyStats(app, { userId: "owner" }).reviewedToday).toBe(1);
  });
});
