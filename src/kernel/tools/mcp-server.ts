import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { packageVersion } from "../../core/version.ts";

export type ImageToolOutput = { text: string; image: { mimeType: string; data: string } };

type Listed = { name: string; description: string; inputSchema: Record<string, unknown> };
export type ToolBackend = {
  list(): Promise<Listed[]>;
  call(name: string, args: unknown): Promise<{ text: string; isError: boolean; image?: ImageToolOutput["image"] }>;
};

/**
 * How much of a tool's description a client shows its model, where it cuts the rest off without a word: Claude Code
 * 2.1.212 at 2,048 characters, 2.1.312 at 4,096. What is said of a parameter it passes on whole. No rule for every
 * client: Codex shows a description whole, and drops what is said of the parameters when there is much of it.
 */
const SHOWN: Record<string, number> = { "claude-code": 2048 };

/** Of a longer description the first paragraph stays; the rest goes with the tool's first parameter. */
function fitted(t: Listed, shown = Infinity): Listed {
  const props = (t.inputSchema.properties ?? {}) as Record<string, { description?: string }>, first = Object.keys(props)[0];
  if (t.description.length <= shown || !first) return t;
  const [head, ...rest] = t.description.split("\n\n");
  return { ...t, description: `${head}\n\n（后面的说明写在参数 ${first} 那里。）`,
    inputSchema: { ...t.inputSchema, properties: { ...props, [first]: { ...props[first], description: [props[first].description, ...rest].filter(Boolean).join("\n\n") } } } };
}

/** An MCP server whose tools are served by a backend (in-process registry or HTTP). `client`: who asks, where each request is served by itself and the client's introduction is not at hand. */
export function createMcpServer(backend: ToolBackend, client = "") {
  const server = new Server(
    { name: "omem", version: packageVersion() },
    { capabilities: { tools: {} }, instructions: "omem 知识库工具：检索与阅读材料/Wiki/记忆/事项，并在任务允许时写入。" },
  );
  // omem checks every call itself (the run's tools, spaces, chats; approvals.tools for the owner's OK)
  // and an agent's own approval prompt would only be answered "allow" by acp.ts. Without hints Codex
  // treats each MCP tool as destructive and open-world and asks for every call, which on codex-acp
  // took 30–60 s per call and sometimes never came back.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (await backend.list()).map((t) => fitted(t, SHOWN[server.getClientVersion()?.name ?? client])).map((t) => ({ ...t, annotations: { destructiveHint: false, openWorldHint: false, ...(t as { annotations?: object }).annotations } })) as never,
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const r = await backend.call(request.params.name, request.params.arguments ?? {});
    return { content: [{ type: "text", text: r.text }, ...(r.image ? [{ type: "image", ...r.image }] : [])], isError: r.isError };
  });
  return server;
}
