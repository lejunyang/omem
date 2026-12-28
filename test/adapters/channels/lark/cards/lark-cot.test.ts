import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { run } from "../../../../../src/core/db.ts";
import { createRun, getRun } from "../../../../../src/kernel/agent/run/runs.ts";
import * as liveCot from "../../../../../src/adapters/channels/lark/cards/lark-cot.ts";
import { testApp, rested } from "../../../../helpers.ts";

type Request = { method: string; url: string; data?: any; params?: any };
type Event = { event_type: string; content: string };
const app = {} as App;
let cot: typeof import("../../../../../src/adapters/channels/lark/cards/lark-cot.ts");
let requests: Request[];
let respond: (r: Request) => Promise<any>;
let info: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
const accepted = (r: Request) => r.method === "POST" && !r.url.includes("/complete/")
  ? { code: 0, data: { cot_id: "cot_test", message_id: "om_test" } } : { code: 0 };
const events = (): Event[] => requests.flatMap((r) => r.data?.events ?? []);
const types = () => events().map((e) => e.event_type);
const text = () => events().filter((e) => e.event_type === "REASONING_MESSAGE_CONTENT").map((e) => JSON.parse(e.content).delta).join("");
function holdNextPut() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  respond = async (r) => {
    if (r.method === "PUT" && first) { first = false; await held; }
    return accepted(r);
  };
  return release;
}
async function start(title = "开始") {
  expect(await cot.startCot(app, "run_test", { chatId: "oc_test", title })).toBe(true);
}
const delta = (value: string) => cot.cotEvent(app, "run_test", { type: "text-delta", data: { text: value } });
const tool = (status: string) => cot.cotEvent(app, "run_test", { type: "tool", data: { id: "tool_test", kind: "read", input: "PRIVATE_ARGS", status } });
function expectClosed() {
  const open = new Set<string>();
  for (const e of events()) {
    const data = JSON.parse(e.content);
    if (e.event_type === "REASONING_MESSAGE_START") {
      expect(open.has(data.messageId)).toBe(false);
      open.add(data.messageId);
    }
    if (e.event_type === "REASONING_MESSAGE_CONTENT") expect(open.has(data.messageId)).toBe(true);
    if (e.event_type === "REASONING_MESSAGE_END") expect(open.delete(data.messageId)).toBe(true);
    if (e.event_type === "RUN_FINISHED") expect(open.size).toBe(0);
  }
  expect(open.size).toBe(0);
  expect(types().filter((t) => t === "RUN_FINISHED")).toHaveLength(1);
}
const logs = () => [...info.mock.calls, ...warn.mock.calls].map(([line]) => JSON.parse(String(line).split("lark-cot ")[1]));

