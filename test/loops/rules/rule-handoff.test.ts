import { expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { all } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";

it("run_agent in a rule's run hands the trigger over within the rule's limits", async () => {
  const app = await testApp();
  try {
    saveAgentSpec(app, { name: "investigator-x", description: "排查", prompt: "自己排查", status: "active" }, "user");
    const lark = { chats: ["oc_alerts"], draft: false };
    const parent = await createRun(app, {
      userId: "owner", kind: "agent", spaceId: "personal", title: "assistant（规则「报警」）",
      input: {
        spec: "assistant", task: "# 规则「报警」触发\n\n原始任务",
        assistantScope: { spaces: ["personal"], userId: "owner", denyTools: ["delegate_code"], lark },
        rule: { id: "rule_x", name: "报警", failureTo: "owner" }, lark, hideThinking: true, fullAccess: true,
        silent: { chatId: "oc_alerts", messageId: "om_1", topicId: null },
      },
    });
    const ctx: ToolContext = { app, runId: parent.id, spaceId: "personal", spaces: ["personal"], tools: null, actor: "agent", userId: "owner" };
    const out = await callTool(ctx, "run_agent", { name: "investigator-x", task: "查这条报警的原因" });
    expect(out.isError).toBe(false);
    const [child] = await all<{ id: string }>(app.db, "select id from runs where parent_id = ?", parent.id);
    const input = (await getRun(app, child.id)).input as Record<string, unknown>;
    expect(input).toMatchObject({ spec: "investigator-x", rule: { id: "rule_x" }, lark, hideThinking: true, fullAccess: true, silent: { chatId: "oc_alerts" }, handoff: { from: "assistant", runId: parent.id } });
    expect(input.denyTools).toEqual(expect.arrayContaining(["run_agent", "ask_agent"]));
    expect(String(input.task)).toMatch(/查这条报警的原因[\s\S]*静默排查[\s\S]*原始任务/);
    expect(input.assistantScope).toMatchObject({ userId: "owner", spaces: ["personal"] });
    // Not to itself.
    expect((await callTool(ctx, "run_agent", { name: "assistant", task: "再看看" })).isError).toBe(true);
  } finally { app.db.close(); }
});

it("lists omem tools to MCP clients as non-destructive and closed-world, so agents need not ask before each call", async () => {
  const { createMcpServer } = await import("../../../src/kernel/tools/mcp-server.ts");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createMcpServer({ list: async () => [{ name: "search", description: "检索", inputSchema: { type: "object" } }], call: async () => ({ text: "", isError: false }) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const { tools } = await client.listTools();
  expect(tools[0].annotations).toMatchObject({ destructiveHint: false, openWorldHint: false });
  await client.close();
});
