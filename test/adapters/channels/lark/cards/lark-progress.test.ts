import { deliverAnswer } from "../../../../../src/adapters/channels/lark/messages/answer.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { cotEvent, finishCot, setCotSdk } from "../../../../../src/adapters/channels/lark/cards/lark-cot.ts";
import { getRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { sayCard, setTurnCard, startProgress, startReplyProgress, turnCard } from "../../../../../src/adapters/channels/lark/cards/lark-progress.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { rested, testApp, until } from "../../../../helpers.ts";
import { run } from "../../../../../src/core/db.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let replies: any[];
let patches: any[];
let removed: number;
let reply: () => Promise<any>;
let reaction: () => Promise<any>;
const at = { chatId: "oc_test", messageId: "om_question", inThread: true };
async function task(status = "running") {
  const r = await createRun(app, { userId: "owner", kind: "ask", title: "问题", input: {} });
  await run(app.db, "update runs set status=? where id=?", status, r.id);
  return r.id;
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  app = await testApp(); replies = []; patches = []; removed = 0;
  reply = async () => ({ code: 0, data: { message_id: "om_progress" } });
  reaction = async () => ({ code: 0, data: { reaction_id: "reaction" } });
  setLarkClient({ im: {
    message: { reply: async (args: any) => { replies.push(args); return reply(); }, patch: async (args: any) => { patches.push(args); return { code: 0 }; } },
    messageReaction: { create: () => reaction(), delete: async () => { removed++; return { code: 0 }; } },
  } });
});
afterEach(() => {
  setCotSdk(null); setLarkClient(null);
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); app.db.close();
});

it("waits for a late fallback card and reaction before settling the answer", async () => {
  let releaseCard!: () => void;
  let releaseReaction!: () => void;
  reply = async () => { await new Promise<void>((resolve) => { releaseCard = resolve; }); return { code: 0, data: { message_id: "om_progress" } }; };
  reaction = async () => { await new Promise<void>((resolve) => { releaseReaction = resolve; }); return { code: 0, data: { reaction_id: "reaction" } }; };
  const p = await startReplyProgress(app, at, await task());
  let settled = false;
  const note = "id r_test · codex · gpt-x · low";
  const closing = p.close().then(card => { settled = true; return card; });
  await until(() => typeof releaseCard === "function" && typeof releaseReaction === "function");
  expect(settled).toBe(false);
  reaction = async () => ({ code: 0, data: { reaction_id: "done" } });
  releaseReaction(); releaseCard();
  const card = await closing;
  await card!.finish("最终答案", note);
  expect(replies).toHaveLength(1);
  expect(replies[0].data.content).toContain("id r");
  expect(patches[0].data.content).toContain("最终答案");
  expect(patches[0].data.content).toContain(note);
  expect(removed).toBe(1);
  expect(app.events.listenerCount("event")).toBe(0);
});

it("does not call a pending first bubble unavailable after fifteen seconds", async () => {
  let release!: () => void;
  setCotSdk({ request: async (req) => {
    if (req.method === "POST") {
      await new Promise<void>(ok => { release = ok; });
      return { code: 0, data: { cot_id: "cot_slow", message_id: "om_native" } };
    }
    return { code: 0 };
  } });
  const id = await task();
  const p = await startReplyProgress(app, at, id);
  await vi.advanceTimersByTimeAsync(16_000);
  await until(() => release);
  expect(replies).toHaveLength(0);
  release();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(replies).toHaveLength(0);
  finishCot(app, id, true);
  await vi.advanceTimersByTimeAsync(1000);
  await rested();
  expect(await p.close()).toBeNull();
});

it("shows no fallback for a healthy bubble and clears its delayed work on close", async () => {
  setCotSdk({ request: async (req) => req.method === "POST" ? { code: 0, data: { cot_id: "cot_progress", message_id: "om_native" } } : { code: 0 } });
  const id = await task();
  const p = await startReplyProgress(app, at, id);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(replies).toHaveLength(0);
  finishCot(app, id, true);
  await vi.advanceTimersByTimeAsync(1000);
  await rested();
  expect(await p.close()).toBeNull();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(replies).toHaveLength(0);
  expect(removed).toBe(1);
  expect(app.events.listenerCount("event")).toBe(0);
});

