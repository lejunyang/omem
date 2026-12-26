import { afterEach, expect, it } from "vitest";
import { askDeliver } from "../../src/loops/coding/loop/advance.ts";
import { answerAsk, createAsk, getAsk } from "../../src/kernel/asks/asks.ts";
import { reviewMetrics, runCodeTask } from "../../src/loops/coding/code.ts";
import { followCodePlan } from "../../src/loops/coding/code-auto-follow.ts";
import { codeChainFor, codeChainRounds, trySettleCodeChain } from "../../src/loops/coding/tasks/code-chain.ts";
import { fixedReviewPlan } from "../../src/loops/coding/review/review.ts";
import { askConfirm, askDone, peerSubmitted } from "../../src/loops/coding/review/review-chain.ts";
import { requireCodeUser, reviewAddress } from "../../src/loops/coding/review-decisions.ts";
import { __testHandlers, createRun, getRun, runUser, setRunOutput } from "../../src/kernel/agent/run/runs.ts";
import { longTaskForRun } from "../../src/loops/supervise/supervisor-code.ts";
import { createThread, getThread } from "../../src/kernel/agent/session/threads.ts";
import { saveRole } from "../../src/kernel/identity/permissions.ts";
import { all, run } from "../../src/core/db.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { addMember, createUser, removeMember, setUserRole } from "../../src/core/users.ts";
import { testApp } from "../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

/** A plan confirmation card from before review tiers were removed: still answered only by the one who delegated. */
const askPlan = async (app: Awaited<ReturnType<typeof testApp>>, code: Awaited<ReturnType<typeof createRun>>) => createAsk(app, {
  ...await reviewAddress(app, code), question: "按计划开始评审吗？", options: [{ label: "按计划开始评审" }], context: { handler: "review-plan", codeRunId: code.id },
});

async function setup(by = "dev") {
  const app = await testApp();
  apps.push(app);
  await saveRole(app, { id: "coder", name: "开发", scope: "global", permissions: ["code.delegate"] });
  await createUser(app, { id: "dev", name: "开发成员", role: "coder" });
  await createSpace(app, { id: "shop", name: "项目 A" });
  await addMember(app, "shop", "dev", "editor");
  const thread = await createThread(app, { spaceId: "shop", channel: "web", userId: by });
  const ask = await createRun(app, { kind: "ask", spaceId: "shop", title: "修复", input: { conversationId: thread.id }, userId: by, lane: thread.id });
  const code = await createRun(app, { kind: "code", spaceId: "shop", title: "修正退款", input: { task: "修正", repos: ["shop"] }, parentId: ask.id, userId: "dev" });
  const plan = fixedReviewPlan(app, await reviewMetrics([], [], code.title), ["reviewer", "review-business"], { maxRounds: 3, reasons: [] });
  await setRunOutput(app, code.id, { reviewPlan: plan });
  const chain = await codeChainFor(app, await getRun(app, code.id));
  const reviews = () => all<{ id: string; user_id: string }>(app.db, "select id,user_id from runs where kind='review' and parent_id=?", code.id);
  return { app, code, ask, chain, plan, thread, reviews };
}

it("提前交付卡只问发起交办的人，旧卡和成员撤权后都不能代答", async () => {
  const { app, code } = await setup();
  const offer = await askDeliver(app, code.id, code, []);
  expect(offer.userId).toBe("dev");
  expect(offer.answerers).toEqual(["dev"]);
  await expect(answerAsk(app, offer.id, { by: "owner", choice: 0 })).rejects.toMatchObject({ status: 403 });
  const legacy = await createAsk(app, { userId: "owner", runId: code.id, question: "上次的交付问题",
    options: [{ label: "暂不处理" }], context: { handler: "work-deliver", rootId: code.id } });
  await expect(answerAsk(app, legacy.id, { by: "owner", choice: 0 })).rejects.toMatchObject({ status: 403 });
  await removeMember(app, "shop", "dev");
  await expect(answerAsk(app, offer.id, { by: "dev", choice: 0 })).rejects.toMatchObject({ status: 403 });
  expect((await getAsk(app, offer.id)).status).toBe("pending");
  await addMember(app, "shop", "dev", "editor");
  await answerAsk(app, offer.id, { by: "dev", choice: 0 });
  expect(await getAsk(app, offer.id)).toMatchObject({ status: "answered", answeredBy: "dev" });
});

