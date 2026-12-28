import { keyedModelInfo } from "../../../core/config.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { sandboxStartError, idleTimeoutFor, idleWatchdog, launch, stop } from "../host/spawn.ts";
import { accountOf } from "../sandbox/sandbox.ts";
import { cutSegment, replyFromSegments, unfinishedReply, type AgentEvent, type AgentRequest, type AgentResult, type TokenCounts } from "../types.ts";
import { claudeRateLimitEvent } from "../accounts/quota.ts";
import { keyEnv } from "../ai/ai-keys.ts";
import { registerRelayClient, relayUsage } from "../ai/ai-relay-addr.ts";
import { keyBudget } from "../ai/key-budget.ts";
import { backendProgram } from "./backend-names.ts";
import { codexNoPluginPrefetch } from "./codex-launch.ts";
import { backendWriteDirs } from "../sandbox/sandbox-home.ts";
import { entryForProfile, launchSwitches, writableRoots } from "./catalog.ts";

const READ_TOOLS = ["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "TodoWrite", "mcp__omem"];

export function claudeArgs(profile: AgentProfile, req: AgentRequest) {
  const args = [...profile.args, "-p", "--output-format", "stream-json", "--verbose"];
  if (!req.persistSession && !req.resumeSessionId) args.push("--no-session-persistence");
  if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
  if (profile.model) args.push("--model", profile.model);
  if (profile.effort) args.push("--effort", profile.effort);
  const servers: Record<string, unknown> = {};
  // `alwaysLoad`: `claude -p` starts its first turn without waiting for its MCP servers, and that turn had none of omem's tools.
  if (req.mcp) servers.omem = { command: req.mcp.stdio.command, args: req.mcp.stdio.args, env: { OMEM_URL: req.mcp.baseUrl, OMEM_TOKEN: req.mcp.token }, alwaysLoad: true };
  for (const [name, srv] of Object.entries(req.extraMcp ?? {})) servers[name] = "url" in srv ? { type: "http", url: srv.url, headers: srv.headers } : srv;
  if (Object.keys(servers).length) args.push("--mcp-config", JSON.stringify({ mcpServers: servers }));
  if (req.fullAccess) args.push("--permission-mode", "bypassPermissions");
  else if (req.allowWrites) args.push("--permission-mode", "acceptEdits", "--allowedTools", [...READ_TOOLS, "Edit", "Write", "MultiEdit", "Bash"].join(","));
  else args.push("--allowedTools", READ_TOOLS.join(","), "--disallowedTools", "Edit,Write,MultiEdit,NotebookEdit");
  return args;
}

function tomlString(s: string) {
  return JSON.stringify(s);
}

export function codexArgs(profile: AgentProfile, req: AgentRequest) {
  const startupArgs = backendProgram(profile) === "codex" ? codexNoPluginPrefetch : [];
  const args = [...profile.args, ...startupArgs, ...launchSwitches(profile).args, "exec", "--json", "--skip-git-repo-check", ...(req.fullAccess ? ["--dangerously-bypass-approvals-and-sandbox"] : ["--sandbox", req.allowWrites ? "workspace-write" : "read-only"])];
  // The outer sandbox has already granted these paths. Keep the CLI's inner sandbox aligned
  // without opening the backend's state, its login files, or a read-only turn for writing.
  const box = req.ownSandbox;
  if (req.allowWrites && !req.fullAccess && !box?.readOnly && (box || accountOf(profile)) && entryForProfile(profile)?.cliSandbox) {
    const dirs = writableRoots(backendWriteDirs(box, req.workspace, { ...req.mcp?.env, ...req.env }));
    for (const dir of dirs) if (dir !== req.cwd) args.push("--add-dir", dir);
  }
  if (!req.persistSession && !req.resumeSessionId) args.push("--ephemeral");
  if (profile.model) args.push("-m", profile.model);
  if (profile.effort) args.push("-c", `model_reasoning_effort=${tomlString(profile.effort)}`);
  // A third party's model: its context length from the key's listing (Codex has no metadata for it).
  const context = profile.keyModels ? keyedModelInfo(profile)?.context : undefined;
  if (context) args.push("-c", `model_context_window=${context}`);
  const budget = keyBudget(profile, context);
  if (budget) args.push("-c", `model_auto_compact_token_limit=${budget.compactAt}`);
  if (req.mcp) {
    args.push("-c", `mcp_servers.omem.command=${tomlString(req.mcp.stdio.command)}`);
    args.push("-c", `mcp_servers.omem.args=[${req.mcp.stdio.args.map(tomlString).join(",")}]`);
    args.push("-c", `mcp_servers.omem.env={OMEM_URL=${tomlString(req.mcp.baseUrl)},OMEM_TOKEN=${tomlString(req.mcp.token)}}`);
    // exec 下没法交互审批，MCP 工具默认要审批就会被直接拒绝；只放行 omem 这一个服务器。
    args.push("-c", `mcp_servers.omem.default_tools_approval_mode="approve"`);
  }
  for (const [name, srv] of Object.entries(req.extraMcp ?? {})) {
    if ("url" in srv) args.push("-c", `mcp_servers.${name}.url=${tomlString(srv.url)}`);
    else {
      args.push("-c", `mcp_servers.${name}.command=${tomlString(srv.command)}`);
      args.push("-c", `mcp_servers.${name}.args=[${srv.args.map(tomlString).join(",")}]`);
      if (Object.keys(srv.env).length) args.push("-c", `mcp_servers.${name}.env={${Object.entries(srv.env).map(([k, v]) => `${k}=${tomlString(v)}`).join(",")}}`);
    }
  }
  if (req.resumeSessionId) args.push("resume", req.resumeSessionId);
  args.push("-");
  return args;
}

const tokenCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
/**
 * The tokens one CLI call reports at its end, in omem's terms (`input` every input token, `cached` the part
 * read from cache): Claude Code's `result.usage` counts cache reads and writes apart from `input_tokens`,
 * `codex exec`'s `turn.completed.usage` counts them inside it (`cached_input_tokens` is the part read).
 */
export function cliTokens(item: { type?: string; usage?: Record<string, unknown> }): TokenCounts | null {
  const u = item.usage;
  if (!u || !tokenCount(u.input_tokens) || !tokenCount(u.output_tokens)) return null;
  if (item.type === "turn.completed") return { input: u.input_tokens, output: u.output_tokens, ...(tokenCount(u.cached_input_tokens) ? { cached: u.cached_input_tokens } : {}) };
  const read = tokenCount(u.cache_read_input_tokens) ? u.cache_read_input_tokens : 0;
  const write = tokenCount(u.cache_creation_input_tokens) ? u.cache_creation_input_tokens : 0;
  return { input: u.input_tokens + read + write, output: u.output_tokens, ...(tokenCount(u.cache_read_input_tokens) ? { cached: read } : {}) };
}

/** One-shot CLI fallback for agents without ACP. Streams JSON events from stdout. */
export async function runCli(profile: AgentProfile, req: AgentRequest, emit: (e: AgentEvent) => void): Promise<AgentResult> {
  if (req.signal?.aborted) throw new Error("CANCELLED");
  const isClaude = profile.transport === "claude-cli";
  let touch = () => {};
  const usage = relayUsage();
  usage.begin();
  const relay = profile.keyRelay ? registerRelayClient(profile.id, (text, keyWait) => {
    touch();
    emit({ type: "status", text, ...(keyWait ? { keyWait } : {}) });
  }, { ...req.relay, usage }) : undefined;
  const child = await (await import("../egress/egress-run.ts")).launchRun(profile, req, (sandbox, ownSandbox) => {
    // Preflight may have withdrawn optional grants from the workspace and the owner's plan.
    const args = isClaude ? claudeArgs(profile, req) : codexArgs(profile, { ...req, ownSandbox });
    return launch(profile.command, args, { cwd: req.cwd, backendPath: req.mcp?.backendPath, workspace: req.workspace, ownSandbox,
      env: { ...launchSwitches(profile).env, ...profile.env, ...keyEnv(profile, relay?.token), ...req.mcp?.env, ...req.env }, sandbox });
  }).catch((error) => {
    relay?.close();
    throw error;
  });
  if (relay) child.once("close", relay.close);
  child.stdin.end(req.prompt);
  let text = "";
  // Text between tool calls; the last segment is the reply proper (see replyFromSegments).
  const segments: string[] = [""];
  const cut = (title?: string) => cutSegment(segments, title);
  let stderr = "";
  let failure = "";
  let buffer = "";
  let sessionId: string | undefined;
  const toolNames = new Map<string, string>();
  await new Promise<void>((resolve, reject) => {
    const watchdog = idleWatchdog(idleTimeoutFor(profile), () => {
      stop(child);
      reject(new Error("Agent 长时间没有活动，已停止"));
    });
    touch = watchdog.touch;
    const onAbort = () => {
      stop(child);
      child.once("exit", () => reject(new Error("CANCELLED")));
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });
    const line = (raw: string) => {
      if (!raw.trim()) return;
      let item: any;
      try {
        item = JSON.parse(raw);
      } catch {
        return;
      }
      watchdog.touch();
      const seen = typeof item.session_id === "string" ? item.session_id : item.type === "thread.started" && typeof item.thread_id === "string" ? item.thread_id : undefined;
      if (seen && seen !== sessionId) {
        sessionId = seen;
        emit({ type: "session", sessionId: seen, resumed: seen === req.resumeSessionId });
      }
      if (isClaude) {
        if (item.type === "assistant")
          for (const part of item.message?.content ?? []) {
            if (part.type === "text") {
              text += part.text;
              segments[segments.length - 1] += part.text;
              emit({ type: "text", text: part.text });
            } else if (part.type === "tool_use") {
              cut(part.name);
              toolNames.set(part.id, part.name);
              emit({ type: "tool", id: part.id, title: part.name, status: "in_progress", input: part.input });
            }
            else if (part.type === "thinking") emit({ type: "thought", text: part.thinking ?? "" });
          }
        // A step's result comes back in the next user message.
        else if (item.type === "user")
          for (const part of Array.isArray(item.message?.content) ? item.message.content : []) {
            if (part?.type === "tool_result" && part.tool_use_id) emit({ type: "tool", id: part.tool_use_id, title: toolNames.get(part.tool_use_id) ?? "工具", status: part.is_error ? "failed" : "completed" });
          }
        else if (item.type === "rate_limit_event") {
          const limit = claudeRateLimitEvent(item.rate_limit_info);
          if (limit) emit(limit);
        }
        else if (item.type === "result") {
          const tokens = cliTokens(item);
          if (tokens) { usage.end(); emit({ type: "tokens", ...tokens }); }
          if (item.is_error) failure = String(item.result ?? "Agent 返回错误");
        }
      } else {
        const it = item.item ?? item.msg;
        if (item.type === "item.completed" && it?.type === "agent_message") {
          text += (text ? "\n\n" : "") + it.text;
          const seg = segments[segments.length - 1];
          segments[segments.length - 1] += (seg && !seg.endsWith("\n\n") ? "\n\n" : "") + it.text;
          emit({ type: "text", text: it.text });
        } else if (it?.type === "reasoning") {
          // Its reasoning summary, when the model gives one.
          if (item.type === "item.completed" && it.text) emit({ type: "thought", text: String(it.text) });
        } else if ((item.type === "item.started" || item.type === "item.completed") && it?.type) {
          const title = it.command ?? (it.type === "mcp_tool_call" && it.tool ? `${it.server ? `${it.server}.` : ""}${it.tool}` : it.type === "file_change" && Array.isArray(it.changes) ? `改文件：${it.changes.map((c: { path?: string }) => c.path).filter(Boolean).join("、")}` : it.type);
          if (item.type === "item.started") cut(title);
          const failed = it.status === "failed" || (typeof it.exit_code === "number" && it.exit_code !== 0);
          emit({ type: "tool", id: it.id ?? String(Math.random()), title, status: item.type === "item.started" ? "in_progress" : failed ? "failed" : "completed" });
        }
        else if (item.type === "turn.completed") {
          const tokens = cliTokens(item);
          if (tokens) { usage.end(); emit({ type: "tokens", ...tokens }); }
        }
        else if (item.type === "error" || item.type === "turn.failed") failure = item.message ?? item.error?.message ?? "Agent 返回错误";
      }
    };
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        line(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
      }
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr = (stderr + d).slice(-4000);
      watchdog.touch();
    });
    child.once("error", (e) => {
      watchdog.close();
      reject(e);
    });
    child.once("close", (code) => {
      watchdog.close();
      req.signal?.removeEventListener("abort", onAbort);
      line(buffer);
      if (req.signal?.aborted) reject(new Error("CANCELLED"));
      else if (usage.failure()) reject(usage.failure());
      else if (failure) reject(new Error(failure));
      else if (code !== 0 && !text) reject(sandboxStartError(accountOf(profile), stderr) ?? new Error(`Agent 退出码 ${code}\n${stderr.slice(-800)}`));
      else resolve();
    });
  }).finally(() => {
    const fallback = usage.end();
    if (fallback) emit({ type: "tokens", ...fallback, source: "relay" });
  });
  return { text, reply: replyFromSegments(segments), unfinished: unfinishedReply(segments), stopReason: "end_turn", agent: profile.command, sessionId };
}
