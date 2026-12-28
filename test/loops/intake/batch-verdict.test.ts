import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { all } from "../../../src/core/db.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { prefilterBatch } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { queueTriage, runListenTriage, setListenTriageForTests } from "../../../src/loops/intake/listen-triage.ts";
import { routeSituation, listSituations } from "../../../src/loops/situations/instances.ts";

const chat = { id: "oc_demo", name: "项目 A", kind: "group" } as const;
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  setDecisionFetchForTests(null);
  setListenTriageForTests(null);
  setLarkClient(null);
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  testLarkConfig(app).ownerOpenId = "ou_owner";
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai", backends: [] }];
  app.config.ai.decision.provider = "d";
  setKey(app.home, "d", "example-key");
  const judge = (probability: number) => setDecisionFetchForTests(async () =>
    new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability }] })));
  judge(0.1);
  const tools = (runId: string) => ({ app, runId, actor: "agent" as const, role: "assistant", userId: "owner", spaceId: "personal", spaces: null, tools: null, larkChats: [chat.id] });
  const verdicts = (actor: string, stage: string, id: string) => all(app.db,
    "select message_id, verdict from handled_messages where channel = ? order by message_id", `handled:${actor}:verdict:${stage}:${id}`);
  return { app, judge, tools, verdicts };
}

it("关注按群消息记预筛、分诊和处理结果，草稿留空，直发只记回复的那条", async () => {
  const { app, judge, tools, verdicts } = await setup();
  setLarkClient({ im: { message: {
    get: async () => ({ code: 0, data: { items: [{ chat_id: chat.id }] } }),
    reply: async () => ({ code: 0, data: { message_id: "om_sent" } }),
    create: async () => ({ code: 0, data: { message_id: "om_draft_card" } }),
  } } } as never);
  const watch = await saveContext(app, { kind: "place", userId: "owner", chats: [chat.id], knobs: { reply: "auto", prefilter: true } });
  const conv = watch.conversationId!;
  const row = (externalId: string) => ({ text: "项目 A 的进展", meta: { chatId: chat.id, speaker: "小王", externalId } });
  const add = (id: string) => addMessage(app, conv, "user", row(id).text, null, row(id).meta);
  const results = (stage: string) => verdicts("watch", stage, watch.id);
  await prefilterBatch(app, conv, [row("om_skip")]);
  judge(0.99);
  await prefilterBatch(app, conv, [row("om_read")]);
  expect(await results("prefilter")).toEqual([{ message_id: "om_read", verdict: "escalate" }, { message_id: "om_skip", verdict: "quiet" }]);

  const other = await saveContext(app, { kind: "place", userId: "owner", chats: [chat.id], knobs: { prefilter: true } });
  const rows = await seqMap(["om_a", "om_b"], async id => ({ contextId: watch.id, messageId: await add(id) }));
  rows.push({ contextId: other.id, messageId: await addMessage(app, other.conversationId!, "user", row("om_a").text, null, row("om_a").meta) });
  setListenTriageForTests(() => [
    { context: watch.id, handle: true, messages: ["om_a"], reason: "跟进这一条" },
    { context: other.id, handle: false, reason: "已办" },
  ]);
  const triage = (await queueTriage(app, chat, rows, 0, [watch, other]))!;
  await runListenTriage({ app, run: await getRun(app, triage), signal: new AbortController().signal, event() {}, output() {} });
  expect(await results("triage")).toEqual([{ message_id: "om_a", verdict: "escalate" }, { message_id: "om_b", verdict: "quiet" }]);
  expect(await verdicts("watch", "triage", other.id)).toEqual([{ message_id: "om_a", verdict: "quiet" }]);

  const batch = async (...ids: string[]) => tools((await createRun(app, { kind: "ask", lane: conv, userId: "owner", title: "关注项目 A",
    input: { conversationId: conv, messageIds: await seqMap(ids, add) } })).id);
  expect((await callTool(await batch("om_c"), "stay_quiet", { reason: "已处理" })).isError).toBe(false);
  expect(await results("stay_quiet")).toEqual([{ message_id: "om_c", verdict: "quiet" }]);
  expect((await callTool(await batch("om_d"), "notify", { title: "项目 A", body: "需要确认时间" })).isError).toBe(false);
  expect(await results("notify")).toEqual([{ message_id: "om_d", verdict: "notify" }]);
  const ctx = await batch("om_e", "om_f", "om_g");
  expect((await callTool(ctx, "lark_send", { reply_to: "om_e", text: "明天确认" })).isError).toBe(false);
  expect((await callTool({ ...ctx, larkDraft: true }, "lark_send", { reply_to: "om_f", text: "周一确认" })).isError).toBe(false);
  expect(await results("reply")).toEqual([{ message_id: "om_e", verdict: "answered" }, { message_id: "om_f", verdict: null }]);
  const ordinary = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web", title: "普通问答" });
  const message = await addMessage(app, ordinary.id, "user", row("om_other").text, null, row("om_other").meta);
  const r = await createRun(app, { kind: "ask", lane: ordinary.id, userId: "owner", title: "问答",
    input: { conversationId: ordinary.id, messageIds: [message] } });
  expect((await callTool(tools(r.id), "notify", { title: "普通问答", body: "请确认" })).isError).toBe(false);
  expect(await all(app.db, "select actor from handled_messages where message_id = 'om_other'")).toEqual([]);
});

it("持续跟进批次按信号里的消息记账，只记不发的回复留空", async () => {
  const { app, tools, verdicts } = await setup();
  const send = vi.fn();
  setLarkClient({ im: { message: { create: send, reply: send } } } as never);
  const c = await saveContext(app, { kind: "situation", userId: "owner", name: "项目 A", note: "跟进进展",
    knobs: { instanceKey: "chat", reply: "shadow", listen: "relevant", prefilter: true } });
  const signal = (id: string) => routeSituation(app, c, { kind: "message", key: `lark:${id}`, at: new Date().toISOString(), via: "test", chat,
    message: { id, text: "项目 A 进展", type: "text", mentionsOwner: false, mentionsBot: false } }, "rule");
  const first = await signal("om_start");
  expect((await callTool(tools(first.runId!), "lark_send", { chat_id: chat.id, text: "核实中" })).text).toContain("只记不发");
  expect(send).not.toHaveBeenCalled();
  expect(await verdicts("situation", "reply", c.id)).toEqual([{ message_id: "om_start", verdict: null }]);
  expect((await callTool(tools(first.runId!), "notify", { title: "项目 A", body: "需要确认" })).isError).toBe(false);
  expect(await verdicts("situation", "notify", c.id)).toEqual([{ message_id: "om_start", verdict: "notify" }]);
  await signal("om_next");
  const [round] = await listSituations(app, "owner", { contextId: c.id });
  const batch = (await threadMessages(app, round.conversationId)).filter(m => m.meta.situationEvent === "lark:om_next");
  await prefilterBatch(app, round.conversationId, batch);
  expect(await verdicts("situation", "prefilter", c.id)).toEqual([{ message_id: "om_next", verdict: "quiet" }]);
  expect(await verdicts("watch", "prefilter", c.id)).toEqual([]);
});
