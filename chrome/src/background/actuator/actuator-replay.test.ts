import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { actuatorDelay, createActuatorService, type ActuatorGate } from "./actuator-service.ts";
import type { TaskControl } from "../bridge/bridge-client.ts";
import type { BrowserTask } from "../../shared/bridge/bridge-protocol.ts";
import { replayTaskFields } from "../../shared/bridge/bridge-replay.ts";
import { actuatorScene, actuatorScreenshot, invokeActuator } from "./actuator-page.ts";
import { dropTaskSites, grantTaskSite } from "../bridge/task-sites.ts";

vi.mock("./actuator-page.ts", () => ({ invokeActuator: vi.fn(), actuatorScene: vi.fn(), actuatorScreenshot: vi.fn(), actuatorFetch: vi.fn() }));
const invoke = vi.mocked(invokeActuator);
const scene = vi.mocked(actuatorScene);
let gate: ActuatorGate;
let task: BrowserTask;
let control: TaskControl;
beforeEach(() => {
  const area = { get: async () => ({ "omem.assistant.sites": ["example.test"] }), set: async () => {} };
  vi.stubGlobal("chrome", { runtime: {}, storage: { local: area, session: area }, tabs: {
    get: async (id: number) => ({ id, url: "https://example.test/orders/17", windowId: 1, status: "complete" }),
    update: vi.fn(async () => ({})), query: async () => []
  }, windows: { update: vi.fn(async () => ({})) } });
  invoke.mockReset().mockResolvedValue({ ok: true }); scene.mockReset().mockResolvedValue("项目 A token=hidden");
  gate = { prepare: vi.fn(async () => {}), suspend: vi.fn(async () => {}), finish: vi.fn(async () => {}), settle: vi.fn(async () => {}), assert: vi.fn(), receipts: () => [], blocked: () => [], observed: vi.fn(() => true) };
  task = { kind: "replay", taskId: "task", runId: "run", skill: "order-save", tabId: 1, expiresAt: Date.now() + 10_000,
    args: { origin: "https://example.test", site: "example.test", from: "save", startStep: 2, totalSteps: 3, steps: [
      { id: "save", action: "click", locator: { css: "#save" } }, { id: "read", action: "extract", extract: { text: "#result" } }
    ] } };
  const state = { taskId: task.taskId, runId: task.runId, kind: task.kind, phase: "running" as const, index: 0, results: [], ...replayTaskFields(task) };
  control = { state, signal: new AbortController().signal, checkpoint: async () => {}, update: async patch => { Object.assign(state, patch); } };
});
afterEach(() => { dropTaskSites(task.taskId); vi.useRealTimers(); vi.unstubAllGlobals(); });
test("从中间开始只执行下发步骤，每一步回报 actionDone 并复用正则预期", async () => {
  control.state.steps[0]!.expect = { urlPattern: "^https://example\\.test/orders/\\d+$", request: { method: "POST", urlPattern: "/orders/\\d+$" } };
  const output = await createActuatorService(gate).execute(task, control);
  expect(output).toMatchObject({ ok: true, result: { steps: [{ id: "save", ok: true, actionDone: true }, { id: "read", ok: true, actionDone: true }] } });
  expect(invoke.mock.calls.filter(([, command]) => command.kind === "step").map(([, command]) => command.kind === "step" && command.step.id)).toEqual(["save", "read"]);
  expect(gate.observed).toHaveBeenCalledWith(1, expect.any(Number), expect.any(Object), "regex");
});
test("预期不满足时当前动作已执行，后一步不执行", async () => {
  control.state.steps[0]!.expect = { appears: { css: "#missing" } }; control.state.steps[0]!.timeoutMs = 20;
  invoke.mockImplementation(async (_tab, command) => command.kind === "step" && command.step.action === "wait_for" ? { ok: false, reason: "missing" } : { ok: true });
  const output = await createActuatorService(gate).execute(task, control);
  expect(output).toMatchObject({ ok: false, result: { reason: "expectation", stoppedAt: "save", text: "项目 A token=[REDACTED]", steps: [{ id: "save", ok: false, actionDone: true }] } });
  expect(invoke.mock.calls.some(([, c]) => c.kind === "step" && c.step.id === "read")).toBe(false);
});
test.each(["appears", "request"] as const)("%s 预期在步骤超时后批准仍成功，动作和写请求各一次", async kind => {
  vi.useFakeTimers();
  task.expiresAt = Date.now() + 60_000;
  const step = control.state.steps[0]!;
  if (kind === "request") step.timeoutMs = 1500;
  step.expect = kind === "appears" ? { appears: { css: "#saved" } } : { request: { method: "POST", urlPattern: "/save$", status: 200 } };
  let writes = 0; let saved = false;
  let approval: Promise<void>;
  invoke.mockImplementation(async (_tab, command) => {
    if (command.kind === "step" && command.step.action === "click") {
      control.state.phase = "pending";
      approval = new Promise(resolve => setTimeout(() => {
        writes++; control.state.phase = "running"; resolve();
        setTimeout(() => { saved = true; }, 500);
      }, 20_000));
    }
    return command.kind === "step" && command.step.action === "wait_for" && !saved ? { ok: false, reason: "missing" } : { ok: true };
  });
  vi.mocked(gate.settle).mockImplementation(async () => { if (control.state.phase === "pending") await approval; });
  vi.mocked(gate.observed).mockImplementation(() => saved);
  const output = createActuatorService(gate).execute(task, control);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(control.state.phase).toBe("pending"); expect(control.state.results).toEqual([]);
  expect(writes).toBe(0); expect(gate.suspend).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(await output).toMatchObject({ ok: true, result: { steps: [{ id: "save", ok: true, actionDone: true }, { id: "read", ok: true, actionDone: true }] } });
  expect(writes).toBe(1);
  expect(invoke.mock.calls.filter(([, command]) => command.kind === "step" && command.step.action === "click")).toHaveLength(1);
});
test.each(["拒绝", "任务到期"])("等待审批超过单步超时后%s仍停在当前步骤", async outcome => {
  vi.useFakeTimers();
  const abort = new AbortController(); control.signal = abort.signal;
  task.expiresAt = Date.now() + (outcome === "任务到期" ? 18_000 : 60_000);
  control.state.steps[0]!.expect = { appears: { css: "#saved" } };
  invoke.mockImplementation(async (_tab, command) => {
    if (command.kind === "step" && command.step.action === "click") control.state.phase = "pending";
    return { ok: true };
  });
  vi.mocked(gate.settle).mockImplementation(async () => {
    if (control.state.phase !== "pending") return;
    await actuatorDelay(20_000, control.signal);
    throw new Error("写请求已拒绝");
  });
  // 与通道客户端的总期限计时器一致，等审批不延长任务期限。
  const timer = setTimeout(() => abort.abort(new Error("浏览器任务超时")), task.expiresAt - Date.now());
  const output = createActuatorService(gate).execute(task, control);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(gate.suspend).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(await output).toMatchObject({ ok: false, error: outcome === "拒绝" ? "写请求已拒绝" : "浏览器任务超时", result: {
    reason: "page_error", stoppedAt: "save", steps: [{ id: "save", ok: false, actionDone: true }]
  } });
  expect(invoke.mock.calls.some(([, command]) => command.kind === "step" && command.step.id === "read")).toBe(false);
  clearTimeout(timer);
});
test.each(["missing", "ambiguous", "page"])("执行器 %s 失败时交回当前步骤，动作没有成功", async reason => {
  control.state.steps[0]!.timeoutMs = 200;
  invoke.mockImplementation(async (_tab, command) => command.kind === "step" ? { ok: false, reason, error: "页面失败",
    candidates: reason === "ambiguous" ? [{ role: "button", name: "保存", text: "保存", css: "#save" }] : undefined } : { ok: true });
  const output = await createActuatorService(gate).execute(task, control);
  expect(output).toMatchObject({ ok: false, result: { reason: reason === "page" ? "page_error" : reason === "missing" ? "timeout" : reason, stoppedAt: "save", steps: [{ id: "save", ok: false, actionDone: false }] } });
});