it("评审计划、修改意见和应用卡都问发起交办的成员，其他人不能抢答", async () => {
  const { app, code, chain, plan, reviews } = await setup();
  const card = await askPlan(app, code);
  const done = (await askDone(app, code, chain, { title: "有修改意见", digest: "请核对", approved: false, branchReview: true }))!;
  const confirm = await askConfirm(app, code, chain, "完成", "已核对");
  for (const ask of [card, done, confirm]) {
    expect(ask.userId).toBe("dev");
    expect(ask.answerers).toEqual(["dev"]);
    await expect(answerAsk(app, ask.id, { by: "owner", choice: 0 })).rejects.toMatchObject({ status: 403 });
    expect((await getAsk(app, ask.id)).status).toBe("pending");
  }
  expect(await reviews()).toHaveLength(0);
  await answerAsk(app, card.id, { by: "dev", choice: 0 });
  expect(await reviews()).toMatchObject([{ user_id: "dev" }]);
  expect((await getRun(app, (await reviews())[0].id)).input.codeRunId).toBe(code.id);
});

it("决定前撤掉仓库范围或编码授权都会阻止原卡生效，不能借用管理员的权限", async () => {
  const { app, code, chain, plan, reviews } = await setup();
  const card = await askPlan(app, code);
  await removeMember(app, "shop", "dev");
  await expect(answerAsk(app, card.id, { by: "dev", choice: 0 })).rejects.toMatchObject({ status: 403 });
  // 空间的“编辑”自带交办编码：撤掉授权要全局角色和空间角色都不带。
  await addMember(app, "shop", "dev", "contributor");
  await setUserRole(app, "dev", "member");
  await expect(answerAsk(app, card.id, { by: "dev", choice: 0 })).rejects.toMatchObject({ status: 403 });
  expect((await getAsk(app, card.id)).status).toBe("pending");
  expect(await reviews()).toHaveLength(0);
});

