import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { flushRecoveredReplies, receive, registerThreadSender, retryChannelReply } from "../src/agents/inbox.ts";
import { getRun, runEvents, setRunOutput, waitForRun } from "../src/agents/runs.ts";
import { injectSayNudge, SAY_AGAIN_MS, SAY_FIRST_MS, sayNudgeDue } from "../src/agents/say.ts";
import { coldContext, nudgeLiveTurns, releaseAll, sinceLastTurn } from "../src/agents/sessions.ts";
import { conversationMessages } from "../src/agents/threads.ts";
import { callTool, type ToolContext } from "../src/agents/tools.ts";
import { setupLarkBot } from "../src/channels/lark-bot.ts";
import { setLarkBotClient } from "../src/channels/lark-send.ts";
import { all, one, run } from "../src/core/db.ts";
import { boot } from "../src/main.ts";
import { upsertSource } from "../src/sources/store.ts";
import { testApp } from "./helpers.ts";

const stamp = (at: number) => new Date(at).toISOString();
const REMINDER = "【宿主提醒，不是本人说的】";

async function waiting() {
  const app = testApp();
  const turn = await receive(app, { channel: "say-test", chatId: "room", text: "核对项目 A", mergeMs: 0 });
  const runId = turn.runId!;
  run(app.db, "update runs set status = 'running', started_at = ? where id = ?", stamp(Date.now()), runId);
  setRunOutput(app, runId, { personalTurn: true });
  const ctx: ToolContext = { app, runId, actor: "agent", spaceId: "personal", spaces: null, tools: null };
  const sent = vi.fn(async () => {});
  const unregister = registerThreadSender(turn.thread.channel, sent);
  const end = () => { unregister(); app.db.close(); };
  return { app, runId, thread: turn.thread, ctx, sent, end };
}

