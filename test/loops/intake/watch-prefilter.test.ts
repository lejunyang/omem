import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { cancelRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage } from "../../../src/kernel/agent/session/threads.ts";
import { setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { prefilterBatch } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { watchChannel, type WatchChannel } from "../../../src/loops/intake/channel-points.ts";
import { getContext, saveContext } from "../../../src/loops/intake/listen.ts";
import { queueTriage, runListenTriage, setListenTriageForTests } from "../../../src/loops/intake/listen-triage.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { setDecisionFetchForTests(null); for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });

it("uses the current prefilter default in joint triage and batch screening for existing watches", async () => {
  const app = await testApp(); apps.push(app);
  const chat = { id: "oc_prefilter", name: "项目 A 值班群" };
  testLarkConfig(app).watchPrefilter = false;
  const watches = await seqMap([undefined, true, false], (prefilter, i) => saveContext(app, {
    userId: "owner", kind: "place", name: `项目 A 关注 ${i + 1}`, chats: [chat.id],
    knobs: { listen: "relevant", reply: "none", prefilter },
  }));
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
  setKey(app.home, "d", "key-1");
  setDecisionFetchForTests(async () => new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability: 0.1 }] })));
  setListenTriageForTests(({ contexts }) => contexts.map(c => ({ context: c.id, handle: false, reason: "不用看" })));
  const readDefault = vi.spyOn(watchChannel("lark") as Required<Pick<WatchChannel, "defaultPrefilter">>, "defaultPrefilter");

  const check = async (messageId: string, defaultOn: boolean, disabled = false) => {
    readDefault.mockClear();
    const batch = [{ text: "稍等，重新部署中", meta: { speaker: "小王", externalId: messageId, chatId: chat.id } }];
    const rows = await seqMap(watches, async c => ({
      contextId: c.id, messageId: await addMessage(app, c.conversationId!, "user", batch[0].text, null, batch[0].meta),
    }));
    const id = (await queueTriage(app, chat, rows, 0, watches))!;
    const result = await runListenTriage({ app, run: await getRun(app, id), signal: new AbortController().signal, event() {}, output() {} });
    expect(readDefault).toHaveBeenCalledTimes(disabled ? 0 : 1);
    await cancelRun(app, id);
    for (const next of result.handed ?? []) await cancelRun(app, next);
    for (const [i, screened] of [defaultOn, true, false].entries()) {
      const c = watches[i];
      expect(result.triage?.find(v => v.context === c.id)).toMatchObject({ by: screened ? "triage" : "host", handle: !screened });
      const reason = await prefilterBatch(app, c.conversationId!, batch);
      if (screened) expect(reason).toContain("不用看");
      else expect(reason).toBeNull();
    }
    expect(readDefault).toHaveBeenCalledTimes(disabled ? 0 : 2);
    expect((await getContext(app, watches[0].id))?.knobs.prefilter).toBeUndefined();
  };

  try {
    await check("om_default_off", false);
    testLarkConfig(app).watchPrefilter = true;
    await check("om_default_on", true);
    testLarkConfig(app).watchPrefilter = false;
    await check("om_default_off_again", false);
    syncModules({ modules: { disabled: ["lark"] } });
    await check("om_module_off", true, true);
  } finally {
    readDefault.mockRestore();
    setListenTriageForTests(null);
    syncModules({});
  }
});

it("screens a watched group's batch with the decision model: chatter is skipped, an @ always goes through, and it can be turned off", async () => {
  const app = await testApp(); apps.push(app);
  const ctx = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A 值班群", chats: ["oc_ops"], note: "有人报线上问题时帮我查", knobs: { reply: "none", batchMinutes: 5 } });
  const conv = { id: ctx.conversationId! };
  const chatter = [{ text: "稍等，重新部署中", meta: { speaker: "小王" } }];
  // No decision model: nothing screened.
  expect(await prefilterBatch(app, conv.id, chatter)).toBeNull();
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
  setKey(app.home, "d", "key-1");
  let asked = 0;
  setDecisionFetchForTests((async () => (asked++, new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability: 0.1 }] })))) as unknown as typeof fetch);
  expect(await prefilterBatch(app, conv.id, chatter)).toContain("不用看");
  // Addressed to the owner or the bot: handed over without asking.
  expect(await prefilterBatch(app, conv.id, [{ text: "@本人 线上报错", meta: { speaker: "小王", addressed: true } }])).toBeNull();
  expect(asked).toBe(1);
  setDecisionFetchForTests(async () => new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability: 0.44 }] })));
  const reason = vi.fn();
  expect(await prefilterBatch(app, conv.id, chatter, undefined, { ref: "run-demo", reason })).toBeNull();
  expect(reason.mock.calls[0][0]).toContain("把握不到 0.6，按要看处理");
  // Off for this watch, then off for all.
  await saveContext(app, { id: ctx.id, kind: "place", knobs: { prefilter: false } });
  expect(await prefilterBatch(app, conv.id, chatter)).toBeNull();
  await saveContext(app, { id: ctx.id, kind: "place", knobs: { prefilter: undefined } });
  testLarkConfig(app).watchPrefilter = false;
  expect(await prefilterBatch(app, conv.id, chatter)).toBeNull();
  // A failing model hands the batch over.
  testLarkConfig(app).watchPrefilter = true;
  setDecisionFetchForTests((async () => new Response("{}", { status: 500 })) as unknown as typeof fetch);
  expect(await prefilterBatch(app, conv.id, chatter)).toBeNull();
});