const sdk = { request: async (r: Request) => { requests.push(structuredClone(r)); return respond(r); } };
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  info = vi.spyOn(console, "info").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  requests = [];
  respond = async (r) => accepted(r);
  cot = await import("../../../../../src/adapters/channels/lark/cards/lark-cot.ts");
  cot.setCotSdk(sdk);
});
afterEach(() => {
  cot.setCotSdk(null);
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("drains text arriving during an upload without needing another input event", async () => {
  const release = holdNextPut();
  await start();
  await vi.advanceTimersByTimeAsync(300);
  delta("末尾文字");
  release();
  await vi.advanceTimersByTimeAsync(700);
  expect(text()).toBe("开始\n\n末尾文字");
  expect(types()).not.toContain("RUN_FINISHED");
  cot.finishCot(app, "run_test", true);
  await vi.advanceTimersByTimeAsync(700);
  expectClosed();
});

it("flushes the final delta and closes its reasoning node before finishing an in-flight upload", async () => {
  const release = holdNextPut();
  await start();
  await vi.advanceTimersByTimeAsync(300);
  delta("最后一段");
  cot.finishCot(app, "run_test", true);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(text()).toBe("开始\n\n最后一段");
  expectClosed();
  const count = requests.length;
  cot.finishCot(app, "run_test", true);
  delta("已结束后的迟到事件");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(requests).toHaveLength(count);
  expect(cot.hasCot("run_test")).toBe(false);
});

it("opens a new reasoning node for text arriving while the prior node's END is uploading", async () => {
  const release = holdNextPut();
  await start();
  cot.finishCot(app, "run_test", true);
  await vi.advanceTimersByTimeAsync(300);
  delta("迟到的正文");
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(text()).toBe("开始\n\n迟到的正文");
  expectClosed();
});

it("drains new tools and their results before the terminal event", async () => {
  const release = holdNextPut();
  await start();
  await vi.advanceTimersByTimeAsync(300);
  tool("running");
  cot.finishCot(app, "run_test", true);
  tool("completed");
  release();
  await vi.advanceTimersByTimeAsync(0);
  expectClosed();
  expect(types().indexOf("TOOL_CALL_START")).toBeLessThan(types().indexOf("TOOL_CALL_END"));
  expect(types().indexOf("TOOL_CALL_RESULT")).toBeLessThan(types().indexOf("RUN_FINISHED"));
});

it("waits for a late tool result and clears the fallback after completion", async () => {
  await start(); tool("running"); cot.finishCot(app, "run_test", true);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(types()).not.toContain("RUN_FINISHED");
  tool("done");
  await vi.advanceTimersByTimeAsync(700);
  expectClosed();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(logs().some((l) => l.action === "settle-timeout")).toBe(false);
});

it("规则启动失败时不补发只有标题的气泡，已有进展则照常收尾", async () => {
  const at = { chatId: "oc_test", title: "处理这条消息", skipEmptyFailure: true };
  await cot.startCot(app, "run_test", at);
  cot.finishCot(app, "run_test", false);
  await vi.advanceTimersByTimeAsync(700);
  expect(requests).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(cot.hasCot("run_test")).toBe(false);

  await cot.startCot(app, "run_test", at);
  delta("读取材料");
  cot.finishCot(app, "run_test", false);
  await vi.advanceTimersByTimeAsync(700);
  expect(text()).toContain("读取材料");
  expect(requests.filter(r => r.url.includes("/complete/"))).toHaveLength(1);
});

it("preserves a failed turn across repeated finish calls and completes it once", async () => {
  await start();
  cot.finishCot(app, "run_test", false);
  cot.finishCot(app, "run_test", true);
  await vi.advanceTimersByTimeAsync(700);
  expect(types()).toContain("REASONING_MESSAGE_END");
  expect(types()).toContain("REASONING_END");
  expect(types()).not.toContain("RUN_FINISHED");
  expect(requests.filter((r) => r.url.includes("/complete/"))).toHaveLength(1);
  expect(logs()).toContainEqual(expect.objectContaining({ action: "settled", outcome: "error" }));
  const count = requests.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(requests).toHaveLength(count);
});

it("ends a missing tool result after 30 seconds without renewing the deadline", async () => {
  await start(); tool("running"); cot.finishCot(app, "run_test", true);
  await vi.advanceTimersByTimeAsync(20_000);
  cot.finishCot(app, "run_test", true);
  await vi.advanceTimersByTimeAsync(9999);
  expect(types()).not.toContain("RUN_FINISHED");
  await vi.advanceTimersByTimeAsync(2);
  expectClosed();
  const result = events().find((e) => e.event_type === "TOOL_CALL_RESULT")!;
  expect(JSON.parse(JSON.parse(result.content).content).code).toBe("未收到工具完成事件");
  expect(logs()).toContainEqual(expect.objectContaining({ action: "settle-timeout", missingTools: 1 }));
  const count = requests.length;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(requests).toHaveLength(count);
});

it("keeps long content and multi-batch uploads ordered while finish arrives", async () => {
  const release = holdNextPut();
  await start("");
  delta("文".repeat(60_000));
  await vi.advanceTimersByTimeAsync(300);
  delta("结尾"); cot.finishCot(app, "run_test", true);
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(text()).toBe("文".repeat(60_000) + "结尾");
  expectClosed();
  expect(requests.filter((r) => r.method === "PUT").every((r) => r.data.events.length <= 50)).toBe(true);
  expect(events().filter((e) => e.event_type === "REASONING_MESSAGE_CONTENT").every((e) => JSON.parse(e.content).delta.length <= 1000)).toBe(true);
});

it.each(["create", "append", "finish", "complete"])("records %s failures with correlation and no payload", async (phase) => {
  respond = async (r) => {
    const current = r.url.includes("/complete/") ? "complete" : r.method === "POST" ? "create" : r.data.events.some((e: Event) => e.event_type === "REASONING_END") ? "finish" : "append";
    if (current === phase) throw Object.assign(new Error("PRIVATE_BODY"), { response: { status: 400, data: { code: 41050, msg: "invalid event[2] PRIVATE_BODY", log_id: "TEST_TRACE" } }, config: { headers: { Authorization: "PRIVATE_TOKEN" } } });
    return accepted(r);
  };
  await start("PRIVATE_REASONING"); tool("done"); cot.finishCot(app, "run_test", phase !== "complete");
  await vi.advanceTimersByTimeAsync(700);
  const records = logs();
  expect(records).toContainEqual(expect.objectContaining({ action: "rejected", phase, runId: "run_test", requestSeq: expect.any(Number), httpStatus: 400, code: 41050, logId: "TEST_TRACE", reason: "invalid-data", eventIndex: "2" }));
  if (phase !== "create") expect(records).toContainEqual(expect.objectContaining({ action: "rejected", cotId: "cot_test", messageId: "om_test" }));
  expect(JSON.stringify(records)).not.toMatch(/PRIVATE_|oc_test/);
  expect(await cot.startCot(app, "run_next", { chatId: "oc_test" })).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(cot.hasCot("run_test")).toBe(false);
});

it("recognizes business-response content limits and logs cleanup failures separately", async () => {
  respond = async (r) => {
    if (r.method === "PUT") return { code: 41050, msg: "event[3] content too long PRIVATE_BODY", log_id: "TEST_LIMIT" };
    if (r.method === "DELETE") throw Object.assign(new Error("timeout PRIVATE_BODY"), { code: "ETIMEDOUT" });
    return accepted(r);
  };
  await start();
  await vi.advanceTimersByTimeAsync(300);
  expect(logs()).toContainEqual(expect.objectContaining({ action: "rejected", phase: "append", reason: "content-too-long", logId: "TEST_LIMIT", eventIndex: "3", eventTypes: expect.any(Array), contentBytes: expect.any(Array) }));
  expect(logs()).toContainEqual(expect.objectContaining({ action: "rejected", phase: "cleanup", code: "ETIMEDOUT" }));
  expect(logs()).toContainEqual(expect.objectContaining({ action: "disabled", reason: "content-too-long", cooldownMs: 0 }));
  expect(JSON.stringify(logs())).not.toContain("PRIVATE_");
  expect(await cot.startCot(app, "run_next", { chatId: "oc_test" })).toBe(true);
});

it("recalls a broken bubble without reporting task failure or cooling down the next turn", async () => {
  // 真库用例让气泡、run 和 testApp 共用 resetModules 之前登记的数据库引擎。
  cot = liveCot;
  cot.setCotSdk(sdk);
  const real = await testApp();
  const r = await createRun(real, { userId: "owner", kind: "agent", title: "处理消息", input: {} });
  await run(real.db, "update runs set status='running' where id=?", r.id);
  respond = async (req) => {
    if (req.method === "PUT") throw Object.assign(new Error("timeout"), { code: "ECONNABORTED" });
    return accepted(req);
  };
  await cot.startCot(real, r.id, { chatId: "oc_test", title: "处理消息" });
  await vi.advanceTimersByTimeAsync(300);
  await rested();
  expect(requests.some((req) => req.method === "DELETE" && req.url.endsWith("/messages/om_test"))).toBe(true);
  expect(requests.some((req) => req.url.includes("/complete/"))).toBe(false);
  expect(await getRun(real, r.id)).toMatchObject({ status: "running", error: null, output: { thinkingDelivery: { status: "failed", reason: "timeout" } } });
  const next = r.id + "-next";
  expect(await cot.startCot(real, next, { chatId: "oc_test" })).toBe(true);
  await cot.endCot(real, next, { ok: true, quiet: true });
  real.db.close();
});

it("goes on past a slow update of a bubble that works, and gives it up after three in a row", async () => {
  let failing = 0;
  respond = async (r) => {
    if (r.method === "PUT" && failing > 0) { failing--; throw Object.assign(new Error("timeout of 15000ms exceeded"), { code: "ECONNABORTED" }); }
    return accepted(r);
  };
  await start();
  await vi.advanceTimersByTimeAsync(300);
  failing = 1;
  delta("第二段");
  await vi.advanceTimersByTimeAsync(700);
  delta("第三段");
  cot.finishCot(app, "run_test", true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(requests.some((r) => r.method === "DELETE")).toBe(false);
  expect(types()).toContain("RUN_FINISHED");
  expect(logs()).toContainEqual(expect.objectContaining({ action: "timeout-assumed-applied", timeouts: 1 }));

  requests = [];
  expect(await cot.startCot(app, "run_slow", { chatId: "oc_test", title: "开始" })).toBe(true);
  await vi.advanceTimersByTimeAsync(300);
  failing = 3;
  for (const s of ["一", "二", "三"]) {
    cot.cotEvent(app, "run_slow", { type: "text-delta", data: { text: s } });
    await vi.advanceTimersByTimeAsync(700);
  }
  expect(requests.some((r) => r.method === "DELETE" && r.url.endsWith("/messages/om_test"))).toBe(true);
});

it("sends an update again after a dropped connection instead of recalling a bubble that works", async () => {
  let failing = 0;
  respond = async (r) => {
    if (r.method === "PUT" && failing > 0) { failing--; throw Object.assign(new Error("Client network socket disconnected before secure TLS connection was established"), { code: "ECONNRESET" }); }
    return accepted(r);
  };
  await start();
  await vi.advanceTimersByTimeAsync(300);
  failing = 1;
  delta("第二段");
  await vi.advanceTimersByTimeAsync(700);
  await vi.advanceTimersByTimeAsync(1_000);
  cot.finishCot(app, "run_test", true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(requests.some((r) => r.method === "DELETE")).toBe(false);
  expect(text()).toContain("第二段");
  expect(types()).toContain("RUN_FINISHED");
  expect(logs()).toContainEqual(expect.objectContaining({ action: "retry", attempt: 1, code: "ECONNRESET" }));

  // A connection that stays down: given up after the retries, recalled as before.
  requests = [];
  expect(await cot.startCot(app, "run_down", { chatId: "oc_test", title: "开始" })).toBe(true);
  await vi.advanceTimersByTimeAsync(300);
  failing = 3;
  cot.cotEvent(app, "run_down", { type: "text-delta", data: { text: "断了" } });
  await vi.advanceTimersByTimeAsync(700 + 1_000 + 3_000);
  expect(requests.some((r) => r.method === "DELETE" && r.url.endsWith("/messages/om_test"))).toBe(true);
});

it("limits an authority cooldown to the affected chat", async () => {
  respond = async () => ({ code: 41050, msg: "no user authority error" });
  await start();
  await vi.advanceTimersByTimeAsync(300);
  expect(await cot.startCot(app, "same", { chatId: "oc_test" })).toBe(false);
  expect(await cot.startCot(app, "other", { chatId: "oc_other" })).toBe(true);
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(await cot.startCot(app, "after", { chatId: "oc_test" })).toBe(true);
});

it("a deferred bubble that ends quiet is never created", async () => {
  expect(await cot.startCot(app, "run_test", { chatId: "oc_test", title: "复查", defer: true })).toBe(true);
  delta("看了最新窗口，没有变化");
  tool("completed");
  await vi.advanceTimersByTimeAsync(5000);
  expect(requests).toHaveLength(0);
  await cot.endCot(app, "run_test", { ok: true, quiet: true });
  expect(requests).toHaveLength(0);
  expect(logs().map((l) => l.action)).toContain("discarded");
});

it("a deferred bubble with something to say is sent whole and settled before endCot returns", async () => {
  expect(await cot.startCot(app, "run_test", { chatId: "oc_test", title: "复查", defer: true })).toBe(true);
  delta("错误率回升");
  tool("completed");
  await vi.advanceTimersByTimeAsync(5000);
  expect(requests).toHaveLength(0);
  const ended = cot.endCot(app, "run_test", { ok: true });
  await vi.advanceTimersByTimeAsync(1000);
  await ended;
  expect(requests[0].method).toBe("POST");
  expect(text()).toContain("错误率回升");
  expectClosed();
});

it("a live bubble whose turn ends quiet is recalled", async () => {
  await start();
  delta("查看中");
  await vi.advanceTimersByTimeAsync(1000);
  expect(types()).toContain("RUN_STARTED");
  cot.finishCot(app, "run_test", true, true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(requests.at(-1)).toMatchObject({ method: "DELETE", url: "/open-apis/im/v1/messages/om_test" });
  // Ended before the recall: Feishu showed a recalled, unfinished bubble as still working.
  expect(requests.at(-2)).toMatchObject({ method: "POST", url: "/open-apis/im/v1/message_cot/complete/cot_test" });
  expect(types()).not.toContain("RUN_FINISHED");
});

it("a bubble a restart left open is ended on the next start", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec("create table kv (key text primary key, value text not null); create table runs (id text primary key, status text, quiet integer, output text)");
  const withDb = { db } as unknown as App;
  expect(await cot.startCot(withDb, "run_left", { chatId: "oc_test", title: "开始" })).toBe(true);
  cot.cotEvent(withDb, "run_left", { type: "text-delta", data: { text: "查看中" } });
  await vi.advanceTimersByTimeAsync(1000);
  expect(JSON.parse(String((db.prepare("select value from kv where key = 'lark_cot_open'").get() as { value: string }).value))).toHaveProperty("run_left");
  // A new process: the turn's state is gone, the record is not.
  vi.resetModules();
  const next = await import("../../../../../src/adapters/channels/lark/cards/lark-cot.ts");
  next.setCotSdk({ request: async (r) => { requests.push(structuredClone(r)); return accepted(r); } });
  requests = [];
  await next.closeStaleBubbles(withDb);
  expect(requests).toEqual([expect.objectContaining({ method: "POST", url: "/open-apis/im/v1/message_cot/complete/cot_test", params: { message_id: "om_test", reason: "error" } })]);
  expect(db.prepare("select value from kv where key = 'lark_cot_open'").get()).toBeUndefined();
  next.setCotSdk(null);
});

it("a bubble that ended normally leaves nothing for the next start", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec("create table kv (key text primary key, value text not null); create table runs (id text primary key, status text, quiet integer, output text)");
  const withDb = { db } as unknown as App;
  expect(await cot.startCot(withDb, "run_ok", { chatId: "oc_test", title: "开始" })).toBe(true);
  cot.cotEvent(withDb, "run_ok", { type: "text-delta", data: { text: "查看中" } });
  await vi.advanceTimersByTimeAsync(1000);
  cot.finishCot(withDb, "run_ok", true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(db.prepare("select value from kv where key = 'lark_cot_open'").get()).toBeUndefined();
});

async function restartDb() {
  const { DatabaseSync } = await import("node:sqlite");
  const { EventEmitter } = await import("node:events");
  const db = new DatabaseSync(":memory:");
  db.exec("create table kv (key text primary key, value text not null); create table runs (id text primary key, status text, quiet integer, output text)");
  return { db, events: new EventEmitter() } as unknown as App & { db: import("node:sqlite").DatabaseSync; events: import("node:events").EventEmitter };
}
async function nextProcess() {
  vi.resetModules();
  const next = await import("../../../../../src/adapters/channels/lark/cards/lark-cot.ts");
  next.setCotSdk({ request: async (r) => { requests.push(structuredClone(r)); return accepted(r); } });
  requests = [];
  return next;
}

it("a run that survives the restart goes on in its bubble instead of being shown as failed", async () => {
  const withDb = await restartDb();
  withDb.db.prepare("insert into runs values ('run_on', 'running', 0, '{}')").run();
  expect(await cot.startCot(withDb, "run_on", { chatId: "oc_test", title: "开始" })).toBe(true);
  cot.cotEvent(withDb, "run_on", { type: "text-delta", data: { text: "查看中" } });
  cot.cotEvent(withDb, "run_on", { type: "tool", data: { id: "tool_left", kind: "read", status: "in_progress" } });
  await vi.advanceTimersByTimeAsync(1000);
  const rec = JSON.parse(String((withDb.db.prepare("select value from kv where key = 'lark_cot_open'").get() as { value: string }).value)).run_on;
  expect(rec).toMatchObject({ tools: ["tool_left"], next: 2 });
  const before = new Set(events().filter((e) => e.event_type === "REASONING_MESSAGE_START").map((e) => JSON.parse(e.content).messageId));

  const next = await nextProcess();
  await next.closeStaleBubbles(withDb);
  await vi.advanceTimersByTimeAsync(1000);
  expect(requests.some((r) => r.url.includes("/complete/"))).toBe(false);
  expect(text()).toContain("重启");
  expect(types()).not.toContain("REASONING_START");
  // The process goes on: the old tool row settles, new nodes never reuse an old id.
  await withDb.events.emit("event", { type: "run-event", runId: "run_on", event: { type: "tool", data: { id: "tool_left", status: "completed" } } });
  await withDb.events.emit("event", { type: "run-event", runId: "run_on", event: { type: "text-delta", data: { text: "接着写" } } });
  await vi.advanceTimersByTimeAsync(1000);
  expect(types().filter((t) => t === "TOOL_CALL_START")).toHaveLength(0);
  expect(types()).toContain("TOOL_CALL_END");
  for (const e of events().filter((e) => e.event_type === "REASONING_MESSAGE_START")) expect(before.has(JSON.parse(e.content).messageId)).toBe(false);
  withDb.db.prepare("update runs set status = 'done' where id = 'run_on'").run();
  await withDb.events.emit("event", { type: "run", runId: "run_on", status: "done" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(types()).toContain("RUN_FINISHED");
  expect(requests.some((r) => r.url.includes("/complete/"))).toBe(false);
  expect(withDb.db.prepare("select value from kv where key = 'lark_cot_open'").get()).toBeUndefined();
  next.setCotSdk(null);
});

it("the turn's own progress claims a bubble taken over after a restart", async () => {
  const withDb = await restartDb();
  withDb.db.prepare("insert into runs values ('run_claim', 'running', 0, '{}')").run();
  expect(await cot.startCot(withDb, "run_claim", { chatId: "oc_test", title: "开始" })).toBe(true);
  cot.cotEvent(withDb, "run_claim", { type: "text-delta", data: { text: "查看中" } });
  await vi.advanceTimersByTimeAsync(1000);

  const next = await nextProcess();
  // Before the start-up sweep: the bubble left open is reused, not a second one created.
  expect(await next.startCot(withDb, "run_claim", { chatId: "oc_test", title: "开始" })).toBe(true);
  await next.closeStaleBubbles(withDb);
  await vi.advanceTimersByTimeAsync(1000);
  expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);
  // Claimed: the shared listener leaves its events to the claimer.
  await withDb.events.emit("event", { type: "run-event", runId: "run_claim", event: { type: "text-delta", data: { text: "不该重复" } } });
  next.cotEvent(withDb, "run_claim", { type: "text-delta", data: { text: "接着写" } });
  await vi.advanceTimersByTimeAsync(1000);
  expect(text()).not.toContain("不该重复");
  expect(text()).toContain("接着写");
  next.setCotSdk(null);
});

it("a run that ended while omem was away gets its bubble finished the way it ended", async () => {
  const withDb = await restartDb();
  withDb.db.prepare("insert into runs values ('run_ended', 'done', 0, '{}')").run();
  expect(await cot.startCot(withDb, "run_ended", { chatId: "oc_test", title: "开始" })).toBe(true);
  cot.cotEvent(withDb, "run_ended", { type: "text-delta", data: { text: "查看中" } });
  cot.cotEvent(withDb, "run_ended", { type: "tool", data: { id: "tool_left", kind: "read", status: "in_progress" } });
  cot.cotEvent(withDb, "run_ended", { type: "text-delta", data: { text: "还在想" } });
  await vi.advanceTimersByTimeAsync(1000);
  const node = JSON.parse(String((withDb.db.prepare("select value from kv where key = 'lark_cot_open'").get() as { value: string }).value)).run_ended.node;
  expect(node).toBeTruthy();

  const next = await nextProcess();
  await next.closeStaleBubbles(withDb);
  await vi.advanceTimersByTimeAsync(1000);
  expect(types()).toEqual(["REASONING_MESSAGE_END", "TOOL_CALL_END", "TOOL_CALL_RESULT", "REASONING_END", "RUN_FINISHED"]);
  expect(JSON.parse(events()[0].content).messageId).toBe(node);
  expect(requests.some((r) => r.url.includes("/complete/"))).toBe(false);
  expect(withDb.db.prepare("select value from kv where key = 'lark_cot_open'").get()).toBeUndefined();
  next.setCotSdk(null);
});

it("recalls the correct bubble even if its creation is still in flight", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  respond = async (request) => {
    if (request.method === "POST" && !request.url.includes("/complete/")) await held;
    return accepted(request);
  };
  await start();
  await vi.advanceTimersByTimeAsync(300);
  expect(requests.map(r => r.method)).toEqual(["POST"]);
  await cot.recallCot(app, "run_test", "other", "oc_test");
  await cot.recallCot(app, "run_test", "main", "oc_other");
  const recalled = cot.recallCot(app, "run_test", "main", "oc_test");
  release();
  expect(await recalled).toBe("om_test");
  expect(requests.map(r => r.method)).toEqual(["POST", "POST", "DELETE"]);
  expect(requests.at(-2)?.url).toContain("/complete/cot_test");
  expect(requests.at(-1)?.url).toBe("/open-apis/im/v1/messages/om_test");
});
