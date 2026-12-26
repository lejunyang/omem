import { afterEach, beforeEach, expect, it } from "vitest";
import { callTool, revokeToolToken } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { all } from "../../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { runUser } from "../../../../src/kernel/identity/run-subjects.ts";
import { previewDecisionPlan, readDecisionPlan, saveDecisionPlan } from "../../../../src/kernel/asks/plans/manage.ts";
import { decideProposal, readProposalDetail } from "../../../../src/kernel/proposals/service.ts";
import { mentionTools } from "../../../../src/loops/mentions/handling.ts";
import type { MentionInfo } from "../../../../src/loops/mentions/channel.ts";
import { triage } from "../../../../src/loops/mentions/triage.ts";
import { testApp, testHome } from "../../../helpers.ts";

const task = "triage", chat = "oc_a", reason = "跟进项目 A 的故障";
const global = { task, scope: "global", reason } as const;
const incident = { id: "incident", instructions: "消息里提到线上故障或回滚？", pick: "notify" };
const owner = "owner", member = "lin";
const material = { 消息: "项目 A 要回滚吗？" };
let app: Awaited<ReturnType<typeof testApp>>;
const editor = (userId: string) => ({ app, userId, spaces: null });
const read = async (userId: string, chat?: string) => (await readDecisionPlan(editor(userId), { task, chat })).view;
const save = (userId: string, args: Parameters<typeof saveDecisionPlan>[1]) => saveDecisionPlan(editor(userId), args, "user");
const mention = async (userId: string, chatId: string) => (await createRun(app, {
  kind: "mention", title: "有人找你", input: { chatId }, spaceId: personalSpaceId(userId), userId,
})).id;
const judge = async (ref: string, chatId: string) => triage(app, await runUser(app, ref), material, { ref, chatId, needProgress: false });

type Question = { instructions: string; type: string; criteria: Record<string, string> };
function fake(choice: string, yes: number | null, confidence = 0.95) {
  const calls: Record<string, Question>[] = [];
  setDecisionFetchForTests(async (_url, init) => {
    const { questions } = JSON.parse(String(init!.body));
    calls.push(questions);
    const answers = Object.entries(questions as Record<string, Question>).map(([id, q]) => [id,
      q.type === "choice" ? { type: "choice", choice, probabilities: { [choice]: confidence } }
        : yes === null ? { type: "refusal" } : { type: "noul", noul: yes }]);
    return Response.json({ answers: Object.fromEntries(answers) });
  });
  return calls;
}

beforeEach(async () => {
  app = await testApp(await testHome({ ai: {
    providers: [{ id: "demo", kind: "typesafe" }], decision: { provider: "demo", model: "first" },
  } }));
  setKey(app.home, "demo", "test-key");
  await createUser(app, { id: member, name: "小林" });
  for (const id of [chat, "oc_b"]) await appendToSource(app, {
    kind: "chat", spaceId: personalSpaceId(member), uri: "lark:" + id, title: "项目 A", lines: ["周五验收"],
  });
});
afterEach(() => {
  setDecisionFetchForTests(null);
  app.db.close();
});

