/**
 * Minimal ACP agent for tests: it connects to the MCP servers the client gives
 * it, searches the knowledge base for the user's message, stores a memory and
 * answers. It exercises the real host path (ACP client, stdio MCP bridge, tool
 * tokens, run events) without a model.
 */
import { PassThrough, Readable, Writable } from "node:stream";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentSideConnection, ndJsonStream, RequestError, type Agent, type McpServer, type PromptRequest } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { FixScript } from "./kernel/agent/fake-acp/scenario.ts";
import { runTasks, syncRound, reviewCode, planReviewTurn } from "./kernel/agent/fake-acp/coding.ts";
import { designUI, prototypeUI, design, fixUI } from "./kernel/agent/fake-acp/design.ts";
import { evaluate, judgeReplay, writeWiki, archive, dream } from "./kernel/agent/fake-acp/knowledge.ts";
import { wikiWorld } from "./kernel/agent/fake-acp/wiki-world.ts";
import { startSituation, workOnDevice, updateBoard, planTabs, reportWorkState } from "./kernel/agent/fake-acp/work.ts";
import { firstLook, handleMention, awareness } from "./kernel/agent/fake-acp/messages.ts";
import { rewriteErased } from "./kernel/agent/fake-acp/erase.ts";
import { rememberRules } from "./kernel/agent/fake-acp/memory.ts";
import { cancelLong, longTask } from "./kernel/agent/fake-acp/long.ts";

function runAcme() {
  return (process.platform === "win32"
    ? execFileSync("cmd.exe", ["/d", "/c", "acme write"], { encoding: "utf8" })
    : execFileSync("acme", ["write"], { encoding: "utf8" })).trim();
}

/** FAKE_TOKENS=json: each turn's response carries this `usage` (a list: one per turn, the last one repeated). */
function withTokens(agent: Agent): Agent {
  if (!process.env.FAKE_TOKENS) return agent;
  const usage = [JSON.parse(process.env.FAKE_TOKENS)].flat();
  let turn = 0;
  return { ...agent, async prompt(p: PromptRequest) {
    return { ...await agent.prompt(p), usage: usage[Math.min(turn++, usage.length - 1)] };
  } };
}

const sessions = new Map<string, McpServer[]>();
const cwds = new Map<string, string>();
/** FAKE_MODE=uidesign-fix: each session's script of turns and the turn it is at. */
const fixScripts = new Map<string, FixScript>();
// FAKE_SYSTEM=1: take the client's systemPrompt (ACP, append mode) on new and resumed sessions.
const takesSystem = process.env.FAKE_SYSTEM === "1";
const systems = new Map<string, string>();
const systemText = (p: { systemPrompt?: { content?: { text?: string }[] } }) => p.systemPrompt?.content?.map((b) => b.text ?? "").join("\n\n");
// This SDK drops request fields it does not know (systemPrompt), so read them from the raw lines.
const newSystems: (string | undefined)[] = [];
const input = new PassThrough();
let rawLine = "";
process.stdin.on("data", (chunk: Buffer) => {
  rawLine += chunk.toString("utf8");
  let nl: number;
  while ((nl = rawLine.indexOf("\n")) >= 0) {
    const line = rawLine.slice(0, nl);
    rawLine = rawLine.slice(nl + 1);
    let m: { method?: string; params?: { sessionId?: string } };
    try { m = JSON.parse(line); } catch { continue; }
    if (m.method === "session/new") newSystems.push(systemText(m.params as never));
    else if ((m.method === "session/resume" || m.method === "session/load") && m.params?.sessionId) {
      const system = systemText(m.params as never);
      if (system !== undefined) systems.set(m.params.sessionId, system);
    }
  }
  input.write(chunk);
});
process.stdin.on("end", () => input.end());
// FAKE_MODE=echo: answer with the session, whether it was resumed, its system prompt and this turn's text.
const echo = process.env.FAKE_MODE === "echo";
const turns = new Map<string, number>();
const resumed = new Set<string>();
// FAKE_MODE=thread: echo the host's prompt; FAKE_THREAD_SAY adds an interim tool call before the answer.
const threadMode = process.env.FAKE_MODE === "thread";
const frontGate = process.env.FAKE_FRONT_GATE;
const gateWithoutSteering = new Set<string>();
const delay = Number(process.env.FAKE_DELAY ?? 0);
/** Prompts this process got in FAKE_MODE=gap. */
let gapPrompts = 0;
/** Sessions with a turn in progress, and what was steered into each (FAKE_STEER). */
const inTurn = new Set<string>();
const steeredIn = new Map<string, string[]>();
// FAKE_LEGACY=1: models via session.models + session/set_model, gemini-style mode ids.
const legacy = process.env.FAKE_LEGACY === "1";
// FAKE_CONFIG_MODE=1: advertise permissions only as a category=mode config option.
const configMode = process.env.FAKE_CONFIG_MODE === "1";
const permissionOptions = () => [{ id: "permission", name: "Permission", category: "mode", type: "select", currentValue: state.mode,
  options: ["default", "read-only", "autoEdit", ...(process.env.FAKE_CONFIG_NO_FULL ? [] : ["bypass_permissions"])].map(value => ({ value, name: value })) }];
// FAKE_STALL=before: print the traex skills notice, then never answer (provider not starting).
// FAKE_STALL=after: answer one chunk, then hang (a stalled turn). FAKE_STALL=tool: start a command, then hang inside it.
const stall = process.env.FAKE_STALL;
// FAKE_QUEUE=ms: report provider queue_begin, wait, queue_end, then answer.
const queueMs = Number(process.env.FAKE_QUEUE ?? 0);
// FAKE_TRAE=1: traex-style queue status (session_info_update._meta.trae.queueStatus) and a
// reasoning_effort option that only exists while a model that has it is selected.
const trae = process.env.FAKE_TRAE === "1";
const modelNames: Record<string, string> = JSON.parse(process.env.FAKE_MODEL_NAMES ?? "{}");
/** A fixed answer for every prompt (a judge that always says the same thing). */
const fixed = process.env.FAKE_SAY;
const TRAE_EFFORTS: Record<string, string[]> = process.env.FAKE_MODEL_EFFORTS ? JSON.parse(process.env.FAKE_MODEL_EFFORTS)
  : { m1: [], m2: ["low", "medium", "high"], m3: ["low", "xhigh"] };