test.each(["missing", "disabled"])("%s 后每次经过任务检查点，元素可操作后只点击一次", async reason => {
  vi.useFakeTimers();
  let attempts = 0;
  control.checkpoint = vi.fn(async () => {});
  invoke.mockImplementation(async (_tab, command) => command.kind === "step" && command.step.action === "click" && ++attempts < 4
    ? { ok: false, reason } : { ok: true });
  const output = createActuatorService(gate).execute(task, control);
  await vi.advanceTimersByTimeAsync(600);
  expect(await output).toMatchObject({ ok: true });
  expect(attempts).toBe(4);
  expect(control.checkpoint).toHaveBeenCalled();
  expect(vi.mocked(gate.prepare).mock.calls.length).toBeGreaterThanOrEqual(attempts);
});
test.each(["missing", "disabled"])("%s 超时说明等待原因，不执行后一步", async reason => {
  vi.useFakeTimers(); control.state.steps[0]!.timeoutMs = 500;
  invoke.mockImplementation(async (_tab, command) => command.kind === "step" ? { ok: false, reason } : { ok: true });
  const output = createActuatorService(gate).execute(task, control);
  await vi.advanceTimersByTimeAsync(500);
  expect(await output).toMatchObject({ ok: false, error: reason === "disabled" ? "等了 0.5 秒，元素一直不可操作" : "等了 0.5 秒，元素还没出现" });
  expect(invoke.mock.calls.some(([, c]) => c.kind === "step" && c.step.id === "read")).toBe(false);
});
test.each(["missing", "disabled"])("%s 重找期间等待站点授权，允许后仍保留单步等待时间", async reason => {
  vi.useFakeTimers(); control.state.steps[0]!.timeoutMs = 1000;
  let attempts = 0;
  vi.stubGlobal("chrome", { ...chrome, tabs: { ...chrome.tabs,
    get: vi.fn(async (id: number) => ({ id, url: attempts ? "https://outside.test/orders/17" : "https://example.test/orders/17", windowId: 1, status: "complete" }))
  } });
  control.checkpoint = async () => {
    if (control.state.phase !== "site") return;
    await actuatorDelay(2000, control.signal);
    grantTaskSite(task.taskId, "outside.test"); control.state.phase = "running";
  };
  invoke.mockImplementation(async (_tab, command) => command.kind === "step" && command.step.action === "click" && ++attempts < 3
    ? { ok: false, reason } : { ok: true });
  const output = createActuatorService(gate).execute(task, control);
  await vi.advanceTimersByTimeAsync(2700);
  expect(await output).toMatchObject({ ok: true }); expect(attempts).toBe(3);
  expect(invoke.mock.calls.filter(([, command]) => command.kind === "step" && command.step.action === "click").slice(1)
    .every(([, , sites]) => sites.includes("outside.test"))).toBe(true);
});
test("读取截图展开图片与视口，遮盖同时使用任务临时名单", async () => {
  task.kind = "read"; task.args.screenshot = true;
  grantTaskSite(task.taskId, "frame.example.test");
  const viewport = { width: 1440, height: 900, devicePixelRatio: 2 };
  vi.mocked(actuatorScreenshot).mockResolvedValueOnce({ screenshot: "image", viewport });
  const output = await createActuatorService(gate).execute(task, control);
  expect(output).toMatchObject({ ok: true, result: { screenshot: "image", viewport } });
  expect(actuatorScreenshot).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), ["example.test", "frame.example.test"]);
});
test("登录框停下并解除任务范围，交现场，不等待继续或重试点击", async () => {
  invoke.mockResolvedValue({ ok: false, reason: "login", login: { reason: "页面要求登录", css: "#password" } });
  const output = await createActuatorService(gate).execute(task, control);
  expect(output).toMatchObject({ ok: false, result: { reason: "login", text: "项目 A token=[REDACTED]", steps: [{ id: "save", ok: false, actionDone: false }] } });
  expect(gate.suspend).toHaveBeenCalled();
});
test("写请求在最后一步被拒也标该步失败；名单外站点先问本人，没允许就停", async () => {
  vi.mocked(gate.settle).mockImplementation(async () => { if (control.state.actionDone) throw new Error("写请求已拒绝"); });
  expect(await createActuatorService(gate).execute(task, control)).toMatchObject({ ok: false, result: { stoppedAt: "save", reason: "page_error", steps: [{ id: "save", ok: false, actionDone: true }] } });
  task.args.origin = "https://outside.test";
  const phases: string[] = [];
  const update = control.update;
  control.update = async patch => { if (patch.phase) phases.push(patch.phase); await update(patch); };
  // 桩的 checkpoint 立即放开、没有人回答：当成没允许。
  expect(await createActuatorService(gate).execute(task, control)).toMatchObject({ ok: false, error: expect.stringContaining("本人没有允许 outside.test"), result: { reason: "page_error" } });
  expect(phases).toContain("site");
  expect(control.state.site).toMatchObject({ host: "outside.test" });
});
test("回放只交约定的步骤结果，大请求回执不会挤掉账本", async () => {
  gate.receipts = () => Array.from({ length: 100 }, (_, i) => ({ id: String(i), method: "POST", url: "https://example.test/" + "a".repeat(8000), source: "gate", outcome: "response", status: 200 }));
  const output = await createActuatorService(gate).execute(task, control);
  expect(output).toMatchObject({ ok: true, result: { steps: [{ id: "save", ok: true, actionDone: true }, { id: "read", ok: true, actionDone: true }] } });
  expect(output.result?.jsonPrefix).toBeUndefined(); expect(output.result?.requests).toBeUndefined();
});

