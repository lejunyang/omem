import assert from "node:assert/strict";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Scenario } from "../kernel/agent/fake-acp/scenario.ts";

/** No model. Ask through the host's real MCP bridge, and answer with what the tool actually returned. */
export async function channelA({ p, prompt, say, sessions }: Scenario): Promise<PromptResponse> {
  if (prompt.includes("查看项目 A") && !prompt.includes("选择项目 A 的方案") && !prompt.includes("填写项目 A 的表单")) {
    await say("查到项目 A");
    return { stopReason: "end_turn" };
  }
  const form = prompt.includes("填写项目 A 的表单");
  assert(form || prompt.includes("选择项目 A 的方案"), "意外的场景 A 输入");
  const server = sessions.get(p.sessionId)?.[0];
  assert(server && "command" in server, "没有 MCP stdio bridge");
  const client = new Client({ name: "channel-a-fixture", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args,
    env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
  try {
    const args = form
      ? { question: "补充上线说明？", fields: [{ id: "note", label: "说明", type: "text" }], wait_seconds: 0 }
      : { question: "选择哪种方案？", options: ["方案甲", "方案乙", "方案丙"], wait_seconds: 35 };
    const direct = (await client.listTools()).tools.some(t => t.name === "ask_user");
    const result = await client.callTool(direct ? { name: "ask_user", arguments: args } : { name: "omem_call", arguments: { tool: "ask_user", args } });
    const answer = (result.content as { text?: string }[]).map(b => b.text ?? "").join("");
    assert(!result.isError, answer);
    await say(form ? "等你填表。" : "Agent 收到工具结果：" + answer);
  } finally { await client.close(); }
  return { stopReason: "end_turn" };
}