// FAKE_LATE_EFFORT=ms: the effort option is missing until ms after start (an adapter that opens sessions
// before its model list is loaded); it is then announced with a config_option_update.
const lateEffort = Number(process.env.FAKE_LATE_EFFORT ?? 0);
const startedAt = Date.now();
// FAKE_CUT_UNTIL=epoch ms (FAKE_CUT=effort|model, effort by default): until then every session lists a cut-down
// catalog (no effort option, or no model m2), as an adapter does when it could not fetch its model list.
const cutUntil = Number(process.env.FAKE_CUT_UNTIL ?? 0);
const cut = () => (Date.now() < cutUntil ? process.env.FAKE_CUT ?? "effort" : "");
const traeOptions = (model: string) => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: Object.keys(TRAE_EFFORTS).filter((v) => cut() !== "model" || v !== "m2").map((v) => ({ value: v, name: modelNames[v] ?? v })) },
  ...(TRAE_EFFORTS[model].length && Date.now() - startedAt >= lateEffort && cut() !== "effort" ? [{ id: "reasoning_effort", name: "Effort", category: "thought_level", type: "select", currentValue: TRAE_EFFORTS[model][0], options: TRAE_EFFORTS[model].map((v) => ({ value: v, name: v })) }] : []),
];
const reviewModels = process.env.FAKE_REVIEW_MODELS?.split(",");
const reviewModelOptions = (model: string) => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: reviewModels!.map((value) => ({ value, name: value })) }];
const state = { model: process.env.FAKE_DEFAULT_MODEL ?? reviewModels?.[0] ?? "m1", mode: "default" };
new AgentSideConnection(
  (conn) => withTokens({
    async initialize() {
      return {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: false }, sessionCapabilities: { ...(threadMode || echo || process.env.FAKE_MODE === "tasks" || process.env.FAKE_MODE === "uidesign-proto" || process.env.FAKE_MODE === "uidesign-fix" ? { resume: {} } : {}), ...(process.env.FAKE_DELETE_LOG ? { delete: {} } : {}), ...(takesSystem ? { systemPrompt: {} } : {}) } },
        agentInfo: { name: "fake-agent", version: "1" },
      } as never;
    },
    async newSession(p) {
      if (process.env.FAKE_SESSION_META) appendFileSync(process.env.FAKE_SESSION_META, JSON.stringify(p._meta ?? null) + "\n");
      const id = `s${process.pid}-${sessions.size + 1}`;
      sessions.set(id, p.mcpServers);
      cwds.set(id, p.cwd);
      const system = newSystems.shift();
      if (system !== undefined) systems.set(id, system);
      // FAKE_STALL=notices: the CLI warns about its own settings while the session starts (traex prints this as message text).
      if (stall === "notices") await conn.sessionUpdate({ sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text",
        text: "Config warning: Demo CLI is ignoring 2 unrecognized configuration settings. Check for typos or deprecated settings.\n  user: `PostToolUse` is ignored.\n  user: `SessionStart` is ignored.\n\n" } } });
      if (configMode) return { sessionId: id, configOptions: permissionOptions(), ...(process.env.FAKE_CONFIG_WITH_MODES ? {
        modes: { currentModeId: state.mode, availableModes: ["default", "read-only", "yolo"].map(value => ({ id: value, name: value })) }
      } : {}) } as never;
      if (legacy)
        return {
          sessionId: id,
          modes: { currentModeId: "default", availableModes: ["default", "autoEdit", "yolo"].map((m) => ({ id: m, name: m })) },
          models: { currentModelId: process.env.FAKE_CURRENT_MODEL ?? state.model, availableModels: (JSON.parse(process.env.FAKE_LEGACY_MODELS ?? '["m1","m2"]') as string[]).map(modelId => ({ modelId, name: modelNames[modelId] ?? modelId.toUpperCase() })) },
        } as never;
      if (reviewModels) return { sessionId: id, configOptions: reviewModelOptions(state.model) } as never;
      if (trae && lateEffort && process.env.FAKE_LATE_EFFORT_ANNOUNCE)
        setTimeout(() => void conn.sessionUpdate({ sessionId: id, update: { sessionUpdate: "config_option_update", configOptions: traeOptions(state.model) } } as never), Math.max(0, lateEffort - (Date.now() - startedAt)) + 30);
      // FAKE_LAUNCHED=model:effort: the session starts on them (an adapter given a launch-time config) and says so in models.currentModelId.
      const launched = process.env.FAKE_LAUNCHED?.split(":");
      if (trae && launched) {
        state.model = launched[0];
        return { sessionId: id, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "default" }] }, models: { currentModelId: launched[0] + "[" + launched[1] + "]", availableModels: [] }, configOptions: traeOptions(launched[0]) } as never;
      }
      if (trae && !process.env.FAKE_NO_MODELS) return { sessionId: id, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "default" }] }, configOptions: traeOptions(state.model) } as never;
      return { sessionId: id, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "default" }, { id: "read-only", name: "ro" }] } };
    },
    async setSessionConfigOption(p: { configId: string; value: unknown }) {
      if (configMode && p.configId === "permission") {
        state.mode = String(p.value);
        return { configOptions: permissionOptions() } as never;
      }
      if (p.configId === "model") state.model = String(p.value);
      return { configOptions: reviewModels ? reviewModelOptions(state.model) : traeOptions(state.model) } as never;
    },
    async resumeSession(p: { sessionId: string; mcpServers?: McpServer[]; cwd?: string }) {
      if (process.env.FAKE_RESUME_FAIL) throw RequestError.internalError({ details: "session cannot be resumed" });
      sessions.set(p.sessionId, p.mcpServers ?? []);
      if (p.cwd) cwds.set(p.sessionId, p.cwd);
      resumed.add(p.sessionId);
      return { modes: { currentModeId: "default", availableModes: [{ id: "default", name: "default" }] }, ...(trae ? { configOptions: traeOptions(state.model) } : {}) } as never;
    },
    async setSessionMode(p: { modeId: string }) {
      state.mode = p.modeId;
      return {};
    },
    async extMethod(method: string, params: Record<string, unknown>) {
      if (method === "session/set_model") state.model = String(params.modelId);
      // FAKE_STEER: takes words mid-turn the way codex-acp's `_session/steering` does.
      if (method === "_session/steering") {
        if (!process.env.FAKE_STEER) throw Object.assign(new Error("Method not found"), { code: -32601 });
        const id = String(params.sessionId);
        if (!inTurn.has(id) || gateWithoutSteering.has(id)) return { outcome: "promptRequired" };
        const text = ((params.prompt as { text?: string }[]) ?? []).map((b) => b.text ?? "").join("");
        if (process.env.FAKE_STEER_LOG) appendFileSync(process.env.FAKE_STEER_LOG, JSON.stringify(text) + "\n");
        steeredIn.set(id, [...(steeredIn.get(id) ?? []), ...[...text.matchAll(/本人（[^）]*）：([^\n]*)/g)].map((m) => m[1])]);
        return { outcome: "injected" };
      }
      return {};
    },
    async authenticate() {
      return {};
    },
    async deleteSession(p: { sessionId: string }) {
      if (process.env.FAKE_EXIT_ON_DELETE) setTimeout(() => process.exit(0), 50).unref();
      if (process.env.FAKE_DELETE_DELAY_MS) await new Promise(r => setTimeout(r, Number(process.env.FAKE_DELETE_DELAY_MS)));
      if (process.env.FAKE_DELETE_FAIL_FILE && existsSync(process.env.FAKE_DELETE_FAIL_FILE))
        throw new RequestError(-32603, "Internal error", { details: "session still active" });
      if (process.env.FAKE_DELETE_LOG) appendFileSync(process.env.FAKE_DELETE_LOG, p.sessionId + "\n");
      if (process.env.FAKE_HISTORY_ROOT) {
        const from = join(process.env.FAKE_HISTORY_ROOT, "sessions", `rollout-${p.sessionId}.jsonl`);
        if (existsSync(from)) {
          const archived = join(process.env.FAKE_HISTORY_ROOT, "archived_sessions");
          mkdirSync(archived, { recursive: true });
          renameSync(from, join(archived, `rollout-${p.sessionId}.jsonl`));
        }
      }
      return {};
    },
    async cancel(p) { cancelLong(p.sessionId); },
    async prompt(p) {
      const prompt = p.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
      if (process.env.FAKE_USAGE_FILE) {
        const count = (n: number) => ({ input_tokens: 10 * n, output_tokens: n, cached_input_tokens: 5 * n, total_tokens: 11 * n });
        const payload = { thread_id: p.sessionId, turn_id: "turn-b", turn_token_usage: count(2), thread_token_usage: count(7) };
        appendFileSync(process.env.FAKE_USAGE_FILE, JSON.stringify({ type: "token_usage_record", timestamp: new Date().toISOString(), payload }) + "\n");
        if (process.env.FAKE_USAGE_FAIL) throw RequestError.internalError({ details: "interrupted" });
      }
      // FAKE_PROMPT_LOG=file: each turn's prompt, one JSON string a line (what the host sent).
      if (process.env.FAKE_PROMPT_LOG) appendFileSync(process.env.FAKE_PROMPT_LOG, JSON.stringify(prompt) + "\n");
      const say = (text: string) => conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
      if (process.env.FAKE_MODE === "quota") {
        await say(prompt === "/usage" ? "Unknown skill: usage" : "unexpected command");
        return { stopReason: "end_turn" };
      }
      const scenario = { p, prompt, say, conn, sessions, cwds, fixScripts, resumed, state };
      if (process.env.FAKE_MODE === "channel-a") return (await import("./scenarios/channel-a-agent.ts")).channelA(scenario);
      if (process.env.FAKE_MODE === "situation") return startSituation(scenario);
      if (process.env.FAKE_MODE === "long") return longTask(scenario);
      if (process.env.FAKE_MODE === "uidesign") return designUI(scenario);
      if (process.env.FAKE_MODE === "uidesign-proto") return prototypeUI(scenario);
      if (process.env.FAKE_MODE === "mcp-names") {
        await say(JSON.stringify((sessions.get(p.sessionId) ?? []).map((server) => server.name)));
        return { stopReason: "end_turn" };
      }
      if (process.env.FAKE_MODE === "peer-gate") {
        let status = 0;
        try { runAcme(); } catch (e) { status = (e as { status: number }).status; }
        await say(JSON.stringify({ url: process.env.OMEM_URL, path: process.env.PATH, status }));
        return { stopReason: "end_turn" };
      }
      if (process.env.FAKE_MODE === "permission") {
        // FAKE_ABORT_ON_REJECT: like codex, a refused operation ends the turn as cancelled; what omem sends next is answered.
        if (process.env.FAKE_ABORT_ON_REJECT && prompt.startsWith("[omem]")) {
          await say(JSON.stringify({ continued: prompt }));
          return { stopReason: "end_turn" };
        }
        // `announce`: report the tool call first, then ask by its id alone, as Codex-based adapters do for a file change.
        const { announce, ...asked } = JSON.parse(prompt);
        if (announce) await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call", ...announce } });
        const response = await conn.requestPermission({ ...asked, sessionId: p.sessionId });
        if (process.env.FAKE_ABORT_ON_REJECT && !(response.outcome.outcome === "selected" && response.outcome.optionId !== "no")) return { stopReason: "cancelled" };
        if (process.env.FAKE_EXEC_ACME && response.outcome.outcome === "selected" && response.outcome.optionId === "yes") {
          const output = runAcme();
          await say(JSON.stringify({ ...response.outcome, output }));
        } else await say(JSON.stringify(response.outcome));
        return { stopReason: "end_turn" };
      }
      if (process.env.FAKE_MODE === "eval") return evaluate(scenario);
      if (process.env.FAKE_MODE === "replay-judge") return judgeReplay(scenario);
      // FAKE_QUOTA=1: Codex with the plan's quota spent (the message as text, then "Internal error" with codexErrorInfo).
      if (process.env.FAKE_MODE === "telemetry") {
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "THOUGHT_MARKER" } } });
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tele-tool", title: "read_file ARGUMENT_MARKER", kind: "read", status: "in_progress", rawInput: { path: "ARGUMENT_MARKER" } } });
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tele-tool", status: "completed", rawOutput: "OUTPUT_MARKER" } });
        await say("TEXT_MARKER");
        return { stopReason: "end_turn" };
      }
      // FAKE_UNFINISHED=<text>: a turn that queries and stops there, that text (a leaked tool call, or nothing) instead of its
      // answer. Told to go on, it answers; with FAKE_UNFINISHED_ALWAYS it stops short again.
      if (process.env.FAKE_UNFINISHED !== undefined && (process.env.FAKE_UNFINISHED_ALWAYS || !prompt.includes("查到一半就停了"))) {
        await say("我先核对一下编号。");
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "half", title: "search", status: "in_progress" } });
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "half", status: "completed" } });
        if (process.env.FAKE_UNFINISHED) await say(process.env.FAKE_UNFINISHED);
        return { stopReason: "end_turn" };
      }
      // FAKE_MODE=cancelled: ends the turn as cancelled by itself, as an agent does when a restart signals it.
      if (process.env.FAKE_MODE === "cancelled") {
        await say("改了一半");
        return { stopReason: "cancelled" };
      }
      // FAKE_REFUSAL=1: Claude Code's provider safeguards decline the request (stopReason "refusal", the API error as text).
      if (process.env.FAKE_REFUSAL === "1") {
        await say("\n\n> **Notice:** Model's safeguards stopped the response above · continuing once with that noted\n\n");
        await say("API Error: Model's safeguards flagged this message (https://www.anthropic.com/legal/aup). This sometimes happens with safe, normal conversations.\n\nThis request was blocked as our automated systems flagged that it may violate Anthropic's Terms of Service restrictions on developing competing model products.");
        return { stopReason: "refusal" };
      }
      if (process.env.FAKE_REMOTE_TIMEOUT) throw RequestError.internalError("Local wait timed out (opened). Remote task completion is not confirmed.");
      if (process.env.FAKE_MODEL_RESTRICTION) {
        if (process.env.FAKE_MODEL_RESTRICTION === "after-tool") await conn.sessionUpdate({ sessionId: p.sessionId, update: {
          sessionUpdate: "tool_call", toolCallId: "before-restriction", title: "Write a fixture", kind: "edit", status: "completed",
        } });
        throw RequestError.internalError({ message: "Your access to this model has been temporarily restricted due to repeated violations of our Community Guidelines in your requests. Access will be restored after 8:00 AM Beijing Time the following day. In the meantime, you can switch to another model to continue using the service. (983)", trae_error_info: "badRequest", additional_details: null, turn_id: "synthetic-turn", will_retry: false });
      }
      if (process.env.FAKE_QUOTA === "1") {
        const message = "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again in 2 hours.";
        await say(`${message}\n\n`);
        throw RequestError.internalError({ message, codexErrorInfo: "usageLimitExceeded" });
      }
      if (process.env.FAKE_QUOTA === "text" || process.env.FAKE_QUOTA === "text-split") {
        const notice = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
        if (process.env.FAKE_QUOTA === "text-split") {
          await say(notice);
          await say(" Resets in 1h9m34s.");
        } else await say(`${notice} Resets in 1h9m34s.`);
        return { stopReason: "end_turn" };
      }
      // FAKE_DIE=1: the agent process dies in the middle of a turn (a crash, OOM kill).
      if (process.env.FAKE_TLS_DISCONNECT === "1") {
        await say("我先看一下……");
        throw RequestError.internalError({ message: "Client network socket disconnected before secure TLS connection was established" });
      }
      // FAKE_DIE=signal: killed by a signal, as when a restart of the service stops its children first.
      if (process.env.FAKE_DIE === "signal") {
        await say("我先看一下……");
        setTimeout(() => process.kill(process.pid, "SIGKILL"), 20);
        await new Promise(() => {});
      }
      if (process.env.FAKE_DIE === "1") {
        await say("我先看一下……");
        setTimeout(() => process.exit(1), 20);
        await new Promise(() => {});
      }
      if (process.env.FAKE_USAGE) {
        const values = process.env.FAKE_USAGE.split(",").map(Number);
        const used = values[Math.min(turns.get(p.sessionId) ?? 0, values.length - 1)];
        if (Number.isFinite(used)) await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "usage_update", used, size: 1000 } });
        if (process.env.FAKE_OTHER_USAGE) await conn.sessionUpdate({ sessionId: "unrelated-session", update: { sessionUpdate: "usage_update", used: 950, size: 1000 } });
      }
      // review-lead picking the checks of a delegation that goes by rounds (the tasks mode plans its own stages).
      if (prompt.includes("# 决定这次评审看什么") && process.env.FAKE_MODE !== "tasks") return planReviewTurn(scenario);
      if (process.env.FAKE_MODE === "device-work" || process.env.FAKE_MODE === "device-platform" || process.env.FAKE_MODE === "device-lark") return workOnDevice(scenario);
      if (process.env.FAKE_MODE === "board") return updateBoard(scenario);
      if (process.env.FAKE_MODE === "wiki") return writeWiki(scenario);
      if (process.env.FAKE_MODE === "wiki-world") return wikiWorld(scenario);
      if (process.env.FAKE_MODE === "erase") return rewriteErased(scenario);
      if (process.env.FAKE_MODE === "memory") return rememberRules(scenario);
      if (process.env.FAKE_MODE === "archive") return archive(scenario);
      if (process.env.FAKE_MODE === "design") return design(scenario);
      if (process.env.FAKE_MODE === "tasks") return runTasks(scenario);
      if (process.env.FAKE_MODE === "round-sync") return syncRound(scenario);
      if (process.env.FAKE_MODE === "uidesign-fix") return fixUI(scenario);
      if (process.env.FAKE_MODE === "review") return reviewCode(scenario);
      if (process.env.FAKE_MODE === "tab-plan") return planTabs(scenario);
      if (process.env.FAKE_MODE === "first-look" || (process.env.FAKE_MODE === "mention" && prompt.includes("# 帮你回复："))) return firstLook(scenario);
      if (process.env.FAKE_MODE === "work-state") return reportWorkState(scenario);
      if (process.env.FAKE_MODE === "mention") return handleMention(scenario);
      if (process.env.FAKE_MODE === "dream") return dream(scenario);
      if (process.env.FAKE_MODE === "aware") return awareness(scenario);
      if (echo) {
        // FAKE_MOCK_PROPOSE=<file>: a JSON array of propose_mock_change arguments; each turn takes the first one and
        // proposes it from inside this run, so the proposal belongs to the run's Mock conversation (extension e2e).
        const queueFile = process.env.FAKE_MOCK_PROPOSE;
        const queued = queueFile && existsSync(queueFile) ? (JSON.parse(readFileSync(queueFile, "utf8")) as Record<string, unknown>[]) : [];
        if (queueFile && queued.length) {
          const args = queued.shift()!;
          writeFileSync(queueFile, JSON.stringify(queued));
          const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
          const client = new Client({ name: "fake-mock", version: "1" });
          await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
          try {
            const direct = new Set((await client.listTools()).tools.map((t) => t.name));
            const r = await client.callTool(direct.has("propose_mock_change") ? { name: "propose_mock_change", arguments: args } : { name: "omem_call", arguments: { tool: "propose_mock_change", args } });
            if (r.isError) throw new Error("propose_mock_change failed: " + JSON.stringify(r.content));
          } finally {
            await client.close();
          }
        }
        await say(JSON.stringify({ session: p.sessionId, resumed: resumed.has(p.sessionId), system: systems.get(p.sessionId) ?? null, prompt }));
        return { stopReason: "end_turn" };
      }
      if (process.env.FAKE_MODE === "background") {
        const n = (turns.get(p.sessionId) ?? 0) + 1;
        turns.set(p.sessionId, n);
        if (process.env.FAKE_EXEC_ACME) {
          const { outcome } = await conn.requestPermission({
            sessionId: p.sessionId,
            toolCall: { toolCallId: "acme-" + n, kind: "execute", rawInput: { command: ["acme", "write"] } },
            options: [{ kind: "allow_once", optionId: "yes", name: "allow" }, { kind: "reject_once", optionId: "no", name: "reject" }],
          });
          const commandResult = outcome.outcome === "selected" && outcome.optionId === "yes" ? runAcme() : "refused";
          await say(JSON.stringify({ session: p.sessionId, turn: n, commandResult }));
          return { stopReason: "end_turn" };
        }
        if (delay) await new Promise((r) => setTimeout(r, delay));
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
        const result = await client.callTool({ name: "search", arguments: { query: "虚构测试材料" } });
        // An ingest fact without evidence is rejected and records the owning run.
        await client.callTool({ name: "remember", arguments: { kind: "fact", content: "项目 A 每周二执行检查。" } });
        await client.close();
        if (result.isError) throw new Error("MCP search failed");
        await say(JSON.stringify({ session: p.sessionId, turn: n, prompt }));
        return { stopReason: "end_turn" };
      }
      if (fixed !== undefined) {
        // FAKE_QUIET: first say nothing is to be posted (stay_quiet), the way a real agent would, then
        // the fixed text; a refusal is said too, so a test sees it.
        if (process.env.FAKE_QUIET) {
          const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
          const client = new Client({ name: "fake", version: "1" });
          await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
          const direct = (await client.listTools()).tools.some((t) => t.name === "stay_quiet");
          const args = { reason: process.env.FAKE_QUIET, ...(process.env.FAKE_QUIET_STATE ? { state: process.env.FAKE_QUIET_STATE } : {}) };
          const r = await client.callTool(direct ? { name: "stay_quiet", arguments: args } : { name: "omem_call", arguments: { tool: "stay_quiet", args } });
          await client.close();
          if (r.isError) await say(`stay_quiet 不能用：${(r.content as { text?: string }[]).map((c) => c.text ?? "").join("")}\n\n`);
          // FAKE_EMPTY_STREAM=1: a provider that fails the empty final message after stay_quiet.
          if (process.env.FAKE_EMPTY_STREAM === "1") throw RequestError.internalError({ message: "stream disconnected before completion: llm response empty stream", will_retry: false });
        }
        // FAKE_STREAM_CUT=1: the upstream model stream breaks off mid-answer (the backend process lives on).
        if (process.env.FAKE_STREAM_CUT === "1") {
          await say("我先看一下……");
          throw RequestError.internalError({ message: "stream disconnected before completion: upstream connect error", will_retry: false });
        }
        await say(fixed);
        return { stopReason: "end_turn" };
      }
      if (stall === "before") {
        await say("Skill descriptions were shortened to fit the 2% skills context budget. TRAE can still see every skill.");
        await say("Warning: Model metadata for `m9` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.");
        await new Promise(() => {});
      }
      if (stall === "after") {
        await say("我先看一下材料。");
        await new Promise(() => {});
      }
      // FAKE_STALL=notices: startup warnings in the same chunk as the first real sentence; a later "Warning:" is the model's.
      if (stall === "notices") {
        await say("Warning: Failed to update built-in plugin marketplace `demo-plugins`: git ls-remote failed with exit status 126\n\nWarning: 无法访问 Git 仓库 `git@git.example.com:demo/plugins.git`，请确认该仓库权限或地址。\n\n我先看一下材料。");
        // Claude Code says this once per hook that did not answer, between a tool call and its permission request.
        await say("\n\n> **Warning:** A hook gave no usable answer, so it didn't check this action.\n\n\n\n> **Warning:** A hook gave no usable answer, so it didn't check this action.\n\n");
        await say("\n\nWarning: 这个改动会影响线上配置。");
        return { stopReason: "end_turn" };
      }
      if (stall === "tool") {
        await say("跑一下测试。");
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t-stuck", title: "npx vitest run", kind: "execute", status: "in_progress" } });
        await new Promise(() => {});
      }
      // FAKE_STALL=slow-command: a command that prints nothing for FAKE_TOOL_MS, then finishes and the turn ends.
      // FAKE_TOOL_KIND changes the tool call's kind (a silent read is not a command).
      // FAKE_STALL=late-input: like Claude's adapter, a call announced with rawInput {} whose arguments come in a later update.
      if (stall === "late-input") {
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t-late", title: "omem: omem_call", kind: "other", status: "pending", rawInput: {} } });
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "t-late", rawInput: { tool: "recall", args: { query: "差旅报销", note: "x".repeat(5000) } } } });
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "t-late", status: "completed", rawOutput: "找到 2 条" } });
        await say("查好了");
        return { stopReason: "end_turn" };
      }
      if (stall === "slow-command") {
        await say("构建一下。");
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t-slow", title: "cargo build --release", kind: (process.env.FAKE_TOOL_KIND ?? "execute") as "execute", status: "in_progress" } });
        await new Promise((r) => setTimeout(r, Number(process.env.FAKE_TOOL_MS ?? 0)));
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "t-slow", status: "completed" } });
        await say("构建完了");
        return { stopReason: "end_turn" };
      }
      // FAKE_STALL=cancelled: the agent ends the turn as cancelled by itself (as on a stop signal).
      if (stall === "cancelled") {
        await say("我先看一下材料。");
        return { stopReason: "cancelled" };
      }
      if (queueMs && trae) {
        const status = (state: string, position?: number) => conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "session_info_update", _meta: { trae: { queueStatus: { state, position, message: state === "ready" ? undefined : `排在第 ${position} 位` } } } } as never });
        await status("queued", 3);
        await new Promise((r) => setTimeout(r, queueMs / 2));
        await status("waiting", 1);
        await new Promise((r) => setTimeout(r, queueMs / 2));
        await status("ready");
        await say(`queued-ok ${state.model}`);
        return { stopReason: "end_turn" };
      }
      if (queueMs) {
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "queue_begin", position: 3 } as never });
        await new Promise((r) => setTimeout(r, queueMs));
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "queue_end" } as never });
        await say("queued-ok");
        return { stopReason: "end_turn" };
      }
      if (process.env.FAKE_MODE === "search-log") {
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-search-log", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
        try {
          for (const step of JSON.parse(process.env.FAKE_SEARCH_STEPS ?? "[]")) {
            const { expectText, expectError, ...call } = step;
            const result = await client.callTool(call);
            if (!!result.isError !== !!expectError) throw new Error(expectError ? "工具调用应当被拒绝" : JSON.stringify(result.content));
            if (expectText && !JSON.stringify(result.content).includes(expectText)) throw new Error(`工具结果缺少 ${expectText}`);
          }
        } finally { await client.close(); }
        await say(process.env.FAKE_SEARCH_ANSWER ?? "查好了。");
        return { stopReason: "end_turn" };
      }
      // FAKE_MODE=gap: a turn that spans a restart of omem (test/kernel/agent/agent-host.test.ts). It says a first part,
      // waits for FAKE_GAP_FILE, then (FAKE_GAP_ASK) asks a permission and calls omem's search, and
      // answers with what it got and which process it is.
      if (process.env.FAKE_MODE === "host-network") {
        const { request } = await import("node:http");
        const read = (path: string) => new Promise<string>((resolve, reject) => {
          const req = request({ socketPath: process.env.FAKE_NETWORK_SOCKET, path: process.env.FAKE_NETWORK_URL + path }, res => {
            let text = "";
            res.on("data", d => text += String(d)); res.on("end", () => resolve(text)); res.on("error", reject);
          });
          req.on("error", reject); req.end();
        });
        const first = await read("/stream");
        const second = await read("/after");
        await say(JSON.stringify({ first, second, pid: process.pid }));
        return { stopReason: "end_turn" as const };
      }
      if (process.env.FAKE_MODE === "gap") {
        gapPrompts++;
        await say("第一段：读过材料。");
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "g1", title: "mcp__omem__search", kind: "search", status: "in_progress" } });
        const until = Date.now() + 120_000;
        while (process.env.FAKE_GAP_FILE && !existsSync(process.env.FAKE_GAP_FILE) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
        let permission = "";
        let relay: { status: number; body: string } | undefined;
        if (process.env.FAKE_RELAY_URL) {
          const result = await fetch(process.env.FAKE_RELAY_URL, { headers: { authorization: "Bearer " + process.env.OPENAI_API_KEY } });
          relay = { status: result.status, body: await result.text() };
        }
        if (process.env.FAKE_GAP_ASK) {
          const { outcome } = await conn.requestPermission({ sessionId: p.sessionId, toolCall: { toolCallId: "g0", kind: "other", title: "看一眼" }, options: [{ kind: "allow_once", optionId: "yes", name: "allow" }, { kind: "reject_once", optionId: "no", name: "reject" }] });
          permission = outcome.outcome === "selected" ? outcome.optionId : outcome.outcome;
        }
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-gap", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
        const found = (await client.callTool({ name: "search", arguments: { query: "虚构测试材料" } })) as { isError?: boolean; content?: { text?: string }[] };
        await client.close();
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "g1", status: "completed" } });
        await say("\n第二段：" + JSON.stringify({ pid: process.pid, prompts: gapPrompts, toolError: !!found.isError, search: found.content?.[0]?.text?.slice(0, 80) ?? "", permission, ...(relay ? { relay } : {}), url: server.env.find((e) => e.name === "OMEM_URL")?.value ?? "" }));
        return { stopReason: "end_turn" };
      }
      if (process.env.FAKE_PAIR_HOME) {
        const home = process.env.FAKE_PAIR_HOME;
        const key = [...prompt.matchAll(/@pair ([a-z-]+)/g)].at(-1)?.[1] ?? "default";
        const second = prompt.includes("# Pair 第二个回答");
        const merge = prompt.includes("# Pair 双答合成");
        const scout = !second && !merge && prompt.includes("# 帮查任务");
        const check = prompt.includes("# 交卷检查");
        const watching = prompt.includes("# Pair 看进展");
        const revision = prompt.includes("# Pair 补查");
        const restyle = prompt.includes("# Pair 改稿");
        const gate = async (part: string) => {
          const path = join(home, `${key}.${part}`);
          writeFileSync(path + ".ready", "");
          const until = Date.now() + 30_000;
          while (!existsSync(path + ".go")) {
            if (Date.now() > until) throw Error("假 Pair 门闩未放行");
            await new Promise(r => setTimeout(r, 15));
          }
        };
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-pair", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
        const call = async (name: string, args: Record<string, unknown> = {}) => {
          const result = await client.callTool({ name, arguments: args });
          appendFileSync(join(home, "pair-tools.jsonl"), JSON.stringify({ key, scout, check, watching, revision, second, merge, name, result }) + "\n");
          return result;
        };
        appendFileSync(join(home, "pair-turns.jsonl"), JSON.stringify({ key, scout, check, watching, revision, restyle, second, merge, prompt, sessionId: p.sessionId, pid: process.pid }) + "\n");
        const ref = /@ref (src:[A-Za-z0-9_-]+)/.exec(prompt)?.[1];
        const answer = "原回答：退款需三天。" + (prompt.includes("@long") ? "退款时间按工作日计算，处理范围包含普通订单和取消订单；申请时需要提供订单号，并核对款项状态及收款账户。遇到金额不一致时要联系人工处理，跨月退款仍以申请日为起点。" : "");
        if (revision) appendFileSync(join(home, "pair-revisions.jsonl"), JSON.stringify({ key, prompt }) + "\n");
        try {
          if (second) {
            const tools = (await client.listTools()).tools.map(t => t.name);
            appendFileSync(join(home, "pair-second-tools.jsonl"), JSON.stringify({ key, tools }) + "\n");
            for (const name of ["remember", "write_page", "upsert_item", "lark_send", "run_agent", "run_command", "browser_act", "pair_progress", "pair_merge", "request_command_approval"])
              await call(name, {});
            if (ref) await call("read_source", { source: ref });
            await gate("second");
            if (prompt.includes("@second-fail")) throw Error("假第二答失败");
            await say("第二答：退款需要七天。依据是退款规则。");
          } else if (merge) {
            if (prompt.includes("@merge-gate")) await gate("merge");
            if (prompt.includes("@merge-fail")) throw Error("假合成失败");
            if (ref) await call("read_source", { source: ref });
            if (!prompt.includes("@no-summary")) {
              const summary = prompt.includes("@agree") ? { agreed: 2, oneSided: 0, conflicts: 0, resolved: 0, unresolved: 0 }
                : prompt.includes("@one-side") ? { agreed: 1, oneSided: 1, conflicts: 0, resolved: 1, unresolved: 0 }
                : { agreed: 1, oneSided: 0, conflicts: 2, resolved: 1, unresolved: 1 };
              await call("pair_merge", summary);
            }
            await say("最终回答：退款需要七天。两个回答不一致的地方：人工订单仍需补充材料核对。");
          } else if (watching) {
            await call("pair_progress");
            const lookNo = /看进展（第 (\d+) 次）/.exec(prompt)?.[1] ?? "1";
            await gate(`watch-${lookNo}`);
            const path = join(home, `${key}.watch-verdict`);
            const verdict = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { verdict: "ok", text: "按提问核对原文，进展正常" };
            await call("pair_look", verdict);
            if (prompt.includes("@watch-gate-after")) await gate(`after-${lookNo}`);
            await say("看进展结束");
          } else if (scout) {
            await call("pair_progress");
            const outside = /@outside (src:[A-Za-z0-9_-]+)/.exec(prompt)?.[1];
            if (outside) { await call("read_source", { source: outside }); await call("pair_note", { ref: outside, why: "范围外材料" }); }
            await gate("scout");
            if (prompt.includes("@scout-fail")) throw Error("假帮查失败");
            if (ref) await call("pair_note", { ref, why: "这条规则限定退款需要七天" });
            await say("帮查结束");
          } else if (check) {
            await call("pair_progress");
            if (ref) await call("read_source", { source: ref });
            await gate("check");
            if (prompt.includes("@check-fail")) throw Error("假检查失败");
            const pass = prompt.includes("@check-pass");
            await call("pair_verdict", { items: [1, 2, 3, 4, 5].map(item => ({
              item, result: item === 2 && !pass ? "no" : "yes",
              ...(item === 2 && !pass ? { gap: "退款天数与规则不一致", basis: ref ?? "提问要求退款天数", severity: prompt.includes("@check-minor") ? "minor" : "must" } : {}),
            })) });
            await say("检查结束");
          } else if (restyle) {
            if (prompt.includes("@restyle-gate")) await gate("restyle");
            await say(prompt.includes("@restyle-same") ? answer.slice(0, -1) : answer.replace("原回答：退款需三天。", prompt.includes("@restyle-new") ? "共 412 笔。" : "三天退款。\n\n"));
          } else if (revision) {
            if (prompt.includes("@revision-gate")) await gate("revision");
            if (prompt.includes("@revision-fail")) throw Error("假补答失败");
            if (prompt.includes("@same")) await say(answer);
            else if (prompt.includes("@quiet")) { await say("清单 2 的 must 不采纳：这个规则不适用于提问的订单类型。"); await call("stay_quiet", { reason: "原回答已经包括这个限制" }); }
            else await say(prompt.includes("改好的完整回答") ? `退款需要七天。${prompt.includes("@revision-new") ? "共 412 笔。" : ""}` : "补充：退款需要七天。");
          } else {
            inTurn.add(p.sessionId);
            if (ref && prompt.includes("@seen")) await call("read_source", { source: ref });
            if (prompt.includes("@work-gate")) await gate("work");
            if (prompt.includes("@next-tool")) await call("search", { query: "项目 A 退款" });
            if (prompt.includes("@work-quiet")) await call("stay_quiet", { reason: "这一轮选择不回" });
            await say(answer);
          }
        } finally { inTurn.delete(p.sessionId); await client.close(); }
        return { stopReason: "end_turn" };
      }
      if (threadMode) {
        const front = frontGate && prompt.includes("# 这次的新消息");
        if (front) {
          const words = prompt.slice(prompt.lastIndexOf("# 这次的新消息"));
          const script = /@front-(pass|stop|empty|fail|read|work|split|hand|wait|login)/.exec(words)?.[1];
          if (script === "fail") throw Error("假前台启动失败");
          // Still thinking until the host closes this session.
          if (script === "wait") { writeFileSync(join(frontGate, "front-wait.ready"), ""); await new Promise(() => {}); }
          if (script && script !== "empty") {
            const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
            const client = new Client({ name: "fake-front", version: "1" });
            await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
            try {
              const id = /正在处理的(?:对话轮|规则运行)（([^）]+)）/.exec(prompt)?.[1];
              const target = /@target (\w+)/.exec(words)?.[1];
              const name = { pass: "pass_to_turn", stop: "stop_turn", read: "read_run", work: "work_status", split: "start_separate", hand: "hand_to_assistant", login: "use_owner_login" }[script as "pass" | "stop" | "read" | "work" | "split" | "hand" | "login"];
              const args = script === "pass" ? { run_id: target } : script === "stop" ? { reason: "发送人明确要求停止", run_id: target }
                : script === "split" ? { title: "核对账单" } : script === "hand" || script === "login" ? {} : { run_id: id };
              const tools = (await client.listTools()).tools.map(t => t.name);
              const call = async () => {
                const res = await client.callTool({ name, arguments: args });
                return (res.isError ? "拒绝：" : "") + (res.content as { text?: string }[]).map(c => c.text ?? "").join("");
              };
              const answer = await call();
              if (script === "pass") await call();
              if (process.env.FAKE_TOOL_LOG) appendFileSync(process.env.FAKE_TOOL_LOG, JSON.stringify({ name, answer, tools }) + "\n");
              await say(answer);
            } finally { await client.close(); }
          } else if (!script) await say("已经核对退款记录，正在复查差异。");
          return { stopReason: "end_turn" };
        }
        const n = (turns.get(p.sessionId) ?? 0) + 1;
        turns.set(p.sessionId, n);
        inTurn.add(p.sessionId);
        const interim = process.env.FAKE_THREAD_SAY;
        if (interim && n === 1) {
          const server = sessions.get(p.sessionId)![0] as Extract<McpServer, { command: string }>;
          const client = new Client({ name: "fake", version: "1" });
          await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
          try {
            const result = await client.callTool({ name: "say", arguments: { text: interim } });
            if (result.isError) throw new Error(JSON.stringify(result.content));
          } finally { await client.close(); }
          const sayGate = process.env.FAKE_THREAD_GATE;
          // FAKE_THREAD_COMMAND=1: a command runs after the interim message until "<gate>.cmd" exists.
          if (sayGate && process.env.FAKE_THREAD_COMMAND) {
            await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "cmd-wait", title: "sample-cli job status", kind: "execute", status: "in_progress", rawInput: { command: "sample-cli job status" } } });
            while (!existsSync(sayGate + ".cmd")) await new Promise((r) => setTimeout(r, 25));
            await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "cmd-wait", status: "completed", rawOutput: "done" } });
          }
          while (sayGate && !existsSync(sayGate)) await new Promise((r) => setTimeout(r, 25));
        }
        const part = prompt.split(/^# (?:本人|[^\n]+的)新消息$/m).at(-1)!;
        const gate = frontGate && /@hold ([a-z-]+)/.exec(part)?.[1];
        const viaTool: string[] = [];
        try {
          if (frontGate && gate) {
            if (gate.startsWith("next-")) gateWithoutSteering.add(p.sessionId);
            const path = join(frontGate, gate);
            appendFileSync(path + ".ready", "");
            const until = Date.now() + 20_000;
            while (!existsSync(path + ".go")) {
              if (Date.now() >= until) throw Error("测试未放行工作轮");
              await new Promise(r => setTimeout(r, 15));
            }
            if (gate === "next-tool") {
              const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
              const client = new Client({ name: "fake-steer-tool", version: "1" });
              await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
              try {
                const result = await client.callTool({ name: "search", arguments: { query: "项目 A" } });
                const resultText = (result.content as { text?: string }[]).map(c => c.text ?? "").join("\n");
                viaTool.push(...[...resultText.matchAll(/本人（[^）]*）：([^\n]*)/g)].map(m => m[1]));
              } finally { await client.close(); }
            }
          }
          if (frontGate && /@ask-fail/.test(part)) throw Error("假工作轮失败");
          if (delay) await new Promise((r) => setTimeout(r, delay));
        } finally {
          inTurn.delete(p.sessionId);
          gateWithoutSteering.delete(p.sessionId);
        }
        const steered = [...(steeredIn.get(p.sessionId) ?? []), ...viaTool];
        steeredIn.delete(p.sessionId);
        const msgs = [...part.matchAll(/本人（[^）]*）：([^\n]*)/g)].map((m) => m[1]);
        const role = /# 角色：([^\n]*)/.exec(prompt)?.[1] ?? "";
        const text = JSON.stringify({ session: p.sessionId, turn: n, resumed: resumed.has(p.sessionId), cold: prompt.includes("# 会话背景"), msgs, role, summary: /## 本会话到目前为止的摘要\n\n([^\n]*)/.exec(prompt)?.[1] ?? null, context: prompt.includes("的上下文，"), memories: [...part.matchAll(/- mem:(\w+)/g)].map((m) => m[1]), woken: prompt.includes("# 唤醒\n"), ...(steered.length ? { steered } : {}), ...(legacy || configMode ? state : {}) });
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
        return { stopReason: "end_turn" };
      }
      const message = /本人（[^）]*）：([^\n]*)/.exec(prompt.slice(prompt.lastIndexOf("# 本人新消息")))?.[1] ?? /# 任务\n\n([^\n]*)/.exec(prompt)?.[1] ?? "hello";
      const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
      const client = new Client({ name: "fake", version: "1" });
      await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
      const tools = (await client.listTools()).tools.map((t) => t.name);
      await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp__omem__search", kind: "search", status: "in_progress" } });
      const found = (await client.callTool({ name: "search", arguments: { query: message } })) as { content: { text: string }[] };
      await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } });
      await client.callTool({ name: "remember", arguments: { content: `FAKE: ${message}`, kind: "fact" } });
      await client.close();
      const text = `tools=${tools.length}; search=${found.content[0].text.slice(0, 40).replace(/\n/g, " ")}${process.env.FAKE_REPLAY_RESULT && prompt.includes("这次多给你一份做法") ? "; 候选技能已读" : ""}`;
      await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
      return { stopReason: "end_turn" };
    },
  }),
  ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(input) as ReadableStream<Uint8Array>),
);
