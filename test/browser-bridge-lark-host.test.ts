import { expect, it } from "vitest";
import { saveOperationRules } from "../src/agents/operation-policy.ts";
import { callTool, type ToolContext } from "../src/agents/tools.ts";
import { run } from "../src/core/db.ts";
import { browserBridge } from "../src/remote/browser-bridge.ts";
import { bridgeWatch, judgeBrowser } from "../src/remote/browser-bridge-gate.ts";
import { deleteSource, upsertSource } from "../src/sources/store.ts";
import { testApp } from "./helpers.ts";

const tenant = "docs.example.test";
const publicHosts = ["feishu.cn", "larksuite.com", "larkoffice.com"];

it("watch 从已采集文档识别租户，配置优先，清空后重新取当前文档", () => {
  const app = testApp();
  expect(bridgeWatch(app).excludedHosts).toEqual(publicHosts);
  const capture = (host: string, path: string) => upsertSource(app, {
    spaceId: "personal", kind: "doc", uri: `https://${host}/${path}`, title: "说明", text: "说明",
  }).id;
  const first = capture(tenant, "wiki/first");
  const second = capture(tenant, "docx/second");
  capture("other.example.test", "docx/third");
  const inferred = bridgeWatch(app);
  expect(inferred.excludedHosts).toEqual([...publicHosts, tenant]);

  app.config.lark.knowledge.origin = "https://fixed.example.test/";
  const configured = bridgeWatch(app);
  expect(configured.excludedHosts).toEqual([...publicHosts, "fixed.example.test"]);
  expect(configured.revision).not.toBe(inferred.revision);

  app.config.lark.knowledge.origin = undefined;
  deleteSource(app, first);
  deleteSource(app, second);
  expect(bridgeWatch(app).excludedHosts).toEqual([...publicHosts, "other.example.test"]);
});

it("租户已在扩展名单和放行规则中时，仍拒绝写请求及浏览器工具操作", async () => {
  const app = testApp();
  upsertSource(app, { spaceId: "personal", kind: "doc", uri: `https://${tenant}/wiki/first`, title: "说明", text: "说明" });
  const browserId = "desk";
  const bridge = browserBridge(app);
  bridge.hello({ browserId, name: "Chrome", version: "1", sites: ["*.example.test"],
    capabilities: ["bridge-v1:tabs", "bridge-v1:act", "bridge-v1:fetch"] });
  saveOperationRules(app, [{ id: "allow", revision: 1, enabled: true, action: "allow",
    match: { kind: "http", host: "*.example.test" } }]);

  const url = `https://${tenant}/`;
  const ordinary = "https://other.example.test/";
  const request = { browserId, url, method: "POST" as const, presence: false };
  expect(await judgeBrowser(app, { ...request, url: ordinary })).toMatchObject({ decision: "allow", reason: "rule" });
  for (const target of [{ url }, { url: ordinary, page: { url: `https://sub.${tenant}/` } }]) {
    expect(await judgeBrowser(app, { ...request, ...target })).toMatchObject({ decision: "deny", message: expect.stringContaining("飞书") });
  }

  run(app.db, "insert into runs(id,kind,status,title,input,created_at) values('turn','ask','running','','{}',?)", new Date().toISOString());
  const ctx: ToolContext = { app, runId: "turn", actor: "agent", role: "assistant", spaceId: "personal", tools: null, spaces: null };
  async function onTenantTab(name: string, args: object) {
    const tool = callTool(ctx, name, { tabId: 42, ...args });
    const [list] = (await bridge.poll(browserId, true)).tasks;
    expect(list?.kind).toBe("tabs");
    bridge.result(list!.taskId, { ok: true, result: { tabs: [{ tabId: 42, url, title: "租户页面", active: true }] } });
    return (await tool).text;
  }
  expect(await onTenantTab("browser_act", { steps: [{ id: "next", action: "click", description: "下一页", locator: { text: "下一页" } }] })).toContain("飞书");
  expect(await onTenantTab("browser_fetch", { path: "/docx/first" })).toContain("飞书");
});
