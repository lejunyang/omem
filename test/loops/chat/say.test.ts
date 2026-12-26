import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { flushRecoveredReplies, receive, registerThreadSender, retryChannelReply } from "../../../src/kernel/agent/session/inbox.ts";
import { getRun, runEvents, setRunOutput, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { injectSayNudge, SAY_AGAIN_MS, SAY_FIRST_MS, sayNudgeDue } from "../../../src/loops/chat/say.ts";
import { coldContext, nudgeLiveTurns, releaseAll, sinceLastTurn } from "../../../src/kernel/agent/session/sessions.ts";
import { conversationMessages } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { setupLarkBot } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { setCotSdk } from "../../../src/adapters/channels/lark/cards/lark-cot.ts";
import { setLarkBotClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { boot } from "../../../src/main.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp, readyHome, until } from "../../helpers.ts";

const stamp = (at: number) => new Date(at).toISOString();
const REMINDER = "【宿主提醒，不是本人说的】";

async function waiting() {
  const app = await testApp();
  const turn = await receive(app, { userId: "owner", channel: "say-test", chatId: "room", text: "核对项目 A", mergeMs: 0 });
  const runId = turn.runId!;
  await run(app.db, "update runs set status = 'running', started_at = ? where id = ?", stamp(Date.now()), runId);
  await setRunOutput(app, runId, { personalTurn: true });
  const ctx: ToolContext = { userId: "owner", app, runId, actor: "agent", spaceId: "personal", spaces: null, tools: null };
  const sent = vi.fn(async () => {});
  const unregister = registerThreadSender(turn.thread.channel, sent);
  const end = () => { unregister(); app.db.close(); };
  return { app, runId, thread: turn.thread, ctx, sent, end };
}

it("does not post for wake, handoff, or watched messages, or outside a running ask", async () => {
  const { app, runId, ctx, sent, end } = await waiting();
  try {
    for (const input of [{ wake: {} }, { handoff: { kind: "code" } }, { listen: true }]) {
      await run(app.db, "update runs set input = json_patch(input, ?) where id = ?", JSON.stringify(input), runId);
      await setRunOutput(app, runId, { personalTurn: false });
      expect((await callTool(ctx, "say", { text: "查了一半" })).text).toContain("不能发中途消息");
    }
    await setRunOutput(app, runId, { personalTurn: true });
    await run(app.db, "update runs set kind = 'wake' where id = ?", runId);
    expect((await callTool(ctx, "say", { text: "查了一半" })).text).toContain("不能发中途消息");
    await run(app.db, "update runs set kind = 'ask', status = 'done' where id = ?", runId);
    expect((await callTool(ctx, "say", { text: "查了一半" })).text).toContain("不能发中途消息");
    expect((await callTool({ ...ctx, runId: null }, "say", { text: "查了一半" })).text).toContain("不能发中途消息");
    expect(sent).not.toHaveBeenCalled();
  } finally { end(); }
});

it("records shadow and replay calls without posting or consuming the quota", async () => {
  const { app, runId, ctx, sent, end } = await waiting();
  try {
    for (const mode of [{ shadow: { parentRunId: null } }, { view: {} }])
      expect((await callTool({ ...ctx, ...mode }, "say", { text: "查了一半" })).text).toContain("已记录 say，未实际写入");
    expect(sent).not.toHaveBeenCalled();
    expect((await getRun(app, runId)).output.said).toBeUndefined();
    expect(await all(app.db, "select tool from shadow_writes where run_id = ?", runId)).toEqual([{ tool: "say" }, { tool: "say" }]);
  } finally { end(); }
});

it("enforces the text bounds, minimum interval, and maximum count, including simultaneous calls", async () => {
  const { app, runId, ctx, sent, end } = await waiting();
  const clock = vi.spyOn(Date, "now");
  const start = new Date().getTime();
  clock.mockReturnValue(start);
  const speak = (text: string) => callTool(ctx, "say", { text });
  try {
    expect((await speak(" ")).isError).toBe(true);
    expect((await speak("查".repeat(2251))).isError).toBe(true);
    const both = await Promise.all([speak("查".repeat(1500)), speak("先看了规则")]);
    expect(both.map(r => r.text)).toEqual(expect.arrayContaining([expect.stringContaining("已发中途消息"), expect.stringContaining("至少间隔 20 秒")]));
    expect(sent).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(start + 19_999);
    expect((await speak("还在核对规则")).text).toContain("至少间隔 20 秒");
    for (let count = 2; count <= 8; count++) {
      clock.mockReturnValue(start + (count - 1) * 20_000);
      expect((await speak(`已核对第 ${count} 项`)).text).toContain("已发中途消息");
    }
    clock.mockReturnValue(start + 8 * 20_000);
    expect((await speak("第九条")).text).toContain("已发满 8 条");
    expect((await getRun(app, runId)).output.said).toEqual({ count: 8, lastAt: stamp(start + 7 * 20_000) });
    expect(sent).toHaveBeenCalledTimes(8);
  } finally { clock.mockRestore(); end(); }
});

it("uses the first threshold until a message or nudge, then counts from the later of those", () => {
  const start = Date.parse("2026-01-01T00:00:00Z");
  const due = (state: Parameters<typeof sayNudgeDue>[1], elapsed: number) => sayNudgeDue(stamp(start), state, start + elapsed);
  expect(sayNudgeDue(null, {}, start + SAY_FIRST_MS)).toBe(false);
  expect(due({}, SAY_FIRST_MS - 1)).toBe(false);
  expect(due({}, SAY_FIRST_MS)).toBe(true);
  const said = { count: 1, lastAt: stamp(start + 60_000) };
  expect(due({ said }, SAY_FIRST_MS)).toBe(false);
  expect(due({ said }, 60_000 + SAY_AGAIN_MS)).toBe(true);
  const sayNudgedAt = stamp(start + 120_000);
  expect(due({ said, sayNudgedAt }, 120_000 + SAY_AGAIN_MS - 1)).toBe(false);
  expect(due({ sayNudgedAt }, 120_000 + SAY_AGAIN_MS)).toBe(true);
  expect(due({ said: { count: 2, lastAt: stamp(start + 180_000) }, sayNudgedAt }, 120_000 + SAY_AGAIN_MS)).toBe(false);
});

it("waits for injection acknowledgement and leaves an unsupported nudge for the next tool result, once", async () => {
  const { app, runId, ctx, end } = await waiting();
  try {
    await run(app.db, "update runs set started_at = ? where id = ?", stamp(Date.now() - SAY_FIRST_MS), runId);
    const result = () => callTool(ctx, "list_spaces", {});
    expect((await callTool({ ...ctx, tools: new Set(["list_spaces"]) }, "list_spaces", {})).text).not.toContain(REMINDER);
    let acknowledge!: (result: "unsupported") => void;
    const ack = new Promise<"unsupported">(resolve => { acknowledge = resolve; });
    const steer = vi.fn(() => ack);
    const injecting = injectSayNudge(app, runId, steer);
    await until(() => steer.mock.calls.length);
    expect(steer.mock.calls).toEqual([[expect.stringContaining("已经进行了 4 分钟")]]);
    expect(await injectSayNudge(app, runId, steer)).toBe(false);
    expect((await result()).text).not.toContain(REMINDER);
    expect((await getRun(app, runId)).output.sayNudgedAt).toBeUndefined();
    acknowledge("unsupported");
    expect(await injecting).toBe(false);
    expect((await getRun(app, runId)).output.sayNudgedAt).toBeUndefined();
    const appended = await result();
    expect(appended.text).toContain(REMINDER);
    expect(appended.text).toContain("dispatch_work");
    expect((await getRun(app, runId)).output.sayNudgedAt).toEqual(expect.any(String));
    expect((await result()).text).not.toContain(REMINDER);
    expect(await injectSayNudge(app, runId, steer)).toBe(false);
    expect(steer).toHaveBeenCalledTimes(1);
  } finally { end(); }
});

it("sends an interim message over ACP/MCP and the Feishu sender, then retries only the final answer", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-say-"));
  const gate = join(home, "finish");
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fake", restartHold: { enabled: false }, profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_THREAD_GATE: gate, FAKE_THREAD_COMMAND: "1", FAKE_STEER: "1" } }] },
    sessions: { mergeMs: 0 },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  try {
    app.config.webUrl = "https://omem.example.test/";
    const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "work/refund-guide", title: "退款说明", text: "申请后需确认" });
    const text = `已核对[退款说明](src:${doc.id}#L1)，接下来核对记录。`;
    app.config.agents.profiles[0].env.FAKE_THREAD_SAY = text;
    const replies: { path: { message_id: string }; data: { content: string; reply_in_thread: boolean } }[] = [];
    const patches: { path: { message_id: string }; data: { content: string } }[] = [];
    await setupLarkBot(app, "main", {
      request: async () => ({ bot: { open_id: "ou_bot", app_name: "小助手" } }),
      im: { message: {
        reply: async (payload: typeof replies[number]) => {
          replies.push(payload);
          return { code: 0, data: { message_id: `om_sent_${replies.length}` } };
        },
        patch: async (payload: typeof patches[number]) => { patches.push(payload); return { code: 0 }; },
      } },
    });
    const turn = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_refund", topicId: "omt_refund", isGroup: true, externalMessageId: "om_question", text: "核对退款规则" });
    const runId = turn.runId!;
    await expect.poll(() => replies.length, { timeout: 12_000 }).toBe(1);
    await expect.poll(async () => (await runEvents(app, runId)).some(e => e.type === "status" && (e.data as { text?: string }).text === `中途回复：${text.slice(0, 80)}`)).toBe(true);
    const messages = () => conversationMessages(app, turn.thread.id);
    const interim = (await messages()).find(m => (m.meta as { interim?: boolean }).interim === true)!;
    expect((await getRun(app, runId)).status).toBe("running");
    expect(interim).toMatchObject({ role: "assistant", text, runId: null, meta: { runId, interim: true, replyTo: [turn.messageId], larkMessageId: "om_sent_1" } });
    expect(replies[0]).toMatchObject({ path: { message_id: "om_question" }, data: { reply_in_thread: true } });
    // From his own space: the link asks for a login, the group is given no copy (kernel/identity/shares.ts personalPage).
    expect(replies[0].data.content).toContain(`https://omem.example.test/#/sources/${doc.id}?from=1&to=1`);
    expect(replies[0].data.content).not.toContain(`src:${doc.id}`);
    expect(await one(app.db, "select purpose, run_id from lark_sent where message_id = 'om_sent_1'")).toEqual({ purpose: "progress", run_id: null });
    expect(await one(app.db, "select 1 from reply_outcomes where run_id = ?", runId)).toBeUndefined();
    // What it says next is appended to the same card: no second message.
    expect((await getRun(app, runId)).output.larkTurnCard).toBe("om_sent_1");
    await setRunOutput(app, runId, { said: { count: 1, lastAt: stamp(Date.now() - 60_000) } });
    expect((await callTool({ userId: "owner", app, runId, actor: "agent", spaceId: "personal", spaces: null, tools: null }, "say", { text: "记录里有 3 笔对不上。" })).text).toContain("已发中途消息");
    expect(replies).toHaveLength(1);
    expect(patches).toHaveLength(1);
    expect(patches[0].path.message_id).toBe("om_sent_1");
    expect(patches[0].data.content).toContain("接下来核对记录");
    expect(patches[0].data.content).toContain("记录里有 3 笔对不上");
    expect((await conversationMessages(app, turn.thread.id)).filter(m => (m.meta as { interim?: boolean }).interim).map(m => (m.meta as { larkMessageId?: string }).larkMessageId)).toEqual(["om_sent_1", "om_sent_1"]);
    expect(await retryChannelReply(app, runId)).toBe(false);
    const later = stamp(Date.now() + 1000);
    expect(await coldContext(app, turn.thread, { ...interim, role: "user", createdAt: later }, [], true, "owner")).toContain("助理（中途消息）");
    // The session that said it is not told its own words again when nobody else spoke.
    expect(await sinceLastTurn(app, turn.thread.id, "owner", { state: {}, lastUsedAt: stamp(Date.now() - 60_000) }, later)).toBe("");

    const old = stamp(Date.now() - SAY_AGAIN_MS - 10_000);
    await run(app.db, "update runs set started_at = ? where id = ?", old, runId);
    await setRunOutput(app, runId, { said: { count: 1, lastAt: old } });
    // Not while the agent runs a command (Claude Code moved it to the background to take the words).
    await expect.poll(async () => (await runEvents(app, runId)).some(e => e.type === "tool" && (e.data as { kind?: string }).kind === "execute")).toBe(true);
    await nudgeLiveTurns(app);
    expect((await getRun(app, runId)).output.sayNudgedAt).toBeUndefined();
    writeFileSync(`${gate}.cmd`, "");
    await expect.poll(async () => { await nudgeLiveTurns(app); return (await getRun(app, runId)).output.sayNudgedAt; }, { timeout: 5_000 }).toEqual(expect.any(String));
    const ctx: ToolContext = { userId: "owner", app, runId, actor: "agent", spaceId: "personal", spaces: null, tools: null };
    expect((await callTool(ctx, "list_spaces", {})).text).not.toContain(REMINDER);

    writeFileSync(gate, "");
    const done = await waitForRun(app, runId);
    expect(done.status, done.error ?? "").toBe("done");
    const answer = String(done.output.answer);
    expect(JSON.parse(answer).msgs).toEqual(["核对退款规则"]);
    const final = (await messages()).find(m => m.role === "assistant" && m.runId === runId)!;
    expect(final.text).toBe(answer);
    expect(await retryChannelReply(app, runId, { replyTo: "om_question", inThread: true })).toBe(true);
    expect(await one(app.db, "select key from kv where key glob 'recovered-reply:*'")).toEqual({ key: `recovered-reply:${final.id}` });
    await flushRecoveredReplies(app);
    // The answer replaces the whole card it spoke on; nothing new is posted.
    expect(replies).toHaveLength(1);
    expect(patches).toHaveLength(2);
    expect(patches[1].path.message_id).toBe("om_sent_1");
    expect(patches[1].data.content).toContain("核对退款规则");
    expect(patches[1].data.content).not.toContain("已核对");
    expect(patches[1].data.content).not.toContain("对不上");
    expect(await one(app.db, "select purpose, run_id from lark_sent where message_id = 'om_sent_1'")).toEqual({ purpose: "answer", run_id: runId });
    expect((await getRun(app, runId)).output.larkTurnCard).toBeNull();
    expect((await messages()).find(m => m.id === final.id)?.meta).toMatchObject({ larkMessageId: "om_sent_1" });
    expect((await messages()).find(m => m.id === interim.id)?.runId).toBeNull();
  } finally {
    await releaseAll();
    setLarkBotClient("main", null);
    await server.close();
  }
}, 25_000);

