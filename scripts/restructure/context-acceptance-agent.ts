// Test-only scripted ACP. The facts in its answer are read at runtime via three real Omem MCP calls.
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { AgentSideConnection, ndJsonStream, type McpServer } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const sessions = new Map<string, McpServer[]>();
new AgentSideConnection(conn => ({
  async initialize(req) { return { protocolVersion: req.protocolVersion, agentCapabilities: { mcpCapabilities: { http: false } } }; },
  async authenticate() { return {}; },
  async cancel() {},
  async newSession(req) {
    const sessionId = "fixture-" + (sessions.size + 1);
    sessions.set(sessionId, req.mcpServers);
    return { sessionId };
  },
  async prompt(req) {
    const prompt = req.prompt.map(p => p.type === "text" ? p.text : "").join("\n");
    const source = /Z0_SOURCE=(s[a-z0-9]+)/.exec(prompt)?.[1];
    const memory = /Z0_MEMORY=(m[a-z0-9]+)/.exec(prompt)?.[1];
    assert(source && memory, "只有验收问题允许使用脚本 ACP");
    const server = sessions.get(req.sessionId)?.find(s => "command" in s);
    assert(server && "command" in server, "没有 MCP stdio");
    const client = new Client({ name: "omem-z0-fixture", version: "1" });
    await client.connect(new StdioClientTransport({ command: server.command, args: server.args,
      env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
    try {
      const tools = new Set((await client.listTools()).tools.map(t => t.name));
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool(tools.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
        assert(!result.isError, name);
        return (result.content as { text?: string }[]).map(c => c.text ?? "").join("\n");
      };
      const marker = (text: string, field: string) => {
        const found = new RegExp(field + "：(Z0-[A-Z]+-[a-f0-9]+)").exec(text)?.[1];
        assert(found, "工具未返回夹具证据：" + field);
        return found;
      };
      const sources = marker(await call("read_source", { source, from: 1, to: 1 }), "材料叫号");
      const pages = marker(await call("read_page", { space: "personal", page: "guide/z0-fixture" }), "Wiki 复核号");
      const memories = marker(await call("recall", { space: "personal", subject: "Z0 虚构发版" }), "记忆通知号");
      await conn.sessionUpdate({ sessionId: req.sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: [
          `材料叫号：${sources} [材料](src:${source}#L1)`,
          `Wiki 复核号：${pages} [页面](wiki:personal/guide/z0-fixture)`,
          `记忆通知号：${memories} [记忆](mem:${memory})`,
        ].join("\n") },
      } });
    } finally { await client.close(); }
    return { stopReason: "end_turn" };
  },
}), ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>));