test("普通操作最后一步的写请求失败时不把点击记成成功", async () => {
  task.kind = "act"; control.state.kind = "act";
  control.state.steps = task.args.steps as typeof control.state.steps;
  vi.mocked(gate.finish).mockRejectedValue(new Error("判定内部错误，请求未发出"));
  const output = await createActuatorService(gate).execute(task, control);
  expect(output).toMatchObject({ ok: false, error: "判定内部错误，请求未发出", result: { stoppedAt: "read", steps: [{ id: "save", ok: true }] } });
});

test("动作完成后预期探测跨过截止时间仍报告 expectation，动作执行超时报告 timeout", async () => {
  vi.useFakeTimers();
  const step = control.state.steps[0]!; step.timeoutMs = 1000; step.expect = { appears: { css: "#missing" } };
  invoke.mockImplementation(async (_tab, command) => {
    if (command.kind === "step" && command.step.action === "wait_for") await new Promise(resolve => setTimeout(resolve, 1500));
    return { ok: true };
  });
  const output = createActuatorService(gate).execute(task, control);
  await vi.advanceTimersByTimeAsync(1100);
  expect(await output).toMatchObject({ ok: false, result: { reason: "expectation", steps: [{ id: "save", ok: false, actionDone: true }] } });
  invoke.mockImplementation(async (_tab, command) => {
    if (command.kind === "step" && command.step.action === "click") await new Promise(resolve => setTimeout(resolve, 1500));
    return { ok: true };
  });
  const action = createActuatorService(gate).execute(task, control);
  await vi.advanceTimersByTimeAsync(1100);
  expect(await action).toMatchObject({ ok: false, result: { reason: "timeout", steps: [{ id: "save", ok: false, actionDone: false }] } });
});