it("a turn started from a card option speaks inside the conversation's topic, not at the top of the group", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-say-topic-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fake", restartHold: { enabled: false }, profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } }] },
    sessions: { mergeMs: 0 },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  try {
    const replies: { path: { message_id: string }; data: { content: string; reply_in_thread: boolean } }[] = [];
    const patches: { path: { message_id: string }; data: { content: string } }[] = [];
    // Only replies and patches: a top-level message (im.message.create) would fail the turn's post.
    await setupLarkBot(app, "main", {
      request: async () => ({ bot: { open_id: "ou_bot", app_name: "小助手" } }),
      im: { message: {
        reply: async (payload: typeof replies[number]) => { replies.push(payload); return { code: 0, data: { message_id: `om_sent_${replies.length}` } }; },
        patch: async (payload: typeof patches[number]) => { patches.push(payload); return { code: 0 }; },
      } },
    });
    const first = await receive(app, { userId: "owner", channel: "lark", chatId: "oc_refund", topicId: "omt_refund", isGroup: true, externalMessageId: "om_question", text: "核对退款规则" });
    expect((await waitForRun(app, first.runId!)).status).toBe("done");
    const before = replies.length;
    app.config.agents.profiles[0].env.FAKE_THREAD_SAY = "正在核对记录。";
    const picked = await receive(app, { userId: "owner", conversationId: first.thread.id, text: "按第一个建议做", fromAsk: true });
    await expect.poll(() => replies.length, { timeout: 12_000 }).toBe(before + 1);
    const card = replies[before];
    expect(card.data.reply_in_thread).toBe(true);
    expect(card.data.content).toContain("正在核对记录");
    expect((await waitForRun(app, picked.runId!)).status).toBe("done");
    // The answer takes the card's place, inside the topic.
    await expect.poll(() => patches.some((p) => p.path.message_id === `om_sent_${before + 1}`)).toBe(true);
  } finally {
    await releaseAll();
    setLarkBotClient("main", null);
    await server.close();
  }
}, 30_000);

