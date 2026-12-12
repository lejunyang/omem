import { expect, test, vi } from "vitest";
import { createBridgeClient, type BridgeConfig } from "./bridge-client.ts";
import { createBridgeJournal } from "./bridge-journal.ts";
import { absentPresence } from "../../shared/bridge/bridge-state.ts";
import type { BrowserResult, BrowserTask } from "../../shared/bridge/bridge-protocol.ts";
import type { StorageItems } from "../../shared/extension-storage.ts";
import { BRIDGE_SESSION_KEY } from "../../shared/bridge/bridge-messages.ts";
import { replayTaskFields } from "../../shared/bridge/bridge-replay.ts";
import { actuatorScene } from "../actuator/actuator-page.ts";
vi.mock("../actuator/actuator-page.ts", () => ({ actuatorScene: vi.fn(async () => "重启后的项目 A") }));

function fixture() {
  const values: StorageItems = {};
  const set = vi.fn(async (items: StorageItems) => { Object.assign(values, structuredClone(items)); });
  const journal = createBridgeJournal({ get: async () => values, set }, {});
  const changed = vi.fn();
  const execute = vi.fn(async (_task: BrowserTask, control: Parameters<Parameters<typeof createBridgeClient>[0]["execute"]>[1]): Promise<BrowserResult> => {
    await control.checkpoint(); return { ok: true, result: { text: "读到正文" } };
  });
  let packets: unknown[] = [];
  const request = vi.fn(async (path: string) => path.includes("/poll?") ? { tasks: packets.splice(0) } : { ok: true });
  const client = createBridgeClient({ journal, execute, changed, presence: async () => absentPresence() });
  const config: BridgeConfig = { identity: { id: "browser", name: "测试 Chrome" }, owner: "test", sites: ["example.test"], version: "1", endpoint: { base: "https://omem.example.test", token: "om_fixture" }, request: request as BridgeConfig["request"] };
  const task = (id: string): BrowserTask => ({ taskId: id, runId: "run", kind: "read", tabId: 1, args: {}, expiresAt: Date.now() + 5000 });
  return { client, config, journal, values, set, execute, request, task, packets };
}
test("空名单不登记；重复领取不会重复执行；结果已持久化才发送", async () => {
  const f = fixture();
  f.client.configure({ ...f.config, sites: [] }); await f.client.tick(); expect(f.request).not.toHaveBeenCalled();
  f.client.configure(f.config); f.packets.push(f.task("one")); await f.client.tick();
  await vi.waitFor(() => expect(f.journal.entries()[0]?.delivery).toBe("sent"));
  f.packets.push(f.task("one")); await f.client.tick();
  expect(f.execute).toHaveBeenCalledTimes(1);
  expect(f.request.mock.calls[0]![0]).toContain("/hello");
  expect(f.values[BRIDGE_SESSION_KEY]).toBeDefined();
});
test("取消包优先，同包的被取消任务不执行", async () => {
  const f = fixture(); f.client.configure(f.config);
  f.packets.push(f.task("cancelled"), { kind: "cancel", taskId: "cancelled", runId: "run" });
  await f.client.tick(); expect(f.execute).not.toHaveBeenCalled();
});
test("独立授权全部标签页时空站点名单也登记，关闭授权后停止", async () => {
  const f = fixture(); f.client.configure({ ...f.config, sites: [], allowTabs: true }); await f.client.tick();
  expect(f.request.mock.calls[0]![0]).toContain('/hello'); expect(f.client.config()?.sites).toEqual([]);
  f.client.configure({ ...f.config, sites: [], allowTabs: false }); expect(f.client.config()).toBeNull();
});
test("同页排队，取消排队任务后不执行其步骤", async () => {
  const f = fixture(); let release!: () => void;
  f.execute.mockImplementationOnce(async () => { await new Promise<void>(r => { release = r; }); return { ok: true, result: {} }; });
  f.client.configure(f.config); f.packets.push(f.task("first"), f.task("second")); await f.client.tick();
  expect(f.execute).toHaveBeenCalledTimes(1); f.client.control("second", "stop"); release();
  await vi.waitFor(() => expect(f.journal.entries().every(e => e.delivery === "sent")).toBe(true));
  expect(f.execute).toHaveBeenCalledTimes(1);
  expect(f.journal.entries()[1]?.result?.error).toContain("停下");
});
test("worker 恢复后未完成任务交失败，已完成结果只重传", async () => {
  const f = fixture(); await f.journal.ready;
  await f.journal.add({ taskId: "old", owner: "test", expiresAt: Date.now() + 5000, delivery: "running",
    state: { taskId: "old", runId: "run", kind: "act", phase: "running", steps: [], index: 1, results: [{ id: "clicked", ok: true }] } });
  const restored = createBridgeJournal({ get: async () => f.values, set: f.set }, {}); await restored.ready;
  expect(restored.entries()[0]).toMatchObject({ delivery: "outbox", result: { ok: false, result: { steps: [{ id: "clicked", ok: true }] } } });
});
test("暂停期间并发的步骤和请求等待点都能继续", async () => {
  const f = fixture(); let waiting = false;
  f.execute.mockImplementationOnce(async (_task, control) => {
    f.client.control("parallel", "pause");
    const steps = [control.checkpoint(), control.checkpoint()]; waiting = true;
    await Promise.all(steps); return { ok: true };
  });
  f.client.configure(f.config); f.packets.push(f.task("parallel")); await f.client.tick();
  await vi.waitFor(() => expect(waiting).toBe(true)); f.client.control("parallel", "resume");
  await vi.waitFor(() => expect(f.journal.entries()[0]?.delivery).toBe("sent"));
  expect(f.journal.entries()[0]?.result?.ok).toBe(true);
});
test("回放领取带完整技能步号，恢复后只交中断现场，同一任务不再执行", async () => {
  const f = fixture(); await f.journal.ready;
  const packet: BrowserTask = { ...f.task("replay"), kind: "replay", skill: "order-save", args: { origin: "https://example.test", site: "example.test",
    from: "save", startStep: 2, totalSteps: 3, steps: [{ id: "save", action: "click", locator: { css: "#save" } }, { id: "read", action: "extract" }] } };
  await f.journal.add({ taskId: packet.taskId, owner: f.config.owner, expiresAt: packet.expiresAt, delivery: "running", state: {
    taskId: packet.taskId, runId: packet.runId, kind: "replay", tabId: 1, phase: "running", index: 0, actionDone: true,
    results: [{ id: "save", ok: true, actionDone: true }], ...replayTaskFields(packet)
  } });
  const restored = createBridgeJournal({ get: async () => f.values, set: f.set }, {});
  const client = createBridgeClient({ journal: restored, execute: f.execute, changed: () => {}, presence: async () => absentPresence() });
  client.configure(f.config); f.packets.push(packet); await client.tick();
  expect(f.execute).not.toHaveBeenCalled();
  expect(actuatorScene).toHaveBeenCalledWith(1, f.config.sites);
  expect(restored.entries()[0]).toMatchObject({ delivery: "sent", result: { ok: false, result: { stoppedAt: "read", reason: "page_error", text: "重启后的项目 A",
    steps: [{ id: "save", ok: true, actionDone: true }, { id: "read", ok: false, actionDone: false }] } } });
  expect(restored.recent().at(-1)?.scene).toMatchObject({ stepNumber: 3, interruptedAfter: 2, text: "重启后的项目 A" });
});
test("回放最终结果的待发送日志恢复后原样重传，不改成中断", async () => {
  const f = fixture(); await f.journal.ready;
  const output = { ok: true, result: { steps: [{ id: "done", ok: true, actionDone: true }] } };
  await f.journal.add({ taskId: "done", owner: f.config.owner, expiresAt: Date.now() + 5000, delivery: "outbox", result: output,
    state: { taskId: "done", runId: "run", kind: "replay", skill: "order-save", startStep: 1, totalSteps: 1, steps: [{ id: "done", action: "click" }], index: 0, results: output.result.steps, phase: "done" } });
  const restored = createBridgeJournal({ get: async () => f.values, set: f.set }, {});
  const client = createBridgeClient({ journal: restored, execute: f.execute, changed: () => {}, presence: async () => absentPresence() });
  client.configure(f.config); await client.tick();
  expect(restored.entries()[0]?.result).toEqual(output); expect(f.execute).not.toHaveBeenCalled();
});