test("预期探测由页面返回 timeout 时同样归为 expectation", async () => {
  control.state.steps[0]!.expect = { appears: { css: "#missing" } };
  invoke.mockImplementation(async (_tab, command) => command.kind === "step" && command.step.action === "wait_for"
    ? { ok: false, reason: "timeout", error: "页面执行器已到截止时间" } : { ok: true });
  const output = await createActuatorService(gate).execute(task, control);
  expect(output).toMatchObject({ ok: false, result: { reason: "expectation", steps: [{ id: "save", ok: false, actionDone: true }] } });
});

test("上传来源只取一次，定位重试仍经 invoke；未接来源时明确报错", async () => {
  vi.useFakeTimers(); task.kind = "act"; control.state.kind = "act";
  const upload = { id: "file", action: "upload" as const, locator: { css: "#file" }, files: [{ ref: "fixture:file" }] };
  task.args.steps = [upload]; control.state.steps = [upload];
  let attempts = 0;
  invoke.mockImplementation(async (_tab, command) => command.kind === "step" && ++attempts < 3 ? { ok: false, reason: "missing" } : { ok: true, data: { files: [{ name: "sample.txt" }] } });
  const source = vi.fn(async () => [{ name: "sample.txt", type: "text/plain", bytes: new TextEncoder().encode("sample").buffer }]);
  const work = createActuatorService(gate, source).execute(task, control);
  await vi.advanceTimersByTimeAsync(400);
  expect(await work).toMatchObject({ ok: true }); expect(source).toHaveBeenCalledOnce(); expect(attempts).toBe(3);
  expect(invoke.mock.calls.filter(([, command]) => command.kind === "step").every(([, command]) => command.kind === "step" && command.uploadFiles?.[0]?.name === "sample.txt")).toBe(true);
  expect(await createActuatorService(gate).execute(task, control)).toMatchObject({ ok: false, error: "上传还没接通" });
});