it("选 skip 只跳过预筛没拿到结论的批次，点名、预筛关闭或没配模型时照常看", async () => {
  const app = await testApp(); apps.push(app);
  const ctx = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A 值班群", chats: ["oc_ops"], knobs: { listen: "relevant" } });
  const batch = [{ text: "项目 A 今天联调", meta: { speaker: "小王" } }];
  app.config.ai.decision.tasks = { watch: { onNoJudge: "skip" } };
  expect(await prefilterBatch(app, ctx.conversationId!, batch)).toBeNull();
  app.config.ai.providers = [{ id: "judge-watch", name: "决策", kind: "openai", backends: [] }];
  app.config.ai.decision.provider = "judge-watch";
  setKey(app.home, "judge-watch", "example-key");
  setDecisionFetchForTests(async () => { throw new Error("决策模型超时"); });
  expect(await prefilterBatch(app, ctx.conversationId!, batch)).toContain("按设置跳过");
  expect(await prefilterBatch(app, ctx.conversationId!, [{ text: "@本人", meta: { addressed: true } }])).toBeNull();
  await saveContext(app, { id: ctx.id, kind: "place", knobs: { prefilter: false } });
  expect(await prefilterBatch(app, ctx.conversationId!, batch)).toBeNull();
});

it("gives the decision model the context: the owner's words here, rules on the group, earlier group lines", async () => {
  const app = await testApp(); apps.push(app);
  const { addMessage } = await import("../../../src/kernel/agent/session/threads.ts");
  const { saveRule } = await import("../../../src/loops/rules/store.ts");
  const { OWNER } = await import("../../../src/core/users.ts");
  const ctx = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A 答疑群", chats: ["oc_help"], note: "帮群里的人解答接口问题", knobs: { reply: "auto", batchMinutes: 5 } });
  const conv = { id: ctx.conversationId! };
  await addMessage(app, conv.id, "user", "退款相关的问题都帮他们查一下", null, {});
  await addMessage(app, conv.id, "user", "这个接口返回 403 是怎么回事", null, { speaker: "小王" });
  await saveRule(app, { name: "答疑群报错", description: "答疑群里有人贴报错就查日志", enabled: true, trigger: { event: "message" }, conditions: { all: [{ field: "chat.id", op: "equals", value: "oc_help" }] }, judge: "code", actions: [{ type: "notify" }] } as never, "user", OWNER);
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
  setKey(app.home, "d", "key-1");
  let body = "";
  setDecisionFetchForTests((async (_u: string, init: RequestInit) => ((body = String(init.body)), new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability: 0.9 }] })))) as unknown as typeof fetch);
  expect(await prefilterBatch(app, conv.id, [{ text: "能帮忙看下吗", meta: { speaker: "小李" } }])).toBeNull();
  expect(body).toContain("退款相关的问题都帮他们查一下");
  expect(body).toContain("答疑群报错");
  expect(body).toContain("这个接口返回 403");
  expect(body).toContain("帮群里的人解答接口问题");
});

it("gives Feishu's own lines a speaker, so a batch with them is still screened and may stay quiet", async () => {
  const app = await testApp(); apps.push(app);
  const { routeWatchedMessages, SYSTEM_SPEAKER } = await import("../../../src/adapters/channels/lark/messages/lark-watch.ts");
  const { threadMessages } = await import("../../../src/kernel/agent/session/threads.ts");
  const { mayStayQuiet } = await import("../../../src/loops/chat/quiet.ts");
  const { getRun } = await import("../../../src/kernel/agent/run/runs.ts");
  const { one } = await import("../../../src/core/db.ts");
  const ctx = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A 值班群", chats: ["oc_ops"], note: "有人报线上问题时帮我查", knobs: { reply: "none", batchMinutes: 5 } });
  await routeWatchedMessages(app, "oc_ops", "项目 A 值班群", [
    { id: "om_s1", time: String(Date.now()), sender: "小王", text: "/solve" },
    { id: "om_s2", time: String(Date.now()), sender: "", text: "工单机器人 updated the group name." },
  ]);
  const msgs = (await threadMessages(app, ctx.conversationId!, { limit: 10 })).filter((m) => m.role === "user" && m.meta.externalId);
  expect(msgs.map((m) => m.meta.speaker)).toEqual(["小王", SYSTEM_SPEAKER]);
  const queued = (await one<{ id: string }>(app.db, "select id from runs where kind = 'ask' and lane = ?", ctx.conversationId!))!;
  expect(await mayStayQuiet(app, await getRun(app, queued.id))).toBe(true);
});
