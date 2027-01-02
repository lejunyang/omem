import type { Command } from "commander";
import { createMcpServer } from "../../kernel/tools/mcp-server.ts";
import { callTool, contextToolNames, mcpTools, toolSchemas } from "../../agents/tools.ts";
import { toolArgs } from "../../agents/tool-cli.ts";
import { DECISION_PLAN_TOOLS, ROLE_TOOLS, SEARCH_PLAN_TOOLS } from "../../agents/tool-help.ts";
import { READ_ONLY_TOOLS } from "../../kernel/agent/host/peer-agent.ts";
import type { App } from "../../core/app.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { getSpace, spaceForDir } from "../../core/spaces.ts";
import { clientName, remoteToolBackend, resolveRemote } from "./remote-client.ts";
import { addRemoteCommands, clientInfo, today } from "./remote-commands.ts";

export function toolCommands(program: Command, open: () => App | Promise<App>) {
  /** What an outside agent (omem mcp, or omem tool without a run token) may use: everything but delegating code. */
  async function externalToolContext(o: { readOnly?: boolean; space?: string }) {
    const app = await open();
    const account = await hostAccount(app);
    // An agent working inside a repository gets that repository's space (and its related ones) by default.
    const spaceId = o.space ? (await getSpace(app, o.space)).id : (await spaceForDir(app, process.cwd()) ?? account.spaceId);
    const tools = new Set(toolSchemas(o.readOnly ? READ_ONLY_TOOLS : null).map((t) => t.name).filter((n) => !ROLE_TOOLS.includes(n) && !DECISION_PLAN_TOOLS.includes(n) && !SEARCH_PLAN_TOOLS.includes(n) && n !== "delegate_code" && n !== "review_branch"));
    return { app, runId: null, userId: account.userId, spaceId, spaces: null, tools, actor: "agent" as const };
  }


  type PeerToolOptions = { peer: string; space?: string; spaces?: string; readOnly?: boolean; session?: string; agent?: string; model?: string; effort?: string };

  /**
   * The tools of another device (omem peer): list and call go to its `/api/peer/tools` and
   * `/api/peer/tool` through the same peer client as `omem peer call` — straight from this
   * machine's peers.json, so the local service need not be running; a peer behind a middle node goes
   * through that node's forwarding, which needs no update. One session = one run on the peer.
   */
  async function peerToolBackend(o: PeerToolOptions, defaultSession: string) {
    const app = await open();
    const { nodeId, peerJson, findPeer } = await import("../../kernel/peers/peers.ts");
    if (!findPeer(app, o.peer)) throw new Error(`没有名为 ${o.peer} 的设备（omem peer list 查看）`);
    const scope = {
      caller: nodeId(app),
      space: o.space,
      spaces: o.spaces ? o.spaces.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      readOnly: o.readOnly || undefined,
      agent: o.agent || process.env.OMEM_AGENT || process.env.OMEM_PEER_AGENT || undefined,
      model: o.model || process.env.OMEM_MODEL || process.env.OMEM_PEER_MODEL || undefined,
      effort: o.effort || process.env.OMEM_EFFORT || process.env.OMEM_PEER_EFFORT || undefined,
    };
    const session = o.session || process.env.OMEM_SESSION || process.env.OMEM_PEER_SESSION || defaultSession;
    const query = new URLSearchParams(Object.entries({ ...scope, spaces: scope.spaces?.join(","), readOnly: scope.readOnly ? "1" : undefined }).filter((e): e is [string, string] => typeof e[1] === "string")).toString();
    return {
      list: async () => (await peerJson<{ tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] }>(app, o.peer, `/api/peer/tools?${query}`, undefined, 30_000)).tools,
      call: async (name: string, args: unknown): Promise<{ text: string; isError: boolean }> => {
        try {
          const r = await peerJson<{ text: string; isError: boolean }>(app, o.peer, "/api/peer/tool", { ...scope, session, name, args }, 15 * 60_000);
          return { text: r.text, isError: r.isError };
        } catch (e) {
          return { text: `调用失败：${(e as Error).message}`, isError: true };
        }
      },
    };
  }

  program
    .command("mcp")
    .description("以 stdio MCP 服务暴露 omem 工具（供 Claude Code、Codex 等直接使用个人库）")
    .option("--read-only", "只开放读取类工具")
    .option("--space <id>", "默认空间（不填时按当前目录找关联了它的空间，找不到用 personal）")
    .option("--url <地址>", "使用远程 omem（以你自己的身份；凭据取 OMEM_TOKEN、OMEM_AUTH_CMD 或 omem login 存下的）；也可用环境变量 OMEM_URL")
    .option("--remote <name>", "使用 omem remote add 存下的远程地址")
    .option("--peer <id>", "使用本人配对设备开放的工具，不含对外发消息、唤醒等工具。每个 MCP 会话在对方记成一条运行")
    .option("--spaces <ids>", "远程或 --peer 时只开放这些空间（逗号分隔）")
    .option("--session <name>", "远程或 --peer 时的会话名（对方一个会话一条运行；默认每个 MCP 进程一个）")
    .option("--agent <name>", "远程或 --peer 时在对方运行记录里登记的 Agent 名（如 claude-code；也可用环境变量 OMEM_AGENT）")
    .option("--model <id>", "远程或 --peer 时登记的模型（也可用 OMEM_MODEL）")
    .option("--effort <level>", "远程或 --peer 时登记的推理强度（也可用 OMEM_EFFORT）")
    .action(async (o) => {
      const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
      const remote = o.peer ? null : resolveRemote(o);
      if (remote) {
        const backend = remoteToolBackend(remote, clientInfo(o, `mcp-${clientName()}-${Date.now().toString(36)}`));
        await createMcpServer(backend).connect(new StdioServerTransport());
        return;
      }
      if (o.peer) {
        const { nodeId } = await import("../../kernel/peers/peers.ts");
        const backend = await peerToolBackend(o, `mcp-${nodeId(await open())}-${Date.now().toString(36)}`);
        await createMcpServer(backend).connect(new StdioServerTransport());
        return;
      }
      const ctx = await externalToolContext(o);
      const server = createMcpServer({ list: async () => mcpTools(await contextToolNames(ctx)), call: (name, args) => callTool(ctx, name, args) });
      await server.connect(new StdioServerTransport());
    });

  addRemoteCommands(program);

  program
    .command("tool")
    .description("在终端里调用 omem 工具（omem tool help 看说明）；omem 运行里的 Agent 带着本次运行的权限（OMEM_TOKEN）")
    .argument("[name]", "工具名；help 看说明；不填列出能用的工具")
    .argument("[args...]", "JSON 参数，或 键=值（值是 JSON 就按 JSON 解析）；help 后面跟工具名或分组")
    .option("-f, --file <path>", "从文件读 JSON 参数（- 为标准输入）")
    .option("--read-only", "没有运行令牌时只开放读取类工具")
    .option("--space <id>", "没有运行令牌时的默认空间")
    .option("--url <地址>", "在远程 omem 上调用（以你自己的身份；凭据取 OMEM_TOKEN、OMEM_AUTH_CMD 或 omem login 存下的）；也可用环境变量 OMEM_URL")
    .option("--remote <name>", "在 omem remote add 存下的远程地址上调用")
    .option("--peer <id>", "在本人配对设备上调用，不含对外发消息、唤醒等工具。调用记在对方的运行里（omem peer list 看设备）")
    .option("--spaces <ids>", "远程或 --peer 时只开放这些空间（逗号分隔）")
    .option("--session <name>", "远程或 --peer 时的会话名（对方一个会话一条运行；默认本机名加当天日期，也可用环境变量 OMEM_SESSION）")
    .option("--agent <name>", "远程或 --peer 时在对方运行记录里登记的 Agent 名（如 claude-code；也可用环境变量 OMEM_AGENT）")
    .option("--model <id>", "远程或 --peer 时登记的模型（也可用 OMEM_MODEL）")
    .option("--effort <level>", "远程或 --peer 时登记的推理强度（也可用 OMEM_EFFORT）")
    .action(async (name: string | undefined, rest: string[], o: { file?: string; readOnly?: boolean; space?: string; url?: string; remote?: string; peer?: string; spaces?: string; session?: string; agent?: string; model?: string; effort?: string }) => {
      const call = !name || name === "help" ? { tool: "omem_help", args: { topic: rest.join(",") || undefined } } : { tool: name, args: toolArgs(rest, o.file) };
      const remote = o.peer ? null : resolveRemote(o);
      let r: { text: string; isError: boolean };
      if (o.peer) {
        const { nodeId } = await import("../../kernel/peers/peers.ts");
        r = await (await peerToolBackend({ ...o, peer: o.peer }, `cli-${nodeId(await open())}-${today()}`)).call(call.tool, call.args);
      } else if (remote) r = await remoteToolBackend(remote, clientInfo(o, `cli-${clientName()}-${today()}`)).call(call.tool, call.args);
      else r = await callTool(await externalToolContext(o), call.tool, call.args);
      (r.isError ? process.stderr : process.stdout).write(r.text.endsWith("\n") ? r.text : r.text + "\n");
      if (r.isError) process.exitCode = 1;
    });
}
