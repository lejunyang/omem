/**
 * The test model of 场景 B (test/e2e/proposals-team.test.ts): a minimal ACP agent the demo server runs
 * instead of a real model (scripts/doc-screens.ts SCENARIO_B_AGENT). The host's whole path is real — the
 * run queue, the ACP client, the MCP bridge, tool tokens, the approval card, notices — only the answers are
 * fixed (marks.ts). A turn that carries APPROVE_MARK saves a note through omem's own tool, which waits for
 * the approval of whoever the run is for; a task that carries CHECK_MARK answers with the check's result;
 * anything else is acknowledged. Not a test file: vitest only collects `*.test.ts`.
 */
import { Readable, Writable } from "node:stream";
import { AgentSideConnection, ndJsonStream, type McpServer } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { APPROVE_MARK, CHECK_MARK, CHECK_RESULT, NOTE_TEXT, NOTE_TITLE } from "./marks.ts";

type Stdio = { command: string; args: string[]; env: { name: string; value: string }[] };
const sessions = new Map<string, McpServer[]>();

/** One omem tool call through the MCP server the host gave this session (directly, or via omem_call when deferred). */
async function callOmem(servers: McpServer[], name: string, args: Record<string, unknown>): Promise<string> {
  const server = servers[0] as Stdio | undefined;
  if (!server) return "（这次运行没有 omem 的工具）";
  const client = new Client({ name: "scenario-b", version: "1" });
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args,
    env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
  try {
    const direct = new Set((await client.listTools()).tools.map((t) => t.name));
    const r = await client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
    return (r.content as { text?: string }[]).map((c) => c.text ?? "").join("");
  } finally {
    await client.close();
  }
}

new AgentSideConnection(
  (conn) => ({
    async initialize() {
      return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: false } }, agentInfo: { name: "scenario-b-agent", version: "1" } } as never;
    },
    async newSession(p) {
      const id = `sb${process.pid}-${sessions.size + 1}`;
      sessions.set(id, p.mcpServers);
      return { sessionId: id };
    },
    async authenticate() { return {}; },
    async cancel() {},
    async prompt(p) {
      const prompt = p.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
      const say = (text: string) => conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
      if (prompt.includes(CHECK_MARK)) await say(CHECK_RESULT);
      else if (prompt.includes(APPROVE_MARK)) {
        const out = await callOmem(sessions.get(p.sessionId) ?? [], "save_note", { title: NOTE_TITLE, text: NOTE_TEXT, space: "weekly" });
        await say(`要把核对记录存成团队空间的材料：${out}`);
      } else await say("收到（场景 B 测试 Agent）。");
      return { stopReason: "end_turn" };
    },
  }),
  ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>),
);
