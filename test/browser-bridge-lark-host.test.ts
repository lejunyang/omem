import { expect, it } from "vitest";
import { saveOperationRules } from "../src/agents/operation-policy.ts";
import { callTool, type ToolContext } from "../src/agents/tools.ts";
import { knowledgeOrigin } from "../src/channels/lark-host.ts";
import { run } from "../src/core/db.ts";
import { browserBridge } from "../src/remote/browser-bridge.ts";
import { bridgeWatch, judgeBrowser } from "../src/remote/browser-bridge-gate.ts";
import { deleteSource, upsertSource } from "../src/sources/store.ts";
import { testApp } from "./helpers.ts";

const tenant = "docs.example.test";
const publicHosts = ["feishu.cn", "larksuite.com", "larkoffice.com"];

function capture(app: ReturnType<typeof testApp>, host: string, path: string) {
  return upsertSource(app, { spaceId: "personal", kind: "doc", uri: `https://${host}/${path}`,
    title: "说明", text: "说明", meta: { via: "lark-cli" } }).id;
}

it("watch 列出每个已采集的租户，随配置和文档删除更新", () => {
  const app = testApp();
  expect(bridgeWatch(app).excludedHosts).toEqual(publicHosts);
  const first = capture(app, tenant, "wiki/first");
  const second = capture(app, tenant, "docx/second");
  capture(app, "other.example.test", "docx/third");
  upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://ordinary.example.test/wiki/page", title: "普通文档", text: "正文" });
  const inferred = bridgeWatch(app);
  expect(inferred.excludedHosts).toEqual([...publicHosts, tenant, "other.example.test"]);

  app.config.lark.knowledge.origin = "https://fixed.example.test/";
  const configured = bridgeWatch(app);
  expect(configured.excludedHosts).toEqual([...publicHosts, "fixed.example.test"]);
  expect(configured.revision).not.toBe(inferred.revision);

  app.config.lark.knowledge.origin = undefined;
  deleteSource(app, first);
  deleteSource(app, second);
  expect(bridgeWatch(app).excludedHosts).toEqual([...publicHosts, "other.example.test"]);
});

it("公共域文档占多数时仍固定排除自定义租户，知识库链接沿用公共域", async () => {
  const app = testApp();
  capture(app, tenant, "wiki/first");
  const recent = capture(app, "tenant.larkoffice.com", "wiki/page");
  // Fill the 500-document link-selection window without reindexing identical fixture bodies.
  run(app.db, `with recursive pages(n) as (values(1) union all select n+1 from pages where n<500)
    insert into sources(id,space_id,kind,uri,title,hash,text,meta,captured_at,updated_at)
    select s.id || n, space_id, kind, uri || n, title, hash, text, meta, captured_at, updated_at
    from sources s cross join pages where s.id=?`, recent);
  expect(knowledgeOrigin(app)).toBe("https://tenant.larkoffice.com");
  expect(bridgeWatch(app).excludedHosts).toEqual([...publicHosts, tenant]);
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