test("同 id 运行中重发只确认领取，已完成的重发原结果", async () => {
  const f = fixture(); let finish!: () => void;
  f.execute.mockImplementationOnce(async () => { await new Promise<void>(resolve => { finish = resolve; }); return { ok: true, result: { writes: 1 } }; });
  f.client.configure(f.config); f.packets.push(f.task("same")); await f.client.tick();
  f.packets.push(f.task("same")); await f.client.tick();
  expect(f.execute).toHaveBeenCalledTimes(1);
  expect(f.request.mock.calls.filter(([path]) => path.endsWith("/ack"))).toHaveLength(2);
  finish(); await vi.waitFor(() => expect(f.journal.entries()[0]?.delivery).toBe("sent"));
  const first = structuredClone(f.journal.entries()[0]?.result);
  f.packets.push(f.task("same")); await f.client.tick();
  expect(f.request.mock.calls.filter(([path]) => path.endsWith("/result"))).toHaveLength(2);
  expect(f.execute).toHaveBeenCalledTimes(1); expect(f.journal.entries()[0]?.result).toEqual(first);
});
test("在场上报不打断正在等待任务的轮询", async () => {
  const f = fixture(); let reply!: (value: unknown) => void;
  const pending = new Promise(resolve => { reply = resolve; });
  f.request.mockImplementation(async path => path.includes("/poll?") ? await pending as { tasks: unknown[] } : { ok: true });
  f.client.configure(f.config); const poll = f.client.tick();
  await vi.waitFor(() => expect(f.request.mock.calls.some(([path]) => path.includes("/poll?"))).toBe(true));
  await f.client.reportPresence();
  expect(f.request).toHaveBeenCalledWith(expect.stringContaining("/presence"), expect.objectContaining({ body: { browser: "browser", presence: false } }));
  reply({ tasks: [f.task("after-presence")] }); await poll;
  await vi.waitFor(() => expect(f.execute).toHaveBeenCalledTimes(1));
});