test.each(["act", "replay"] as const)("%s 切页并返回原页后，结束逐个清理已监视的标签页", async kind => {
  task.kind = kind; control.state.kind = kind;
  const steps = [
    { id: "first", action: "click" as const, locator: { css: "#choose" } },
    { id: "second", action: "click" as const, tab: { tabId: 2 }, locator: { css: "#choose" } },
    { id: "back", action: "click" as const, tab: { tabId: 1 }, locator: { css: "#choose" } }
  ];
  task.args.steps = steps; control.state.steps = steps;
  expect(await createActuatorService(gate).execute(task, control)).toMatchObject({ ok: true });
  expect(invoke.mock.calls.filter(([, c]) => c.kind === "clear").map(([page]) => page.id)).toEqual([1, 2]);
});

test.each(["act", "replay"] as const)("%s 切页后注入失败也清理原页和失败页", async kind => {
  task.kind = kind; control.state.kind = kind;
  const steps = [
    { id: "first", action: "click" as const, locator: { css: "#choose" } },
    { id: "second", action: "click" as const, tab: { tabId: 2 }, locator: { css: "#choose" } }
  ];
  task.args.steps = steps; control.state.steps = steps;
  invoke.mockImplementation(async (page, command) => {
    if (page.id === 2 && command.kind === "step") throw new Error("页面注入失败");
    return { ok: true };
  });
  expect(await createActuatorService(gate).execute(task, control)).toMatchObject({ ok: false, error: "页面注入失败" });
  expect(invoke.mock.calls.filter(([, c]) => c.kind === "clear").map(([page]) => page.id)).toEqual([1, 2]);
});

test("取消后清理所有已监视页，一页清理失败不影响下一页", async () => {
  const abort = new AbortController(); control.signal = abort.signal;
  control.checkpoint = async () => { if (abort.signal.aborted) throw abort.signal.reason; };
  const steps = [
    { id: "first", action: "click" as const, locator: { css: "#choose" } },
    { id: "second", action: "click" as const, tab: { tabId: 2 }, locator: { css: "#choose" } }
  ];
  task.args.steps = steps; control.state.steps = steps;
  invoke.mockImplementation(async (page, command) => {
    if (page.id === 2 && command.kind === "step") abort.abort(new Error("任务已取消"));
    if (page.id === 1 && command.kind === "clear") throw new Error("页面已离开");
    return { ok: true };
  });
  expect(await createActuatorService(gate).execute(task, control)).toMatchObject({ ok: false, error: "任务已取消" });
  expect(invoke.mock.calls.filter(([, c]) => c.kind === "clear").map(([page]) => page.id)).toEqual([1, 2]);
});

test.each(["closed", "off-list"])("已监视页 %s 后，仍清理其他已监视页", async outcome => {
  const steps = [
    { id: "first", action: "click" as const, locator: { css: "#choose" } },
    { id: "second", action: "click" as const, tab: { tabId: 2 }, locator: { css: "#choose" } }
  ];
  task.args.steps = steps; control.state.steps = steps;
  const get = chrome.tabs.get;
  chrome.tabs.get = vi.fn(async id => {
    if (id === 1 && control.state.results.length === 2) {
      if (outcome === "closed") throw new Error("标签页已关闭");
      return { id, url: "https://outside.test/", windowId: 1, status: "complete" } as chrome.tabs.Tab;
    }
    return get(id);
  });
  expect(await createActuatorService(gate).execute(task, control)).toMatchObject({ ok: true });
  expect(invoke.mock.calls.filter(([, c]) => c.kind === "clear").map(([page]) => page.id)).toEqual([2]);
});

test("只读取而未开始文件选择框监视的标签页不进入清理清单", async () => {
  task.kind = "read"; control.state.kind = "read";
  expect(await createActuatorService(gate).execute(task, control)).toMatchObject({ ok: true });
  expect(invoke.mock.calls.some(([, c]) => c.kind === "clear")).toBe(false);
});
