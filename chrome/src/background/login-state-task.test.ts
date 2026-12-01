import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeLoginStateTask, loginStateSummary } from "./login-state-task.ts";
import type { BrowserTask } from "../shared/bridge-protocol.ts";
import type { TaskControl } from "./bridge-client.ts";

const secret = "DO_NOT_EXPORT_LOGIN_VALUE";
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

it("交给 omem 的摘要只有键名、站点和地址字段", () => {
  const body = loginStateSummary("configure", { settings: { name: "测试账号 A", sites: [origin + "/*"],
    keep: { cookies: ["sid"], localStorage: ["token"], sessionStorage: [] }, identity: { url: origin + "/whoami", path: "$.account" } },
    reason: "认账号" });
  expect(JSON.stringify(body)).toContain("sid");
  expect(JSON.stringify(body)).not.toContain(secret);
  expect(loginStateSummary("apply", { profileId: "p1", origin })).toEqual({ 动作: "切到登录态档案", 档案: "p1", 站点: origin });
});