test("任务来源和歧义候选随结束状态保留", async () => {
  const f = fixture();
  const candidate = { role: "button", name: "保存", css: "#save" };
  f.execute.mockResolvedValueOnce({ ok: false, error: "对上多个元素", result: { candidates: [candidate] } });
  f.client.configure(f.config); f.packets.push({ ...f.task("ambiguous"), runTitle: "核对项目 A", initiator: { channel: "web", conversationTitle: "项目 A" } });
  await f.client.tick(); await vi.waitFor(() => expect(f.journal.entries()[0]?.delivery).toBe("sent"));
  expect(f.journal.entries()[0]?.state).toMatchObject({ phase: "failed", finishedAt: expect.any(Number), message: "对上多个元素", candidates: [candidate], runTitle: "核对项目 A", initiator: { channel: "web" } });
});

test("领取落盘期间开关 CDP：这一项不执行，交回停下的原因", async () => {
  const f = fixture(); await f.journal.ready;
  let release!: () => void;
  const add = f.journal.add.bind(f.journal);
  vi.spyOn(f.journal, "add").mockImplementationOnce(async entry => {
    await new Promise<void>(resolve => { release = resolve; }); await add(entry);
  });
  f.client.configure(f.config); f.packets.push(f.task("cdp-race"));
  const tick = f.client.tick();
  await vi.waitFor(() => expect(release).toBeDefined());
  f.client.configure({ ...f.config, endpoint: { ...f.config.endpoint, token: "om_new" } }, "on");
  release(); await tick;
  await vi.waitFor(() => expect(f.journal.entries()[0]?.result?.error).toMatch(/CDP|连接已切换/));
  expect(f.execute).not.toHaveBeenCalled();
});
test("名单外站点：等本人回答；名单只增不减时重新登记但不停任务；拒绝时任务以 site 失败", async () => {
  const f = fixture(); let reached!: () => void;
  const waiting = new Promise<void>(r => { reached = r; });
  f.execute.mockImplementation(async (_task, control) => {
    await control.update({ phase: "site", site: { host: "partner.example.test", url: "https://partner.example.test/a" } });
    reached(); await control.checkpoint();
    return { ok: true, result: { phase: control.state.phase } };
  });
  f.client.configure(f.config); f.packets.push(f.task("allow")); await f.client.tick(); await waiting;
  expect(() => f.client.answerSite("allow", "other.example.test", "once")).toThrow("没有在等");
  // 本人点了“加进名单”：名单变多，通道重新登记，在跑的任务不被停掉
  expect(f.client.configure({ ...f.config, sites: ["example.test", "partner.example.test"] })).toBe(true);
  expect(f.client.config()?.sites).toEqual(["example.test", "partner.example.test"]);
  f.client.answerSite("allow", "partner.example.test", "always");
  await vi.waitFor(() => expect(f.journal.entries()[0]?.delivery).toBe("sent"));
  expect(f.journal.entries()[0]?.result).toMatchObject({ ok: true, result: { phase: "running" } });

  let again!: () => void;
  const second = new Promise<void>(r => { again = r; });
  f.execute.mockImplementation(async (_task, control) => {
    await control.update({ phase: "site", site: { host: "partner2.example.test", url: "https://partner2.example.test/" } });
    again(); await control.checkpoint(); return { ok: true, result: {} };
  });
  f.packets.push(f.task("deny")); await f.client.tick(); await second;
  f.client.answerSite("deny", "partner2.example.test", "deny");
  await vi.waitFor(() => expect(f.journal.entries()[1]?.result?.error).toContain("本人没有允许 partner2.example.test"));
});
test("名单变少仍按换连接处理：停掉在跑的任务", async () => {
  const f = fixture(); let reached!: () => void;
  const waiting = new Promise<void>(r => { reached = r; });
  f.execute.mockImplementation(async (_task, control) => { await control.update({ phase: "paused" }); reached(); await control.checkpoint(); return { ok: true, result: {} }; });
  f.client.configure({ ...f.config, sites: ["example.test", "b.example.test"] }); f.packets.push(f.task("t")); await f.client.tick(); await waiting;
  f.client.configure(f.config);
  await vi.waitFor(() => expect(f.journal.entries()[0]?.result?.error).toContain("站点名单已改变"));
});