it.each([false, true])("加题明确答是就按它写的处理，能往上提也能往下压，记录保留主问题原答案（分级 %s）", async tiered => {
  if (tiered) {
    app.config.ai.decision.routes = { triage: ["tiny"] };
    app.config.ai.decision.tiers = { tiny: { agree: "all", models: [{ provider: "demo", model: "first" }] } };
  }
  await save(owner, { ...global, add: [incident] });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const url = "/api/ai/decision/plans";
    const current = await server.inject({ url, query: { task } });
    expect(current.json().plan).toMatchObject({
      scene: { name: task, questionId: task }, combine: { mode: "choice", order: ["ignore", "notify", "handle"] },
      questions: [{ id: task, type: "choice" }, incident],
    });
    for (const [choice, yes, expected] of [
      ["ignore", 0.9, "notify"], ["handle", 0.9, "notify"], ["ignore", 0.59, "ignore"],
      ["ignore", 0.1, "ignore"], ["ignore", null, "ignore"], ["notify", 0.9, "notify"],
    ] as const) {
      const calls = fake(choice, yes);
      const ref = await mention(owner, chat);
      const result = await judge(ref, chat);
      expect(result.action).toBe(expected);
      expect(result.unsure).toBeUndefined();
      expect(calls.map(q => Object.keys(q))).toEqual([[task, incident.id]]);
      const response = await server.inject({ url: "/api/ai/decision/records", query: { task, runId: ref } });
      const { records } = response.json();
      expect(records).toHaveLength(2);
      expect(records.find((r: { scene: string }) => r.scene === task)).toMatchObject({
        task, questionId: task, choice, taken: expected, adopted: true,
      });
      expect(records.find((r: { scene: string }) => r.scene !== task)).toMatchObject({
        task, questionId: incident.id, adopted: yes !== null,
      });
      expect(records[0].group_id).toBe(records[1].group_id);
    }
    fake("ignore", 0.1, 0.55);
    expect(await judge(await mention(owner, chat), chat)).toMatchObject({ action: "notify", unsure: true });
    const filtered = await server.inject({ url: "/api/ai/decision/records", query: { task, scene: incident.id } });
    expect(filtered.json().records.map((r: { questionId: string }) => r.questionId)).toEqual(Array(7).fill(incident.id));
    if (tiered) {
      app.config.ai.decision.routes = { triage: ["tiny", "next"] };
      app.config.ai.decision.tiers!.next = { agree: "all", models: [{ provider: "demo", model: "second" }] };
      const calls = fake("ignore", null);
      expect((await judge(await mention(owner, chat), chat)).action).toBe("ignore");
      expect(calls.map(q => Object.keys(q))).toEqual([[task, incident.id], [incident.id]]);
    }
  } finally { await server.close(); }
});

it("会话逐项改选项说明，成员只改找自己的消息，锁住时已有个人问法也让开", async () => {
  const original = (await read(owner)).plan.questions[0];
  expect(original.instructions.length).toBeGreaterThan(400);
  const edit = (instructions: string) => [{ id: task, instructions }];
  await save(owner, { ...global, edit: edit(original.instructions + "\n只问项目 A 的事。") });
  await save(owner, { ...global, edit: [{ id: task, options: { notify: "今天要到场" } }] });
  await save(owner, { ...global, edit: [{ id: task, options: { handle: "查一下交付日期" } }] });
  const local = { ...global, scope: "chat", chat } as const;
  await save(owner, { ...local, edit: [{ id: task, instructions: "这个群需要提醒吗？", options: { ignore: "群发" } }] });
  const mine = { ...global, scope: "mine", edit: edit("有人找我吗？") } as const;
  await save(member, mine);
  const calls = fake("notify", 0.9);
  await judge(await mention(member, chat), chat);
  await judge(await mention(owner, chat), chat);
  await judge(await mention(owner, "oc_b"), "oc_b");
  expect(calls.map(c => c.q.instructions)).toEqual([mine.edit[0].instructions, "这个群需要提醒吗？", original.instructions + "\n只问项目 A 的事。"]);
  expect(calls[0].q.criteria).toEqual({ ignore: "群发", notify: "今天要到场", handle: "查一下交付日期" });
  expect(calls[2].q.criteria.ignore).not.toBe("群发");
  await save(owner, { ...local, locked: [task] });
  expect((await read(member, chat)).plan).toEqual((await read(owner, chat)).plan);
  expect((await read(member, "oc_b")).plan.questions[0].instructions).toBe("有人找我吗？");
  await save(owner, { ...global, locked: [task] });
  await expect(save(member, mine)).rejects.toMatchObject({ status: 403 });
  await save(owner, { ...global, revert: true });
  await save(owner, { ...local, revert: true });
  expect((await read(member, chat)).plan.questions[0].instructions).toBe("有人找我吗？");
  await save(member, { ...mine, revert: true });
  expect((await read(member, chat)).plan).toEqual((await read(owner, chat)).plan);
});

it("固定主问题、选项和先后，加题必须指定答是时按哪个选项处理", async () => {
  for (const patch of [
    { disable: [task], add: [incident] }, { add: [{ ...incident, pick: undefined }] },
    { add: [{ ...incident, pick: "other" }] },
    { edit: [{ id: task, options: { other: "其他" } }] }, { edit: [{ id: task, pick: "notify" }] },
    { combine: { mode: "all" as const } }, { combine: { threshold: 0.9 } },
  ]) await expect(save(owner, { ...global, ...patch })).rejects.toMatchObject({ status: 400 });
  expect((await read(owner)).layers).toEqual([]);
});