it("does not post for wake, handoff, or watched messages, or outside a running ask", async () => {
  const { app, runId, ctx, sent, end } = await waiting();
  try {
    for (const input of [{ wake: {} }, { handoff: { kind: "code" } }, { listen: true }]) {
      run(app.db, "update runs set input = json_patch(input, ?) where id = ?", JSON.stringify(input), runId);
      setRunOutput(app, runId, { personalTurn: false });
      expect((await callTool(ctx, "say", { text: "查了一半" })).text).toContain("不能发中途消息");
    }
    setRunOutput(app, runId, { personalTurn: true });
    run(app.db, "update runs set kind = 'wake' where id = ?", runId);
    expect((await callTool(ctx, "say", { text: "查了一半" })).text).toContain("不能发中途消息");
    run(app.db, "update runs set kind = 'ask', status = 'done' where id = ?", runId);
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
    expect(getRun(app, runId).output.said).toBeUndefined();
    expect(all(app.db, "select tool from shadow_writes where run_id = ?", runId)).toEqual([{ tool: "say" }, { tool: "say" }]);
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
    expect((await speak("查".repeat(1501))).isError).toBe(true);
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
    expect(getRun(app, runId).output.said).toEqual({ count: 8, lastAt: stamp(start + 7 * 20_000) });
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
    run(app.db, "update runs set started_at = ? where id = ?", stamp(Date.now() - SAY_FIRST_MS), runId);
    const result = () => callTool(ctx, "list_spaces", {});
    expect((await callTool({ ...ctx, tools: new Set(["list_spaces"]) }, "list_spaces", {})).text).not.toContain(REMINDER);
    let acknowledge!: (result: "unsupported") => void;
    const ack = new Promise<"unsupported">(resolve => { acknowledge = resolve; });
    const steer = vi.fn(() => ack);
    const injecting = injectSayNudge(app, runId, steer);
    expect(steer.mock.calls).toEqual([[expect.stringContaining("已经进行了 4 分钟")]]);
    expect(await injectSayNudge(app, runId, steer)).toBe(false);
    expect((await result()).text).not.toContain(REMINDER);
    expect(getRun(app, runId).output.sayNudgedAt).toBeUndefined();
    acknowledge("unsupported");
    expect(await injecting).toBe(false);
    expect(getRun(app, runId).output.sayNudgedAt).toBeUndefined();
    const appended = await result();
    expect(appended.text).toContain(REMINDER);
    expect(appended.text).toContain("dispatch_work");
    expect(getRun(app, runId).output.sayNudgedAt).toEqual(expect.any(String));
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
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_THREAD_GATE: gate, FAKE_STEER: "1" } }] },
    sessions: { mergeMs: 0 },
  }));
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  try {
    app.config.webUrl = "https://omem.example.test/";
    const doc = upsertSource(app, { spaceId: "personal", kind: "doc", uri: "work/refund-guide", title: "退款说明", text: "申请后需确认" });
    const text = `已核对[退款说明](src:${doc.id}#L1)，接下来核对记录。`;
    app.config.agents.profiles[0].env.FAKE_THREAD_SAY = text;
    const replies: { path: { message_id: string }; data: { content: string; reply_in_thread: boolean } }[] = [];
    await setupLarkBot(app, "main", {
      request: async () => ({ bot: { open_id: "ou_bot", app_name: "小助手" } }),
      im: { message: { reply: async (payload: typeof replies[number]) => {
        replies.push(payload);
        return { code: 0, data: { message_id: `om_sent_${replies.length}` } };
      } } },
    });
    const turn = await receive(app, { channel: "lark", chatId: "oc_refund", topicId: "omt_refund", isGroup: true, externalMessageId: "om_question", text: "核对退款规则" });
    const runId = turn.runId!;
    await expect.poll(() => replies.length, { timeout: 12_000 }).toBe(1);
    const messages = () => conversationMessages(app, turn.thread.id);
    const interim = messages().find(m => (m.meta as { interim?: boolean }).interim === true)!;
    expect(getRun(app, runId).status).toBe("running");
    expect(interim).toMatchObject({ role: "assistant", text, runId: null, meta: { runId, interim: true, replyTo: [turn.messageId], larkMessageId: "om_sent_1" } });
    expect(replies[0]).toMatchObject({ path: { message_id: "om_question" }, data: { reply_in_thread: true } });
    expect(replies[0].data.content).toContain("https://omem.example.test/#/share/");
    expect(replies[0].data.content).not.toContain(`src:${doc.id}`);
    expect(one(app.db, "select purpose, run_id from lark_sent where message_id = 'om_sent_1'")).toEqual({ purpose: "progress", run_id: null });
    expect(one(app.db, "select 1 from reply_outcomes where run_id = ?", runId)).toBeUndefined();
    expect(retryChannelReply(app, runId)).toBe(false);
    const later = stamp(Date.now() + 1000);
    expect(coldContext(app, turn.thread, { ...interim, role: "user", createdAt: later }, [], true)).toContain("助理（中途消息）");
    // The session that said it is not told its own words again when nobody else spoke.
    expect(sinceLastTurn(app, turn.thread.id, "owner", { state: {}, lastUsedAt: stamp(Date.now() - 60_000) }, later)).toBe("");
    await expect.poll(() => runEvents(app, runId).some(e => e.type === "status" && (e.data as { text?: string }).text === `中途回复：${text.slice(0, 80)}`)).toBe(true);

    const old = stamp(Date.now() - SAY_AGAIN_MS - 10_000);
    run(app.db, "update runs set started_at = ? where id = ?", old, runId);
    setRunOutput(app, runId, { said: { count: 1, lastAt: old } });
    await nudgeLiveTurns(app);
    expect(getRun(app, runId).output.sayNudgedAt).toEqual(expect.any(String));
    const ctx: ToolContext = { app, runId, actor: "agent", spaceId: "personal", spaces: null, tools: null };
    expect((await callTool(ctx, "list_spaces", {})).text).not.toContain(REMINDER);

    writeFileSync(gate, "");
    const done = await waitForRun(app, runId);
    expect(done.status, done.error ?? "").toBe("done");
    const answer = String(done.output.answer);
    expect(JSON.parse(answer).msgs).toEqual(["核对退款规则"]);
    const final = messages().find(m => m.role === "assistant" && m.runId === runId)!;
    expect(final.text).toBe(answer);
    expect(retryChannelReply(app, runId, { replyTo: "om_question", inThread: true })).toBe(true);
    expect(one(app.db, "select key from kv where key glob 'recovered-reply:*'")).toEqual({ key: `recovered-reply:${final.id}` });
    await flushRecoveredReplies(app);
    expect(replies).toHaveLength(2);
    expect(replies[1].data.content).toContain("核对退款规则");
    expect(replies[1].data.content).not.toContain("已核对");
    expect(one(app.db, "select purpose, run_id from lark_sent where message_id = 'om_sent_2'")).toEqual({ purpose: "answer", run_id: runId });
    expect(messages().find(m => m.id === interim.id)?.runId).toBeNull();
  } finally {
    releaseAll();
    setLarkBotClient("main", null);
    await server.close();
  }
}, 25_000);
