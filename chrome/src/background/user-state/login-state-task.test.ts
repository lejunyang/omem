import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeLoginStateTask, loginStateSummary } from "./login-state-task.ts";
import type { BrowserTask } from "../../shared/bridge/bridge-protocol.ts";
import type { TaskControl } from "../bridge/bridge-client.ts";

const origin = "https://shop.example.test";
vi.mock("./user-state-service.ts", () => ({ executeUserStateTask: vi.fn(async (args: Record<string, unknown>, tabId: number) =>
  ({ action: args.action, tabId, profile: { id: "p1", name: "测试账号 A" } })) }));
const { executeUserStateTask } = await import("./user-state-service.ts");

let judged: Record<string, unknown>[];

function bridge(decision: unknown = { decision: "allow", reason: "presence" }) {
  const config = { identity: { id: "desk", name: "Chrome" },
    request: async (path: string, init: { body?: unknown }) => {
      if (path.includes("/judge")) { judged.push(init.body as Record<string, unknown>); return decision; }
      return { pending: [] };
    } };
  return { client: { config: () => config }, presence: async () => ({ present: true }),
    journal: { record: async () => undefined }, refreshPending: async () => undefined, broadcast: () => undefined } as never;
}

function control(): TaskControl {
  const state = { phase: "running" } as TaskControl["state"];
  return { signal: new AbortController().signal, state, checkpoint: async () => undefined,
    update: async (patch: Partial<TaskControl["state"]>) => { Object.assign(state, patch); } };
}

const task = (args: Record<string, unknown>): BrowserTask => ({ taskId: "t1", runId: "r1", kind: "login-state", tabId: 42,
  args: { origin, ...args }, expiresAt: Date.now() + 1000 });

beforeEach(() => {
  judged = [];
  vi.mocked(executeUserStateTask).mockClear();
  vi.stubGlobal("chrome", {
    tabs: { get: async () => ({ id: 42, url: origin + "/account", title: "账号页" }) },
    storage: { local: { get: async () => ({ "omem.assistant.sites": ["shop.example.test"] }) } },
  });
});
afterEach(() => vi.unstubAllGlobals());

it("看和保存设定不经过写请求判定；存和切要先判定", async () => {
  expect(await executeLoginStateTask(task({ action: "inspect" }), control(), bridge())).toMatchObject({ ok: true });
  expect(judged).toEqual([]);
  expect(await executeLoginStateTask(task({ action: "apply", profileId: "p1" }), control(), bridge())).toMatchObject({ ok: true });
  expect(judged).toHaveLength(1);
  expect(judged[0]).toMatchObject({ method: "POST", url: "omem-extension://shop.example.test/login-state/apply", taskId: "t1", runId: "r1", presence: true });
  expect(await executeLoginStateTask(task({ action: "configure", settings: { name: "测试账号 A" } }), control(), bridge())).toMatchObject({ ok: true });
  expect(judged).toHaveLength(1);
  expect(executeUserStateTask).toHaveBeenCalledTimes(3);
});

it("判定拒绝和标签页换了站点时不执行", async () => {
  await expect(executeLoginStateTask(task({ action: "apply", profileId: "p1" }), control(),
    bridge({ decision: "deny", reason: "rule", message: "操作规则不允许" }))).rejects.toThrow("操作规则不允许");
  expect(executeUserStateTask).toHaveBeenCalledTimes(0);
  await expect(executeLoginStateTask({ ...task({ action: "inspect" }), args: { origin: "https://other.test", action: "inspect" } },
    control(), bridge())).rejects.toThrow("站点");
});

it("交给 omem 的摘要只有动作、档案和站点", () => {
  expect(loginStateSummary("capture", { name: "测试账号 A", origin })).toEqual({ 动作: "把现在的登录存成一份", 档案: "测试账号 A", 站点: origin });
  expect(loginStateSummary("apply", { profileId: "p1", origin })).toEqual({ 动作: "切到登录态档案", 档案: "p1", 站点: origin });
  expect(loginStateSummary("disable", { origin })).toEqual({ 动作: "停用登录态档案", 档案: "当前在用的", 站点: origin });
});

it("登录态判定的页面地址先遮盖凭据，保留业务路径和参数", async () => {
  chrome.tabs.get = async () => ({ id: 42, url: origin + "/account?token=PRIVATE_URL_VALUE&view=orders#PRIVATE_FRAGMENT", title: "账号页" }) as chrome.tabs.Tab;
  await executeLoginStateTask(task({ action: "apply", profileId: "p1" }), control(), bridge());
  expect(judged[0]).toMatchObject({ page: { url: origin + "/account?token=%5BREDACTED%5D&view=orders", title: "账号页" } });
  expect(JSON.stringify(judged)).not.toContain("PRIVATE_URL_VALUE");
  expect(JSON.stringify(judged)).not.toContain("PRIVATE_FRAGMENT");
});