it("按运行的会话和被找的人回放旧单题与加题后的记录，按选项统计变化", async () => {
  const ref = await mention(owner, chat);
  fake("ignore", 0.9);
  await judge(ref, chat);
  await judge(ref, chat);
  await judge(await mention(owner, "oc_b"), "oc_b");
  await judge(await mention(member, chat), chat);
  const calls = fake("notify", 0.9);
  const change = { ...global, scope: "chat" as const, chat, add: [incident] };
  const replay = await previewDecisionPlan(editor(owner), change);
  expect(replay).toMatchObject({ recomputed: 2, transitions: [{ from: "ignore", to: "notify", count: 2 }] });
  expect(calls.map(q => Object.keys(q))).toEqual([["incident"], ["incident"]]);
  expect((await read(owner, chat)).layers).toEqual([]);
  await save(owner, change);
  fake("ignore", 0.9);
  expect((await judge(ref, chat)).action).toBe("notify");
  const extra = fake("handle", 0.9);
  expect(await previewDecisionPlan(editor(owner), { ...global, edit: [{ id: task, options: { handle: "要查交付日期" } }] }))
    .toMatchObject({ recomputed: 4, transitions: expect.arrayContaining([
      { from: "ignore", to: "handle", count: 1 }, { from: "ignore", to: "notify", count: 2 },
    ]) });
  expect(extra).toHaveLength(4);
  const raised = await previewDecisionPlan(editor(owner), { task, scope: "chat", chat, edit: [{ id: incident.id, pick: "handle" }] });
  expect(raised).toMatchObject({ recomputed: 3, transitions: expect.arrayContaining([
    { from: "ignore", to: "handle", count: 2 }, { from: "notify", to: "handle", count: 1 },
  ]) });
  expect(await previewDecisionPlan(editor(member), { task, scope: "mine", add: [{ ...incident, id: "mine", pick: "handle" }] }))
    .toMatchObject({ recomputed: 1, transitions: [{ from: "ignore", to: "handle", count: 1 }] });
  expect(await all(app.db, "select id from decisions")).toHaveLength(6);
});

it("只有接手该会话的后台主助手能提议，采纳生效，撤销还原", async () => {
  app.baseUrl = "http://127.0.0.1:1";
  const spaceId = "personal", caller = { userId: owner, runId: null };
  const mention = { chatId: chat, reply: "off" } as MentionInfo;
  const runId = (await createRun(app, { kind: "agent", userId: owner, spaceId, title: "先查", input: { spec: "assistant", mention } })).id;
  const prep = await prepareRun(app, { actor: { role: "assistant" }, runId, spaceId, addTools: await mentionTools(app, "owner", mention), scene: { kind: "agent", chat: false } });
  const propose = "propose_decision_plan";
  expect(prep.tools.has(propose)).toBe(true);
  expect(prep.tools.has("save_decision_plan")).toBe(false);
  expect(prep.tools.has("read_decision_plan")).toBe(true);
  await revokeToolToken(prep.token);
  const ctx = { app, userId: owner, runId, role: "assistant", actor: "agent" as const, spaceId, spaces: null, tools: prep.tools };
  const change = { task, scope: "chat", chat, reason, add: [incident] };
  const before = await read(owner, chat);
  expect((await callTool(ctx, "read_decision_plan", { task: "notify-known" })).isError).toBe(true);
  expect((await callTool(ctx, propose, { ...change, chat: "oc_b" })).isError).toBe(true);
  const other = await createRun(app, { kind: "agent", userId: owner, spaceId, title: "普通任务", input: { spec: "assistant" } });
  expect((await callTool({ ...ctx, runId: other.id }, propose, { ...global, add: [incident] })).isError).toBe(true);
  fake("ignore", 0.9);
  await judge((await createRun(app, { kind: "mention", userId: owner, spaceId, title: "分诊", input: { chatId: chat } })).id, chat);
  const result = await callTool(ctx, propose, change);
  expect(result.isError, result.text).toBe(false);
  const { ref } = JSON.parse(result.text);
  const { proposal, review } = await readProposalDetail(app, caller, ref);
  expect(proposal.change).toMatchObject({ replay: { transitions: [{ from: "ignore", to: "notify", count: 1 }] } });
  expect(await read(owner, chat)).toEqual(before);
  const applied = await decideProposal(app, caller, ref, { action: "adopt", version: proposal.version, askId: review!.askId });
  expect((await read(owner, chat)).plan.questions.at(-1)).toMatchObject(incident);
  await decideProposal(app, caller, ref, { action: "undo", version: applied.version });
  expect(await read(owner, chat)).toEqual(before);
});