it("falls back once if the native bubble fails after its first successful upload", async () => {
  let failed = false;
  setCotSdk({ request: async (req) => {
    if (req.method === "POST") return { code: 0, data: { cot_id: "cot_late", message_id: "om_native" } };
    if (failed && req.method === "PUT") throw new Error("socket hang up");
    return { code: 0 };
  } });
  const id = await task();
  const p = await startReplyProgress(app, at, id);
  await vi.advanceTimersByTimeAsync(16_000);
  await rested();
  failed = true;
  cotEvent(app, id, { type: "thought-delta", data: { text: "PRIVATE_REASONING" } });
  await vi.advanceTimersByTimeAsync(1000);
  await rested();
  await vi.advanceTimersByTimeAsync(29_000);
  await until(() => replies.length);
  expect(replies).toHaveLength(1);
  expect(replies[0].data.content).not.toContain("PRIVATE_REASONING");
  await (await p.close())!.fail("实际任务失败");
  expect(patches[0].data.content).toContain("实际任务失败");
});

it("never starts presentation for a queued turn closed before it runs", async () => {
  const id = await task("queued");
  const p = await startReplyProgress(app, at, id);
  expect(await p.close()).toBeNull();
  await app.emit({ type: "run", runId: id, status: "running" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(replies).toHaveLength(0);
  expect(app.events.listenerCount("event")).toBe(0);
});

it("keeps one card per turn: the fallback status card reuses the card the turn already spoke on, and the answer clears it", async () => {
  const id = await task();
  await setTurnCard(app, id, "om_said");
  const p = await startProgress(app, at, id, false);
  expect(p.messageId).toBe("om_said");
  expect(replies).toHaveLength(0);
  await p.finish("最终答案");
  expect(patches[0].path.message_id).toBe("om_said");
  expect(patches[0].data.content).toContain("最终答案");
  expect(await turnCard(app, id)).toBeNull();

  const other = await task();
  const fresh = await startProgress(app, at, other, false);
  expect(fresh.messageId).toBe("om_progress");
  expect((await getRun(app, other)).output.larkTurnCard).toBe("om_progress");
});

it("posts the answer as a reply when the card can no longer be updated", async () => {
  setLarkClient({ im: {
    message: { reply: async (args: any) => { replies.push(args); return { code: 0, data: { message_id: "om_answer" } }; }, patch: async () => { throw new Error("message has been deleted"); } },
    messageReaction: { create: () => reaction(), delete: async () => ({ code: 0 }) },
  } });
  expect(await deliverAnswer(app, { replyTo: at.messageId, inThread: at.inThread, runId: await task() }, "om_said", "最终答案", "id r_test")).toBe("om_answer");
  expect(replies).toHaveLength(1);
  expect(replies[0].path.message_id).toBe("om_question");
  expect(replies[0].data.content).toContain("最终答案");
});

it("shows what a turn said oldest first with its time, and drops the oldest lines when they outgrow one card", () => {
  const text = (card: Record<string, unknown>) => JSON.stringify(card);
  const short = text(sayCard([{ at: "2026-03-02T06:05:00Z", markdown: "已核对规则" }, { at: "2026-03-02T06:12:00Z", markdown: "有 3 笔对不上" }], "Asia/Shanghai"));
  expect(short.indexOf("**14:05** 已核对规则")).toBeGreaterThan(-1);
  expect(short.indexOf("**14:12** 有 3 笔对不上")).toBeGreaterThan(short.indexOf("**14:05**"));
  expect(short).toContain("做完后这里换成最终回答");
  const long = text(sayCard(Array.from({ length: 8 }, (_, i) => ({ at: "2026-03-02T06:05:00Z", markdown: `第 ${i + 1} 条` + "查".repeat(3000) })), "Asia/Shanghai"));
  expect(long).toContain("更早的 3 条已省略");
  expect(long).not.toContain("第 3 条");
  expect(long).toContain("第 8 条");
});
