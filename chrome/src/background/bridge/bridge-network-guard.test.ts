import { afterEach, expect, test, vi } from "vitest";

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

test("任务标签页只挡名单外的页面跳转和写方法；名单外的 GET 子资源不挡；启动保护握手后撤掉", async () => {
  const added: chrome.declarativeNetRequest.Rule[][] = []; const removed: number[][] = [];
  vi.stubGlobal("chrome", { declarativeNetRequest: {
    ResourceType: { MAIN_FRAME: "main_frame", SUB_FRAME: "sub_frame", SCRIPT: "script", IMAGE: "image", XMLHTTPREQUEST: "xmlhttprequest", PING: "ping" },
    RuleActionType: { BLOCK: "block", ALLOW: "allow" },
    getSessionRules: async () => [],
    updateSessionRules: async (change: { addRules?: chrome.declarativeNetRequest.Rule[]; removeRuleIds?: number[] }) => { added.push(change.addRules ?? []); removed.push(change.removeRuleIds ?? []); }
  } });
  const { createBridgeNetworkGuard } = await import("./bridge-network-guard.ts");
  const guard = createBridgeNetworkGuard();
  await guard.arm(7, ["example.test"]);
  const rules = added.at(-1)!;
  const blocks = rules.filter(r => r.action.type === "block");
  // 低优先级的两条：名单外的主文档跳转、名单外的写方法；没有“名单外一律挡”的规则
  const low = blocks.filter(r => r.priority === 1);
  expect(low.map(r => r.condition.resourceTypes)).toContainEqual(["main_frame"]);
  expect(low.find(r => r.condition.requestMethods)?.condition.requestMethods).toEqual(["post", "put", "patch", "delete"]);
  expect(low.every(r => r.condition.requestMethods || (r.condition.resourceTypes?.length === 1 && r.condition.resourceTypes[0] === "main_frame"))).toBe(true);
  expect(rules.filter(r => r.action.type === "allow").map(r => r.priority)).toEqual([2]);
  const startup = blocks.find(r => r.priority === 3)!;
  expect(startup.condition.requestMethods).toEqual(["post", "put", "patch", "delete"]);
  expect(rules.every(r => r.condition.tabIds?.[0] === 7)).toBe(true);
  await guard.ready(7);
  expect(removed.at(-1)).toEqual([startup.id]);
});