it.each([["answers a Feishu message on the card the turn spoke on: one message for the whole turn", false],
  ["posts a failure as a reply of its own and closes the card the turn spoke on", true]] as const)("%s", async (_name, fails) => {
  const home = mkdtempSync(join(tmpdir(), "omem-say-card-"));
  const text = "规则核对完了，接下来核对记录。";
  writeFileSync(join(home, "config.json"), JSON.stringify({
    lark: { ownerOpenId: "ou_owner", appId: "cli_bot" },
    agents: { default: "fake", restartHold: { enabled: false }, profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_THREAD_SAY: text, FAKE_FRONT_GATE: home } }] },
    sessions: { mergeMs: 0, contentWaitMs: 0 },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const replies: { to: string; content: string }[] = [];
  const patches: { id: string; content: string }[] = [];
  const overrides: Record<string, (a: any) => Promise<unknown>> = {
    request: async (o: { url: string }) => (o.url.includes("/bot/v3/info") ? { bot: { open_id: "ou_bot", app_name: "助手" } } : { code: 0, data: {} }),
    "im.message.reply": async ({ path, data }) => { replies.push({ to: path.message_id, content: data.content }); return { code: 0, data: { message_id: `om_reply_${replies.length}` } }; },
    "im.message.patch": async ({ path, data }) => { patches.push({ id: path.message_id, content: data.content }); return { code: 0 }; },
    "im.messageReaction.create": async () => ({ code: 0, data: { reaction_id: "r1" } }),
  };
  const client = (path: string): any => new Proxy(function () {}, {
    get: (_t, k) => (typeof k !== "string" || k === "then" ? undefined : client(path ? `${path}.${k}` : k)),
    apply: (_t, _this, args) => (overrides[path] ?? (async () => ({ code: 0, data: {} })))(args[0]),
  });
  // The thinking bubble works, so there is no fallback status card: the only card is the one `say` opens.
  setCotSdk({ request: async (r: { method: string; url: string }) => (r.method === "POST" && r.url.endsWith("/message_cot") ? { code: 0, data: { cot_id: "cot_1", message_id: "om_cot_1" } } : { code: 0, data: {} }) });
  try {
    const bot = await setupLarkBot(app, "main", client(""));
    await bot.message({
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: { message_id: "om_ask", chat_id: "oc_dm", chat_type: "p2p", message_type: "text", create_time: String(Date.now()), content: JSON.stringify({ text: fails ? "核对退款规则 @ask-fail" : "核对退款规则" }), mentions: [] },
    });
    await bot.settled();
    expect(replies[0].to).toBe("om_ask");
    expect(replies[0].content).toContain("规则核对完了");
    expect(replies[0].content).toContain("处理中");
    if (fails) {
      // The card keeps what was said and stops saying it is under way; the notice is a new reply to the question.
      const closed = patches.at(-1)!;
      expect(closed.id).toBe("om_reply_1");
      expect(closed.content).toContain("规则核对完了");
      expect(closed.content).toContain("没做完");
      expect(closed.content).not.toContain("处理中");
      expect(replies).toHaveLength(2);
      expect(replies[1].to).toBe("om_ask");
      expect(replies[1].content).toContain("假工作轮失败");
      expect((await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind = 'ask'"))!.id)).output.larkTurnCard).toBeNull();
      return;
    }
    expect(replies).toHaveLength(1);
    const answer = patches.at(-1)!;
    expect(answer.id).toBe("om_reply_1");
    expect(answer.content).toContain("核对退款规则");
    expect(answer.content).not.toContain("规则核对完了");
    expect(answer.content).not.toContain("处理中");
    const runId = (await one<{ id: string }>(app.db, "select id from runs where kind = 'ask'"))!.id;
    expect((await getRun(app, runId)).output.larkTurnCard).toBeNull();
    expect(await one(app.db, "select purpose, run_id from lark_sent where message_id = 'om_reply_1'")).toEqual({ purpose: "answer", run_id: runId });
  } finally {
    info.mockRestore();
    await releaseAll();
    setCotSdk(null);
    setLarkBotClient("main", null);
    await server.close();
  }
}, 40_000);
