import { afterEach, expect, it } from "vitest";
import { toolList } from "../../../../src/agents/tools.ts";
import { CORE_TOOLS, expandTools, TOOL_GROUPS } from "../../../../src/agents/tool-help.ts";
import { tools } from "../../../../src/kernel/tools/registry.ts";
import { toolCapability } from "../../../../src/kernel/identity/tools.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { parseRoleText, saveRoleOverride } from "../../../../src/kernel/agent/prompt/builtin-roles.ts";
import { readAgentSpec, saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { testApp, testHome, writeHomeConfig } from "../../../helpers.ts";

// 搬迁前的工具、分组和能力，独立于新的模块清单。
const expected: [string, string, string][] = [
  ["lark_send", "lark-msg", "owner"],
  ["lark_react", "lark-msg", "owner"],
  ["lark_card", "lark-msg", "owner"],
  ["request_command_approval", "lark-msg", "owner"],
  ["lark_send_file", "lark-msg", "ask.send"],
  ["lark_message_file", "lark-msg", "ask.send"],
  ["lark_chat_history", "lark-msg", "ask.send"],
  ["lark_chat_create", "lark-msg", "ask.send"],
  ["lark_doc_fetch", "lark-docs", "connector.use"],
  ["lark_doc_create", "lark-docs", "connector.use"],
  ["lark_doc_update", "lark-docs", "connector.use"],
  ["lark_doc_move", "lark-docs", "connector.use"],
  ["lark_doc_copy", "lark-docs", "connector.use"],
  ["lark_doc_authorize", "lark-docs", "owner"],
  ["lark_read", "lark-owner", "connector.use"],
  ["lark_write", "lark-owner", "connector.use"],
  ["lark_invite", "lark-owner", "ask.send"],
  ["list_lark_chats", "lark-capture", "owner"],
  ["set_chat_watch", "lark-capture", "owner"],
  ["set_lark_backfill", "lark-capture", "owner"],
  ["set_lark_capture_policy", "lark-capture", "owner"],
  ["set_lark_subscription", "lark-capture", "owner"],
  ["propose_knowledge_mapping", "lark-capture", "owner"],
  ["lark_wiki_crawl", "collect", "settings.manage"],
];
const groups = ["lark-msg", "lark-docs", "lark-owner", "lark-capture"];
const sharedTools = ["refresh_item_notification", "retry_code_progress", "add_users"];
const role = "---\ndescription: 读取飞书消息\ntools: [group:lark-msg]\n---\n按材料回答。\n";
const sort = (rows: [string, string, string][]) => rows.sort((a, b) => a[0].localeCompare(b[0]));
const metadata = () => sort(tools.filter(t => t.module === "lark").map(t => [
  t.name, TOOL_GROUPS.find(g => g.tools.includes(t.name))!.id, toolCapability(t.name),
]));

afterEach(() => syncModules({ modules: { disabled: [] } }));

it("开启时 24 个工具的名字、分组、能力与搬迁前逐个相同，常驻工具保留", () => {
  const app = testApp();
  try {
    expect(metadata()).toEqual(sort([...expected]));
    expect(CORE_TOOLS.has("lark_send")).toBe(true);
    for (const name of expected.map(t => t[0])) expect(toolList().filter(t => t.name === name)).toHaveLength(1);
    expect(TOOL_GROUPS.filter(g => groups.includes(g.id)).map(g => [g.id, g.capability])).toEqual([
      ["lark-msg", "owner"], ["lark-docs", "connector.use"], ["lark-owner", "owner"], ["lark-capture", "owner"],
    ]);
  } finally { app.db.close(); }
});

it("关闭时工具与四个分组消失，角色和档案仍能保存关闭的分组", () => {
  const app = testApp(testHome({ modules: { disabled: ["lark"] } }));
  try {
    const names = toolList().map(t => t.name);
    expect(names.filter(n => n.startsWith("lark_"))).toEqual([]);
    for (const name of expected.map(t => t[0])) expect(names).not.toContain(name);
    for (const group of groups) {
      expect(expandTools([`group:${group}`])).toEqual([]);
      expect(TOOL_GROUPS.some(g => g.id === group)).toBe(false);
    }
    for (const name of sharedTools) expect(names).toContain(name);
    expect(() => saveRoleOverride(app, "assistant", role)).not.toThrow();
    expect(parseRoleText(role).meta.tools).toEqual(["group:lark-msg"]);
    saveAgentSpec(app, { name: "lark-reader", description: "读取飞书消息", prompt: "按材料回答。", tools: ["group:lark-msg"] }, "user");
    expect(readAgentSpec(app, "lark-reader").tools).toEqual(["group:lark-msg"]);
  } finally { app.db.close(); }
});

it("关闭后重新打开数据目录，工具定义、分组和已保存的档案恢复", () => {
  const home = testHome({ modules: { disabled: ["lark"] } });
  const closed = testApp(home);
  saveAgentSpec(closed, { name: "lark-reader", description: "读取飞书消息", prompt: "按材料回答。", tools: ["group:lark-msg"] }, "user");
  closed.db.close();
  writeHomeConfig(home, { modules: { disabled: [] } });
  const opened = testApp(home);
  try {
    expect(metadata()).toEqual(sort([...expected]));
    expect(expandTools(readAgentSpec(opened, "lark-reader").tools!)).toContain("lark_send");
    for (const name of sharedTools) expect(toolList().filter(t => t.name === name)).toHaveLength(1);
  } finally { opened.db.close(); }
});
