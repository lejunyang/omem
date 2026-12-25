import { expect, it, onTestFinished } from "vitest";
import { callTool } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { recordDecision } from "../../../../src/kernel/asks/decision-log.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { notify } from "../../../../src/kernel/asks/notify.ts";
import { ownerKnowsBackgroundNotification } from "../../../../src/kernel/asks/owner-notification-knowledge.ts";
import { submitProposal } from "../../../../src/kernel/proposals/service.ts";
import { testApp, testHome } from "../../../helpers.ts";

const task = "notify-known", url = "/api/ai/decision/plans";
const instructions = "本人明确说过已核对项目 A 的验收结果吗？";
const change = { task, scope: "global", edit: [{ id: task, instructions }], reason: "还要核对验收结果" };

async function setup() {
  const app = await testApp(await testHome({ ai: {
    providers: [{ id: "demo", kind: "openai" }], decision: { provider: "demo", model: "demo" },
  } }));
  const server = await startServer(app, { port: 0, quiet: true });
  onTestFinished(async () => {
    setDecisionFetchForTests(null);
    await server.close();
    app.db.close();
  });
  const userId = "owner", spaceId = "personal";
  const runId = (await createRun(app, { userId, spaceId, kind: "heartbeat", title: "巡检" })).id;
  const ctx = { app, userId, spaceId, spaces: null, tools: null, role: "assistant", actor: "agent" as const, runId: null };
  return { app, server, ctx, runId };
}

it("本人改知情判断的问法，按通知 id 回放旧单题，撤回后用回原题", async () => {
  const { app, server, ctx, runId } = await setup();
  setKey(app.home, "demo", "test-key");
  const requests: { instructions: string; title: string }[] = [];
  setDecisionFetchForTests(async (_url, init) => {
    const { input, questions: [q] } = JSON.parse(String(init!.body));
    requests.push({ instructions: q.instructions, title: input[0].content[0].data.title });
    return Response.json({ answers: [{ name: q.name, type: "predicate", probability: q.instructions === instructions ? 0.1 : 0.95 }] });
  });
  await run(app.db, "insert into lark_messages(message_id,chat_id,sender_kind,content,create_ms) values('om_a','oc_a','owner',?,?)",
    "我知道项目 A 的 APP-12345 已通过。", Date.now());
  const n = await notify(app, { userId: ctx.userId, title: "项目 A 验收", body: "APP-12345 已通过。", runId, agentInitiated: true }, { push: false });
  const read = async () => JSON.parse((await callTool(ctx, "read_decision_plan", { task })).text);
  const before = await read();
  const original = before.plan.questions[0].instructions;
  expect(await ownerKnowsBackgroundNotification(app, n)).toBe(true);
  expect(await all(app.db, "select task,group_id,ref from decisions")).toEqual([{ task: null, group_id: null, ref: n.id }]);

  const replay = await server.inject({ method: "POST", url: url + "/replay", payload: change });
  expect(replay.json()).toMatchObject({ recomputed: 1, unavailable: 0, transitions: [{ from: "yes", to: "no", count: 1 }] });
  expect(await read()).toEqual(before);
  const saved = await callTool(ctx, "save_decision_plan", change);
  expect(JSON.parse(saved.text)).toMatchObject({ plan: { questions: change.edit }, replay: replay.json() });
  expect(await ownerKnowsBackgroundNotification(app, n)).toBe(false);
  const reverted = await server.inject({ method: "POST", url: url + "/revert", payload: { task, scope: "global", reason: "恢复原题" } });
  expect(reverted.json().plan).toEqual(before.plan);
  expect(await ownerKnowsBackgroundNotification(app, n)).toBe(true);
  expect(requests).toEqual([original, instructions, instructions, instructions, original].map(instructions => ({ instructions, title: n.title })));
  expect(await all(app.db, "select lane,sum(sends) sends from model_sends where task=? group by lane", task + "-replay"))
    .toEqual([{ lane: "P3", sends: 2 }]);

  const ref = (await createRun(app, { userId: ctx.userId, spaceId: ctx.spaceId, kind: "mention", title: "有人找你", input: { chatId: "oc_a" } })).id;
  const old = await recordDecision(app, "triage", { type: "choice", instructions: "怎么处理？", options: {
    ignore: "不用管", notify: "简短提醒", handle: "先查",
  } }, "{}", { choice: "notify", probabilities: { notify: 1 }, by: "旧模型", confidence: null }, { ref });
  const records = async (task: string) => (await server.inject({ url: "/api/ai/decision/records", query: { task } })).json().records;
  const notices = await records(task);
  expect(notices).toHaveLength(3);
  expect(notices).toContainEqual(expect.objectContaining({ task, ref: n.id, question: original, taken: "yes" }));
  expect(notices).toContainEqual(expect.objectContaining({ task, ref: n.id, question: instructions, taken: "no" }));
  expect(await records("triage")).toMatchObject([{ task: "triage", id: old.id, runId: ref, taken: "notify" }]);
});

it("知情判断只给本人改全局，成员、会话和后台提议都不能修改", async () => {
  const { app, server, ctx, runId } = await setup();
  const member = await createUser(app, { id: "lin", name: "小林" });
  const headers = { authorization: "Bearer " + await createApiToken(app, member.id) };
  const mine = { ...change, scope: "mine" };
  for (const response of [
    await server.inject({ url, query: { task }, headers }),
    await server.inject({ method: "PUT", url, payload: mine, headers }),
    await server.inject({ method: "POST", url: url + "/replay", payload: mine, headers }),
    await server.inject({ method: "POST", url: url + "/revert", payload: { task, scope: "mine", reason: "撤回" }, headers }),
  ]) expect(response.statusCode, response.body).toBe(403);
  const chat = await callTool(ctx, "read_decision_plan", { task, chat: "oc_a" });
  expect(chat.isError).toBe(true);
  expect(chat.text).toContain("全局");
  const local = await server.inject({ method: "PUT", url, payload: { ...change, scope: "chat", chat: "oc_a" } });
  expect(local.statusCode).toBe(400);
  expect(local.body).toContain("全局");
  const heartbeat = { ...ctx, runId, role: "heartbeat" };
  expect((await callTool(heartbeat, "read_decision_plan", { task })).isError).toBe(true);
  expect((await callTool(heartbeat, "propose_decision_plan", change)).isError).toBe(true);
  await expect(submitProposal(app, { userId: ctx.userId, runId }, { kind: "decision-plan", input: change }))
    .rejects.toMatchObject({ status: 403 });
  expect(await all(app.db, "select id from decision_plan_layers where task=?", task)).toEqual([]);
});