it("只改样式的授权限于原仓库、原发起人和受约束的轮次，答卡前再查一次", async () => {
  const { app, code, plan } = await setup();
  await addMember(app, "shop", "dev", "contributor");
  await setUserRole(app, "dev", "member");
  await createSpace(app, { id: "web", name: "页面", kind: "repo", rootPath: app.runsDir, parentId: "shop" });
  const at = new Date().toISOString();
  await run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at)
    values('dev','uidesign.fix','space','web','allow',?,'owner',?)`, at, at);
  const start = await createRun(app, {
    kind: "code", spaceId: "shop", title: "调整页面", userId: "dev",
    input: { repos: ["web"], uidesignFix: { by: "dev", repo: "web", paths: ["styles/**"] } },
  });
  const next = (repos: string[], userId = "dev") => createRun(app, {
    kind: "code", spaceId: "shop", title: "继续调整", userId, input: { continueFrom: start.id, repos },
  });
  expect(await requireCodeUser(app, start)).toBe("dev");
  await setRunOutput(app, start.id, { worktrees: [{ space: "web", path: app.runsDir, branch: "style", commits: true }] });
  const delivery = await askDeliver(app, start.id, start, []);
  expect(delivery.options.map(o => o.label)).toEqual(["剩下的以后再做"]);
  await expect(answerAsk(app, delivery.id, { by: "dev", text: "先推送验证" })).rejects.toMatchObject({ status: 403 });
  expect((await getAsk(app, delivery.id)).status).toBe("pending");
  expect(await requireCodeUser(app, await next(["web"]))).toBe("dev");
  await expect(() => requireCodeUser(app, code)).rejects.toThrow(/权限/);
  await expect(async () => reviewAddress(app, await next(["web", "shop"]))).rejects.toThrow(/授权/);
  await expect(async () => reviewAddress(app, await next(["web"], "owner"))).rejects.toThrow(/授权/);
  const card = await askPlan(app, start);
  expect(card.answerers).toEqual(["dev"]);
  await run(app.db, "delete from member_capability_overrides where user_id='dev' and capability='uidesign.fix'");
  await expect(answerAsk(app, card.id, { by: "dev", choice: 0 })).rejects.toMatchObject({ status: 403 });
  expect((await getAsk(app, card.id)).status).toBe("pending");
  await expect(async () => requireCodeUser(app, await next(["web"]))).rejects.toThrow(/权限/);
  expect(await all(app.db, "select id from runs where kind='review' and parent_id=?", start.id)).toHaveLength(0);
});

it("旧重试卡要核对原交办用户，重新评审和设备交齐后的汇总都保留该用户", async () => {
  const { app, code, plan, reviews } = await setup();
  const card = (userId: string) => createAsk(app, {
    userId, runId: code.id, question: "重试吗", options: [{ label: "重试" }], context: { handler: "review-retry", codeRunId: code.id },
  });
  await expect(answerAsk(app, (await card("owner")).id, { by: "owner", choice: 0 })).rejects.toMatchObject({ status: 403 });
  await answerAsk(app, (await card("dev")).id, { by: "dev", choice: 0 });
  await setRunOutput(app, code.id, { reviewPlan: { ...plan, checks: [] } });
  await peerSubmitted(app, code.id);
  expect(await reviews()).toMatchObject([{ user_id: "dev" }, { user_id: "dev" }]);
});

it("编码和评审真正开始时还要检查每个仓库，排队后撤权也生效", async () => {
  const { app, code, chain, plan, reviews } = await setup();
  const card = await askPlan(app, code);
  await answerAsk(app, card.id, { by: "dev", choice: 0 });
  await removeMember(app, "shop", "dev");
  const context = async (id: string) => ({ app, run: await getRun(app, id), signal: new AbortController().signal, event: () => {} } as never);
  await expect(runCodeTask(await context(code.id))).rejects.toMatchObject({ status: 403 });
  await expect(__testHandlers.get("review")!(await context((await reviews())[0].id))).rejects.toMatchObject({ status: 403 });
});

it("跨用户交办不把编码结果写回父运行的私人会话", async () => {
  const { app, code, ask, thread, chain } = await setup("owner");
  expect(chain).toMatchObject({ askRunId: code.id, separate: true, larkKey: null });
  expect((await getThread(app, chain!.conversationId)).userId).toBe("dev");
  expect((await codeChainFor(app, code))?.conversationId).toBe(chain!.conversationId);
  expect((await codeChainRounds(app, code.id)).map(r => r.id)).toEqual([code.id]);
  expect(await codeChainRounds(app, ask.id)).toHaveLength(0);
  expect((await getRun(app, ask.id)).output.codeChain).toBeUndefined();
  expect(await askConfirm(app, code, chain, "完成", "已核对")).toMatchObject({ userId: "dev", conversationId: chain!.conversationId });
  await run(app.db, "update runs set status='done' where id=?", code.id);
  await setRunOutput(app, code.id, { verdict: "approved", coderSummary: "已修正" });
  expect(await trySettleCodeChain(app, code.id)).toBe(true);
  const messages = await all<{ conversation_id: string }>(app.db, "select conversation_id from messages where run_id=?", code.id);
  expect(messages.map(m => m.conversation_id)).toEqual([chain!.conversationId]);
  expect(chain!.conversationId).not.toBe(thread.id);
});

it("编码结果只合并到同一成员的助手轮次", async () => {
  const { app, code, ask, thread } = await setup();
  const other = await createRun(app, { kind: "ask", title: "其他人的排队任务", spaceId: "shop", userId: "owner", lane: thread.id,
    input: { conversationId: thread.id, messageIds: [], handoff: { kind: "code-tasks", workId: code.id, runId: code.id } } });
  await run(app.db, "update runs set status='done' where id in (?,?)", code.id, ask.id);
  await setRunOutput(app, code.id, { verdict: "approved", coderSummary: "退款已修正" });
  expect(await trySettleCodeChain(app, code.id)).toBe(true);
  expect((await getRun(app, other.id)).input.messageIds).toEqual([]);
  const turns = await all<{ id: string }>(app.db, "select id from runs where kind='ask' and parent_id=?", ask.id);
  expect(turns).toHaveLength(1);
  expect(await runUser(app, turns[0].id)).toBe("dev");
});

it("跨用户的自动跟进不借原用户的会话或长任务", async () => {
  const { app, code, ask, chain } = await setup("owner");
  app.config.agents.profiles.push({ id: "stub", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
  app.config.longTasks.auto.code = true;
  app.config.longTasks.supervisor = { profile: "stub" };
  const task = (await followCodePlan(app, code.id, 0, 100))!;
  expect(task.userId).toBe("dev");
  expect((await getThread(app, task.threadId)).parentId).toBe(chain!.conversationId);
  expect((await longTaskForRun(app, code.id))?.id).toBe(task.id);
  const another = await createRun(app, { kind: "review", title: "另一项工作", userId: "owner", parentId: code.id, input: { codeRunId: code.id } });
  expect(await longTaskForRun(app, another.id)).toBeNull();
  expect(await longTaskForRun(app, ask.id)).toBeNull();
});
