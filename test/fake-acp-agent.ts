/**
 * Minimal ACP agent for tests: it connects to the MCP servers the client gives
 * it, searches the knowledge base for the user's message, stores a memory and
 * answers. It exercises the real host path (ACP client, stdio MCP bridge, tool
 * tokens, run events) without a model.
 */
import { PassThrough, Readable, Writable } from "node:stream";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentSideConnection, ndJsonStream, RequestError, type McpServer } from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function runAcme() {
  return (process.platform === "win32"
    ? execFileSync("cmd.exe", ["/d", "/c", "acme write"], { encoding: "utf8" })
    : execFileSync("acme", ["write"], { encoding: "utf8" })).trim();
}

const sessions = new Map<string, McpServer[]>();
const cwds = new Map<string, string>();
/** FAKE_MODE=uidesign-fix: each session's script of turns and the turn it is at. */
const fixScripts = new Map<string, { turns: ({ write: string; text: string } | { remove: string })[][]; at: number }>();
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
  (conn) => ({
    async initialize() {
      return {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: false }, sessionCapabilities: { ...(threadMode || echo || process.env.FAKE_MODE === "tasks" || process.env.FAKE_MODE === "uidesign-proto" || process.env.FAKE_MODE === "uidesign-fix" ? { resume: {} } : {}), ...(process.env.FAKE_DELETE_LOG ? { delete: {} } : {}), ...(takesSystem ? { systemPrompt: {} } : {}) } },
        agentInfo: { name: "fake-agent", version: "1" },
      } as never;
    },
    async newSession(p) {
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
    async cancel() {},
    async prompt(p) {
      const prompt = p.prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
      // FAKE_PROMPT_LOG=file: each turn's prompt, one JSON string a line (what the host sent).
      if (process.env.FAKE_PROMPT_LOG) appendFileSync(process.env.FAKE_PROMPT_LOG, JSON.stringify(prompt) + "\n");
      const say =(text: string) => conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
      if (process.env.FAKE_MODE === "situation") {
        if (prompt.includes("这是一条持续跟进规则的开始条件")) {
          await say(JSON.stringify({ name: "开始演练", trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "演练开始" }, judge: "code" }));
        } else if (prompt.includes("窗口已到。只核对已有材料") && prompt.includes("版本 B")) {
          const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
          const client = new Client({ name: "fake-situation", version: "1" });
          await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
          try {
            const result = await client.callTool({ name: "update_situation", arguments: { summary: "已核对版本 B 的恢复。" } });
            if (result.isError) throw new Error(JSON.stringify(result.content));
            await say("交了演练小结。");
          } finally { await client.close(); }
        } else await say("已检查演练范围，依据记录在当前会话。");
        return { stopReason: "end_turn" };
      }
      // FAKE_MODE=uidesign: the design assistant (test/loops/uidesign/uidesign-briefs.test.ts). A new signal carrying
      // `UIDESIGN_CALL:<base64 of {tool, args}>` makes that one omem tool call and says what it returned;
      // the designer's answer coming back (`[设计同学]`) is acknowledged.
      if (process.env.FAKE_MODE === "uidesign") {
        const fresh = prompt.slice(Math.max(0, prompt.indexOf("## 新信号与进展")));
        const marker = /UIDESIGN_CALL:([A-Za-z0-9+/=]+)/.exec(fresh);
        if (marker) {
          const { tool, args } = JSON.parse(Buffer.from(marker[1], "base64").toString("utf8")) as { tool: string; args: Record<string, unknown> };
          const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
          const client = new Client({ name: "fake-uidesign", version: "1" });
          await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
          try {
            const result = await client.callTool({ name: tool, arguments: args });
            const text = (result.content as { type: string; text?: string }[]).map(c => c.text ?? "").join("");
            await say(JSON.stringify({ tool, isError: !!result.isError, text }));
          } finally { await client.close(); }
        } else await say(fresh.includes("[设计同学]") ? "已按设计同学的结论回群。" : "已读。");
        return { stopReason: "end_turn" };
      }
      // FAKE_MODE=uidesign-proto: the prototyper (test/loops/uidesign/uidesign-protos.test.ts). The task's last
      // `PROTO_SCRIPT:<base64 of steps>` is done in order in the session's working directory: write a
      // file, remove one, or make an omem tool call; it says the calls' results (and the session) as JSON.
      if (process.env.FAKE_MODE === "uidesign-proto") {
        const marks = [...prompt.matchAll(/PROTO_SCRIPT:([A-Za-z0-9+/=]+)/g)];
        // `{proto}` in a step stands for the prototype's id, read from the task (a standalone page's folder protos/<id>/).
        const protoId = /protos\/(udp[\w-]+)\//.exec(prompt)?.[1] ?? "";
        const script = marks.length ? Buffer.from(marks.at(-1)![1], "base64").toString("utf8").replaceAll("{proto}", protoId) : "[]";
        const steps = JSON.parse(script) as ({ write: string; text: string } | { remove: string } | { call: string; args: Record<string, unknown> })[];
        const cwd = cwds.get(p.sessionId)!;
        const results: { tool: string; isError: boolean; text: string }[] = [];
        let client: Client | null = null;
        try {
          for (const st of steps) {
            if ("write" in st) {
              mkdirSync(dirname(join(cwd, st.write)), { recursive: true });
              writeFileSync(join(cwd, st.write), st.text);
            } else if ("remove" in st) rmSync(join(cwd, st.remove), { force: true });
            else {
              if (!client) {
                const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
                client = new Client({ name: "fake-proto", version: "1" });
                await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
              }
              const r = await client.callTool({ name: st.call, arguments: st.args }, undefined, { timeout: 120_000 });
              results.push({ tool: st.call, isError: !!r.isError, text: (r.content as { type: string; text?: string }[]).map(c => c.text ?? "").join("") });
            }
          }
        } finally { await client?.close(); }
        await say(JSON.stringify({ session: p.sessionId, resumed: resumed.has(p.sessionId), results }));
        return { stopReason: "end_turn" };
      }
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
      // FAKE_MODE=eval: the evaluation set (test/evals.test.ts). A judging task is answered by rule: an
      // answer that says “新做法” meets every point and wins a comparison. Anything else is a question:
      // it searches, then does what FAKE_EVAL_PLAN (or the file FAKE_EVAL_PLAN_FILE) says — read a source, call other omem tools, run
      // `acmectl` — and answers with what each gave (and “新做法” when the task carries that note).
      if (process.env.FAKE_MODE === "eval") {
        if (process.env.FAKE_EVAL_USAGE) await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "usage_update", used: prompt.includes("# 帮查任务\n") ? 30 : 50, size: 1000 } });
        if (prompt.includes("# 这次做哪一种")) {
          // The role's own text names both kinds of task: read only the task, which starts at the question.
          const mode = prompt.slice(prompt.lastIndexOf("# 这次做哪一种"));
          if (mode.includes("判原问答最早") || mode.includes("判最后一轮")) {
            const turns = prompt.split(/^## 第 \d+ 轮$/m).slice(1);
            const solved = (turn: string) => turn.split("\n\n助理：").at(-1)?.includes("已确认出库");
            const first = turns.findIndex(solved);
            await say(mode.includes("判原问答最早") ? (first < 0 ? "未查到" : String(first + 1)) : solved(turns.at(-1) ?? "") ? "已查到" : "未查到");
            return { stopReason: "end_turn" };
          }
          const task = prompt.slice(prompt.lastIndexOf("# 问题（"));
          const section = (title: string) => task.split(`# ${title}\n\n`)[1]?.split(/\n\n# /)[0] ?? "";
          const good = (text: string) => text.includes("新做法");
          if (section("这次做哪一种").includes("逐条判要点")) {
            const ids = [...section("评分要点").matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
            const answer = section("要判的回答");
            await say(JSON.stringify({ points: ids.map((id, i) => ({ id, verdict: good(answer) ? "met" : i === 0 ? "partial" : "missed", reason: good(answer) ? "用了新做法" : "没有用新做法" })), note: "" }));
          } else {
            const [first, second] = [section("甲的回答"), section("乙的回答")];
            const round = (text: string) => Number(/共答了 \d+ 轮，第 (\d+) 轮查到/.exec(text)?.[1] ?? Infinity);
            const [x, y] = [round(first), round(second)];
            const [a, b] = [good(first), good(second)];
            await say(JSON.stringify(x !== y ? { better: x < y ? "甲" : "乙", reason: "这一份更早查到" } : { better: a === b ? "平" : a ? "甲" : "乙", reason: a === b ? "两份差不多" : "这一份用了新做法" }));
          }
          return { stopReason: "end_turn" };
        }
        const plan = JSON.parse(process.env.FAKE_EVAL_PLAN_FILE ? readFileSync(process.env.FAKE_EVAL_PLAN_FILE, "utf8") : process.env.FAKE_EVAL_PLAN ?? "{}") as { read?: string; calls?: { tool: string; args?: Record<string, unknown> }[]; commands?: string[][]; cite?: string; pair?: { read: string; calls?: { tool: string; args?: Record<string, unknown> }[]; delay?: number; afterAnswers?: number; workerDelay?: number; fail?: boolean } };
        // afterAnswers: the scout notes only once this many worker answers are in (each answer adds a line), so its note is late by construction rather than by timing.
        const answersFile = process.env.FAKE_EVAL_PLAN_FILE ? `${process.env.FAKE_EVAL_PLAN_FILE}.answers` : null;
        const message = /本人（[^）]*）：([^\n]*)/.exec(prompt.slice(prompt.lastIndexOf("# 本人新消息")))?.[1] ?? /# 任务\n\n([^\n]*)/.exec(prompt)?.[1] ?? "hello";
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const env = { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string>;
        const client = new Client({ name: "fake-eval", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env }));
        const listed = (await client.listTools()).tools.map((t) => t.name);
        let reminded = prompt.includes("# Pair 晚到的提醒");
        const call = async (tool: string, args: Record<string, unknown>) => {
          const r = (await client.callTool(listed.includes(tool) ? { name: tool, arguments: args } : { name: "omem_call", arguments: { tool, args } })) as { isError?: boolean; content?: { text?: string }[] };
          const text = `${r.isError ? "ERR " : ""}${(r.content ?? []).map((c) => c.text ?? "").join("")}`;
          reminded ||= text.includes("Pair 查到可能相关的");
          return text;
        };
        if (prompt.includes("# 帮查任务\n")) {
          try {
            await call("pair_progress", {});
            if (plan.pair?.delay) await new Promise(r => setTimeout(r, plan.pair!.delay));
            for (const until = Date.now() + 30_000; plan.pair?.afterAnswers && answersFile && Date.now() < until;) {
              if ((existsSync(answersFile) ? readFileSync(answersFile, "utf8").split("\n").filter(Boolean).length : 0) >= plan.pair.afterAnswers) break;
              await new Promise(r => setTimeout(r, 50));
            }
            if (plan.pair?.fail) throw new Error("fake scout failed");
            for (const c of plan.pair?.calls ?? []) await call(c.tool, c.args ?? {});
            if (plan.pair?.read) {
              await call("read_source", { source: plan.pair.read });
              const note = await call("pair_note", { ref: `src:${plan.pair.read}`, why: "用新做法回答", quote: "新做法" });
              if (note.startsWith("ERR")) throw new Error(note);
            }
            await say("帮查完成");
          } finally { await client.close(); }
          return { stopReason: "end_turn" };
        }
        const out: string[] = [`search=${(await call("search", { query: message })).slice(0, 40).replace(/\n/g, " ")}`];
        if (plan.pair?.workerDelay) {
          await new Promise(r => setTimeout(r, plan.pair!.workerDelay));
          await call("recall", { query: message });
        }
        if (plan.read) out.push(`read=${(await call("read_source", { source: plan.read })).replace(/\n/g, " ⏎ ").slice(0, 400)}`);
        for (const c of plan.calls ?? []) out.push(`${c.tool}=${(await call(c.tool, c.args ?? {})).replace(/\n/g, " ").slice(0, 120)}`);
        await client.close();
        for (const args of plan.commands ?? []) {
          const r = await new Promise<string>((done) => execFile("acmectl", args, { encoding: "utf8", env: { ...process.env } }, (e, stdout, stderr) => done(`${(e as { code?: number } | null)?.code ?? 0}:${stdout.trim()}${stderr.trim() ? ` !${stderr.trim()}` : ""}`)));
          out.push(`acmectl ${args.join(" ")}=${r}`);
        }
        const turn = /这是第 (\d+) 轮。/.exec(prompt)?.[1];
        const solveOn = /在第 (\d+) 轮得出结论/.exec(prompt)?.[1];
        if (turn && turn === solveOn) out.push("已确认出库");
        await say(`${out.join("\n")}${plan.cite ? `\n依据：[约定](${plan.cite})` : ""}${(prompt.includes("用新做法回答") || reminded) ? `\n新做法${reminded && plan.pair?.read ? ` [提醒出处](src:${plan.pair.read}#L1-L1)` : ""}` : ""}`);
        if (plan.pair?.afterAnswers && answersFile) appendFileSync(answersFile, "answered\n");
        return { stopReason: "end_turn" };
      }
      // Replay tests: prefer the arm that read the candidate, consistently in both blind orders.
      if (process.env.FAKE_MODE === "replay-judge") {
        const first = prompt.split("# 甲的回答\n\n")[1]?.split("# 乙的回答")[0] ?? "";
        const win = !process.env.FAKE_REPLAY_RESULT || readFileSync(process.env.FAKE_REPLAY_RESULT, "utf8").trim() !== "loss";
        const candidateFirst = first.includes("候选技能已读");
        await say(JSON.stringify({ better: candidateFirst === win ? "甲" : "乙", reason: "比较两份回答", taskType: "事实查询" }));
        return { stopReason: "end_turn" };
      }
      // FAKE_QUOTA=1: Codex with the plan's quota spent (the message as text, then "Internal error" with codexErrorInfo).
      if (process.env.FAKE_MODE === "telemetry") {
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "THOUGHT_MARKER" } } });
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tele-tool", title: "read_file ARGUMENT_MARKER", kind: "read", status: "in_progress", rawInput: { path: "ARGUMENT_MARKER" } } });
        await conn.sessionUpdate({ sessionId: p.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tele-tool", status: "completed", rawOutput: "OUTPUT_MARKER" } });
        await say("TEXT_MARKER");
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
      if (process.env.FAKE_MODE === "device-work" || process.env.FAKE_MODE === "device-platform" || process.env.FAKE_MODE === "device-lark") {
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "device-worker", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name,e.value])) } as Record<string,string> }));
        try {
          if (process.env.FAKE_MODE === "device-lark") {
            const results = [];
            const pages = new Map<string, string>();
            for (const { pageFrom, ...request } of JSON.parse(process.env.FAKE_LARK_READS!)) {
              const command: string[] | undefined = request.arguments.command;
              if (pageFrom) {
                const token = pages.get(pageFrom);
                if (!token) throw new Error(`上页的工具响应缺少 ${pageFrom} 的续页令牌`);
                command!.push("--page-token", token);
              }
              const result = await client.callTool(request);
              const text = (result.content as { text: string }[])[0].text;
              if (command?.[1] === "+chat-messages-list" && !result.isError) {
                const page = JSON.parse(text.split("\n\n", 1)[0]);
                if (page.has_more) pages.set(command[command.indexOf("--chat-id") + 1], page.page_token);
              }
              results.push({ denied: !!result.isError, text: text.slice(0, 350), truncated: text.includes("…（已截断") });
            }
            await say(JSON.stringify(results));
            return { stopReason: "end_turn" };
          }
          if (process.env.FAKE_MODE === "device-platform") {
            const servers = sessions.get(p.sessionId)!;
            const docs = servers.find(s => s.name === "reports");
            if (!docs || !("command" in docs)) throw new Error("缺少平台只读服务");
            const reports = new Client({ name: "report-reader", version: "1" });
            await reports.connect(new StdioClientTransport({ command: docs.command, args: docs.args, env: Object.fromEntries(docs.env.map(e => [e.name,e.value])) }));
            try {
              const report = await reports.callTool({name:"lookup",arguments:{}});
              const skill = await client.callTool({name:"read_skill",arguments:{name:"report-guide"}});
              const list = async (name: string, args: Record<string, string>) =>
                JSON.stringify((await client.callTool({ name, arguments: args })).content);
              const catalog = await list("list_skills", {});
              const members = (text: string) => ({ mounted: text.includes("project-guide"), hidden: text.includes("other-guide") });
              const group = members(await list("list_skills", { group: "guides" }));
              const hub = members(await list("read_skill", { name: "guides" }));
              const file = "references/check.md";
              const projectFile = await list("read_skill", { name: "project-guide", file });
              const hiddenBody = await client.callTool({ name: "read_skill", arguments: { name: "other-guide" } });
              const hiddenFile = await client.callTool({ name: "read_skill", arguments: { name: "other-guide", file } });
              const attachment = (key: string) => client.callTool({ name: "lark_read", arguments: {
                command: ["im", "+messages-resources-download", "--message-id", "om_reports", "--file-key", key],
              } });
              const saved = await attachment("file_saved");
              const pending = await attachment("file_pending");
              const moved = await attachment("file_moved");
              const externalWrite = await client.callTool({name:"lark_write",arguments:{command:["task","+create"],summary:"创建测试任务"}});
              const outside = await client.callTool({name:"remember",arguments:{space:"other",kind:"fact",content:"项目 A 每周二检查。"}});
              const offered = await client.listTools();
              await say(JSON.stringify({report:report.content,skill:skill.content,saved:saved.content,pending:pending.content,
                catalog:{global:catalog.includes("global-guide"),hidden:catalog.includes("other-guide"),group:catalog.includes("guides")},
                group,hub,projectFile,hiddenBodyDenied:!!hiddenBody.isError,hiddenFileDenied:!!hiddenFile.isError,
                moved:moved.content,movedDenied:!!moved.isError,pendingDenied:!!pending.isError,externalWriteDenied:!!externalWrite.isError,
                outsideDenied:!!outside.isError,writer:servers.some(s => s.name === "writer"),platformRead:offered.tools.some(t => t.name === "lark_read")}));
            } finally { await reports.close(); }
            return { stopReason: "end_turn" };
          }
          const read = await client.callTool({ name: "search", arguments: { query: "设备材料" } });
          const write = await client.callTool({ name: "remember", arguments: { kind: "fact", content: "项目 A 每周二检查。" } });
          if (process.env.OMEM_ARTIFACTS) writeFileSync(join(process.env.OMEM_ARTIFACTS,"核对报告.txt"),"设备材料核对完成");
          await say(JSON.stringify({ read: read.content, writeDenied: !!write.isError }));
        } finally { await client.close(); }
        return { stopReason: "end_turn" };
      }
      if (process.env.FAKE_MODE === "board") {
        const label = /^材料编号 (\w+)$/m.exec(prompt)?.[1];
        if (!label || /任务板 \w+。请对标有/.test(prompt)) {
          const board = /任务板 (\w+)。/.exec(prompt);
          if (board && prompt.includes("材料报告 autoaccept")) {
            const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
            const client = new Client({ name: "board-reviewer", version: "1" });
            await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string,string> }));
            try {
              const decisions = [...prompt.matchAll(/^本轮验收 ID：(wt\w+)$/gm)].map(m => ({ task: m[1], decision: "accept" }));
              const args = { work_id: board[1], decisions };
              const direct = (await client.listTools()).tools.some(t => t.name === "work_review");
              const result = await client.callTool(direct ? { name: "work_review", arguments: args } : { name: "omem_call", arguments: { tool: "work_review", args } });
              if (result.isError) throw new Error(JSON.stringify(result.content));
            } finally { await client.close(); }
          }
          await say("汇总已交付。");
          return { stopReason: "end_turn" };
        }
        if (label === "fail" && state.model === "m1") throw new Error("材料缺失");
        if (label === "permissions") {
          const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
          const client = new Client({ name: "board-worker", version: "1" });
          await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string,string> }));
          try {
            const listed = (await client.listTools()).tools;
            const offered = listed.map(t => t.name).join(" ") + " " + (listed.find(t => t.name === "omem_call")?.description ?? "");
            await say("工具核对：" + ["dispatch_work","work_status","work_cancel","work_review","run_agent","ask_agent","lark_send","notify","suggest_next","show"].filter(name => new RegExp(`\\b${name}\\b`).test(offered)).join(","));
          } finally { await client.close(); }
        }
        await new Promise(resolve => setTimeout(resolve, label === "slow" ? 30000 : 400));
        await say(label === "longreport" ? "材".repeat(7999) + "📄" + "料".repeat(1000) + "核验依据：材料第九行" + "文".repeat(9000) : "材料报告 " + label);
        return { stopReason: "end_turn" };
      }
      if (process.env.FAKE_MODE === "wiki") {
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-wiki", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
        try {
          const names = (await client.listTools()).tools.map(t => t.name);
          const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
          // The page's checker (src/wiki/verify.ts). FAKE_WIKI_CHECK_FILE holds how it judges: pass (default),
          // once (one finding in the first round, none after), always (a finding every round), unsure (the first round finds
          // something nobody is sure of: it should leave the page and become one of its open questions), nothing (it ends
          // without a conclusion), nothing-once (the same, until it is told so and asked again), fresh (a new finding each round).
          const control = (env: string, fallback: string) => (process.env[env] && existsSync(process.env[env]!) ? readFileSync(process.env[env]!, "utf8").trim() : fallback);
          if (names.includes("submit_level_check") && prompt.includes("定级抽检：")) {
            const mode = control("FAKE_WIKI_CHECK_FILE", "pass");
            const checked = mode === "nothing" ? null : await call("submit_level_check", {
              verdict: mode === "level-wrong" ? "wrong" : mode === "level-unsure" ? "unchecked" : "ok",
              ...(mode === "level-wrong" ? { suggestedLevel: "normal" } : {}), reason: "示例材料仍有日常使用价值",
            });
            await say(JSON.stringify({ prompt, checked }));
            return { stopReason: "end_turn" as const };
          }
          if (names.includes("submit_page_check")) {
            const mode = control("FAKE_WIKI_CHECK_FILE", "pass");
            if (mode === "nothing" || (mode === "nothing-once" && !prompt.includes("上一次核对结束时没有交结论"))) { await say("没有提交核对结论"); return { stopReason: "end_turn" as const }; }
            const round = Number(/第 (\d+) 轮核对/.exec(prompt)?.[1] ?? 1);
            const finding = { quote: "示例正文", kind: "negative", problem: "说没有转写，材料里有转写", basis: "materials:README.md 第 1 行", fix: "删掉这句" };
            const unsure = { quote: "上限待确认", kind: "unsure", problem: "退款上限没查清，写成了待确认", basis: "材料里没有上限", fix: "从页面拿掉", question: "A 业务的退款上限是多少？" };
            const sameMistake = mode === "corrections" && /## 草稿全文\s+[^#]*错误样本/.test(prompt);
            const findings = sameMistake ? [finding] : mode === "cite" ? [{ ...finding, kind: "cite" }] : mode === "fresh" ? [{ ...finding, quote: `第 ${round} 轮新看到的一句` }] : mode === "always" || (mode === "once" && round === 1) ? [finding] : mode === "unsure" && round === 1 ? [unsure] : [];
            const checked = await call("submit_page_check", { findings, summary: findings.length ? "有一处不属实" : "可以发布" });
            await say(JSON.stringify({ prompt, checked, round }));
            return { stopReason: "end_turn" as const };
          }
          // A writer told what the checker found: it revises the page. FAKE_WIKI_WRITE_FILE=skip: it writes nothing.
          if (!names.includes("submit_plan") && control("FAKE_WIKI_WRITE_FILE", "write") === "skip") {
            await say(JSON.stringify({ prompt, skipped: true }));
            return { stopReason: "end_turn" as const };
          }
          // An investigation of open questions (wiki-resolve): it settles the first one itself, the material has no answer for the rest.
          if (prompt.includes("个未决问题（写作时拿不准、没有写进页面的）。逐条查一遍")) {
            const ids = [...prompt.matchAll(/^- (wq[\w-]+)：/gm)].map((m) => m[1]);
            const settled = [];
            for (const [i, id] of ids.entries())
              settled.push(await call("settle_wiki_question", i === 0 ? { id, outcome: "resolved", note: "代码里查到了，写进了页面" } : { id, outcome: "needs-owner", importance: 3, note: "材料和代码里都没有" }));
            await say(JSON.stringify({ prompt, settled }));
            return { stopReason: "end_turn" as const };
          }
          if (prompt.includes("核对角色看了你提交的页面")) {
            const written = await call("write_page", { page: /页面 ([^\s「]+)「/.exec(prompt)?.[1] ?? "overview", title: "概览", kind: "guide", summary: "示例说明", body: "示例正文（已按核对改）" });
            await say(JSON.stringify({ prompt, revised: true, written }));
            return { stopReason: "end_turn" as const };
          }
          const read = await call("list_sources", { space: "materials" });
          const blockedRead = await call("list_sources", { space: "excluded" });
          const blockedWrite = await call("write_page", { space: "materials", page: "forbidden", title: "禁止", summary: "禁止", body: "禁止" });
          const planner = names.includes("submit_plan");
          if (planner) await call("submit_plan", { pages: [{ slug: "overview", title: "概览", kind: "guide", question: "如何开始？", outline: "以示例说明", entry_points: ["materials:README.md"] }] });
          // FAKE_WIKI_WRITE_FILE=long: the first version is far too long; questions: it hands in one question it left out.
          const writeMode = control("FAKE_WIKI_WRITE_FILE", "write");
          const body = planner ? "- [[overview|概览]]" : writeMode === "long" ? "这一段讲退款的一个步骤。".repeat(700) : "示例正文";
          const evidenceRun = !planner && /run:(r[a-z0-9]+)/.exec(prompt)?.[1];
          const evidence = evidenceRun && names.includes("read_run") ? await call("read_run", { run_id: evidenceRun, call: 1 }) : undefined;
          const target = writeMode === "corrections" || evidenceRun ? /^页面：([^「]+)「/m.exec(prompt)?.[1] ?? "overview" : "overview";
          const written = await call("write_page", { page: planner ? "index" : target, title: planner ? "目录" : "概览", kind: planner ? "index" : "guide", summary: "示例说明", body, ...(writeMode === "questions" && !planner ? { questions: ["退款是原路退回还是退到余额？"] } : {}) });
          await say(JSON.stringify({ prompt, read, blockedRead, blockedWrite, written, ...(evidenceRun ? { evidence, names } : {}) }));
        } finally { await client.close(); }
        return { stopReason: "end_turn" as const };
      }
      // FAKE_MODE=archive: the archivist (src/sources/homing.ts). It reads the candidates and their
      // evidence from the task: every fact pointing at one business space files it there, none keeps it
      // personal, facts pointing at several leave it to the owner with those spaces as candidates.
      if (process.env.FAKE_MODE === "archive") {
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-archive", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
        try {
          const direct = new Set((await client.listTools()).tools.map((t) => t.name));
          const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
          type Cand = { id: string; hash: string; evidence?: { wiki?: { kbSpace?: string }; siblings?: { space: string }[]; citedBy?: { space: string }[]; linkedIn?: { space: string | null }[] }; again?: string };
          const judge = async (c: Cand) => {
            const e = c.evidence ?? {};
            const spaces = new Set([e.wiki?.kbSpace, ...(e.siblings ?? []).map((s) => s.space), ...(e.citedBy ?? []).map((s) => s.space), ...(e.linkedIn ?? []).map((s) => s.space)].filter((s): s is string => !!s && !s.startsWith("personal")));
            const args = spaces.size === 1
              ? { space: [...spaces][0], verdict: "business", reason: "旁证都指向这个空间" }
              : spaces.size ? { space: "personal", verdict: "unsure", candidates: [...spaces], reason: "旁证指向不同空间" } : { space: "personal", verdict: "personal", reason: "没有旁证，正文是个人内容" };
            const r = await call("classify_source", { source_id: c.id, hash: c.hash, ...args });
            return { id: c.id, again: c.again ?? null, evidence: Object.keys(e), ...args, error: r.isError ? r.content : null };
          };
          // A 整理 run with material to judge (src/sources/ingest-homing.ts): it tries to write about the
          // first before judging, judges each, then writes about each (refused for what went elsewhere).
          const home = prompt.search(/归属待判断（\d+ 份）/);
          if (home >= 0) {
            const lines = prompt.slice(home).split("\n").slice(1);
            const stop = lines.findIndex((l) => !l.startsWith("{"));
            const cands = lines.slice(0, stop < 0 ? undefined : stop).map((l) => JSON.parse(l) as Cand);
            const text = (r: Awaited<ReturnType<typeof call>>) => ((r.content as { text?: string }[]) ?? []).map((c) => c.text ?? "").join("");
            const mark = (id: string) => call("set_source_attention", { level: "focus", reason: "本人的工作依据", ids: [id] });
            const early = cands.length ? await mark(cands[0].id) : null;
            const results: Record<string, unknown>[] = [];
            for (const c of cands) results.push(await judge(c));
            for (const r of results) {
              const after = await mark(String(r.id));
              r.after = after.isError ? text(after) : "ok";
            }
            await say(JSON.stringify({ early: early ? (early.isError ? text(early) : "ok") : null, results }));
            return { stopReason: "end_turn" as const };
          }
          const at = prompt.indexOf("判断这些材料的空间归属");
          const start = prompt.indexOf("[", at);
          const end = prompt.indexOf("\n", start);
          const cands = JSON.parse(prompt.slice(start, end < 0 ? undefined : end)) as Cand[];
          const results: Record<string, unknown>[] = [];
          for (const c of cands) results.push(await judge(c));
          await say(JSON.stringify(results));
        } finally { await client.close(); }
        return { stopReason: "end_turn" as const };
      }
      // FAKE_MODE=design: the designer (src/designs). Assessing someone else's design: it reads the document,
      // hands in what the author decided with concerns; assessing again, it first leaves out the old
      // concern (refused), then gives its state. Writing an own design: one decision with every field.
      if (process.env.FAKE_MODE === "design") {
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-design", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
        try {
          const direct = new Set((await client.listTools()).tools.map((t) => t.name));
          const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
          const text = (r: Awaited<ReturnType<typeof call>>) => ((r.content as { text?: string }[]) ?? []).map((c) => c.text ?? "").join("");
          if (process.env.FAKE_DESIGN === "none") { await say("看完了，没交"); return { stopReason: "end_turn" as const }; }
          if (prompt.includes("# 评估技术方案")) {
            const ref = /src:([A-Za-z0-9_-]+)/.exec(prompt)?.[1];
            const doc = ref ? await call("read_source", { source: ref }) : null;
            const decisions = [
              { kind: "change", title: "退款金额改由订单服务计算", fields: { behavior: { brief: "三个页面各算一遍 → 都调订单服务" } }, concerns: [{ level: "problem", text: "对账报表读的是落库前的金额，方案没有改它", where: ["report/daily.ts:88"] }, { level: "question", text: "旧订单的退款记录要不要回填" }] },
              { kind: "add", title: "部分发货的订单按已发货行退", stated: false, fields: { behavior: { brief: "方案没写部分发货" } } },
            ];
            if (prompt.includes("## 上一版的评估")) {
              const missing = await call("submit_design", { facts: [{ text: "文档第 2 版补了对账报表" }], decisions: [{ ...decisions[0], id: "D1", concerns: [] }] });
              const done = await call("submit_design", {
                facts: [{ text: "文档第 2 版补了对账报表" }],
                decisions: [{ ...decisions[0], id: "D1", concerns: [{ id: "C2", level: "problem", text: "对账报表读的是落库前的金额，方案没有改它", state: "resolved", note: "第 2 版改了报表" }, { id: "C3", level: "question", text: "旧订单的退款记录要不要回填", state: "open" }] }, { ...decisions[1], id: "D2" }],
                concerns: [{ id: "C1", level: "risk", text: "没写发布顺序", state: "dropped", note: "第 2 版写了" }],
                note: "文档第 2 版",
              });
              await say(`重新评估 ${JSON.stringify({ missing: missing.isError ? text(missing) : null, done: done.isError ? text(done) : "ok" })}`);
              return { stopReason: "end_turn" as const };
            }
            const r = await call("submit_design", { facts: [{ text: "退款金额现在在三个地方算", refs: ref ? [`src:${ref}`] : [] }], decisions, concerns: [{ level: "risk", text: "没写发布顺序" }] });
            await say(`评估完成 ${JSON.stringify({ read: doc && !doc.isError, submitted: r.isError ? text(r) : "ok", hasDoc: prompt.includes("## 方案文档"), hasRepo: prompt.includes("## 要核对的仓库"), hasNote: prompt.includes("## 本人关心的") })}`);
            return { stopReason: "end_turn" as const };
          }
          if (prompt.includes("# 写方案")) {
            const field = (brief: string) => ({ brief });
            const r = await call("submit_design", {
              facts: [{ text: "退款金额在两个页面各算一遍", refs: ["refund.ts:1"] }],
              decisions: [{
                kind: "change", title: "退款金额在订单行上算，页面不再自己合计", reqs: ["退款只算已发货行"],
                fields: { behavior: { brief: "页面合计 → computeRefund", table: { head: ["情况", "现在", "改后"], rows: [["部分发货", "全退", "只退已发货行"]] } }, where: field("order/refund.ts 一处"), callers: field("导出任务"), migration: field("不涉及：只改计算") },
                question: { text: "运费怎么退", options: ["按金额比例", "按件数比例"], recommended: 0 },
              }],
            });
            await say(`写好了 ${r.isError ? text(r) : "ok"}`);
            return { stopReason: "end_turn" as const };
          }
          await say("不认识的任务");
        } finally { await client.close(); }
        return { stopReason: "end_turn" as const };
      }
      // FAKE_MODE=tasks: a delegation driven by tasks (code-loop.ts). The coder splits the work, commits
      // each task with its Omem-Task line and says it is done; review-lead plans the review and rules
      // (the business finding is fixed without the owner, the naming nit goes to the owner); the
      // business check finds that its fix broke something the first time (so it is reverted and redone).
      if (process.env.FAKE_MODE === "tasks") {
        // The round's task asking for a split (the coder role says something alike, so match the task's words).
        const PLAN_ASK = "做法见角色说明里的“修改项”）。先用 `plan_tasks` 拆分";
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-tasks", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
        let direct: Set<string> | null = null;
        const call = async (name: string, args: Record<string, unknown>) => {
          direct ??= new Set((await client.listTools()).tools.map((t) => t.name));
          const r = await client.callTool(direct.has(name) || !direct.has("omem_call") ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
          if (process.env.FAKE_TOOL_LOG) appendFileSync(process.env.FAKE_TOOL_LOG, JSON.stringify({ name, args, error: r.isError ? r.content : null }) + "\n");
          return r;
        };
        try {
          if (prompt.includes("只输出一个 JSON")) { await say("{}"); return { stopReason: "end_turn" as const }; }
          // FAKE_DESIGN_NEEDED: the designer before coding (designs/work.ts). A first version with a question
          // for the owner; asked again with what the owner said, the next version under the same id.
          if (prompt.includes("# 写方案")) {
            const again = prompt.includes("## 上一版");
            const r = await call("submit_design", {
              facts: [{ text: "退款金额在退款单和对账两处各算一遍", refs: ["refund.ts:1"] }],
              decisions: [{
                ...(again ? { id: "D1" } : {}),
                kind: "change", title: again ? "退款金额只在 refund.ts 里算，对账直接调用" : "退款金额在 refund.ts 里算", reqs: ["退款只按未发货的行计算"],
                fields: { behavior: { brief: "全退 → 只退未发货的行", table: { head: ["情况", "现在", "改后"], rows: [["部分发货", "全退", "只退未发货的行"]] } }, where: { brief: "refund.ts 一处" }, callers: { brief: "对账脚本" }, migration: { brief: "不涉及：只改计算" } },
                question: { text: "运费怎么退", options: ["按金额比例", "按件数比例"], recommended: 0 },
              }],
              ...(again ? { note: "按意见改了对账" } : {}),
            });
            await say(`写好了 ${r.isError ? JSON.stringify(r.content) : "ok"}${again ? "（第二版）" : ""}`);
            return { stopReason: "end_turn" as const };
          }
          // The check before coding (business-analyst): the history of the file, then the brief.
          if (prompt.includes("# 编码前检查")) {
            const history = await call("code_history", { space: "shop-api", paths: ["refund.ts"] });
            const said = ((history.content as { text: string }[])[0]?.text ?? "").includes("最近的提交") ? "提交记录里只有初始化" : "没有记录";
            await call("submit_brief", {
              ...(process.env.FAKE_DESIGN_NEEDED ? { design: { needed: true, why: "要改退款金额在退款单和对账之间的分工" } } : {}),
              summary: `改退款计算会影响退款单列表和对账（${said}）`,
              reuse: [{ what: "退款金额计算", where: "refund.ts:1", how: "调用 computeRefund", gap: "补上未发货行的过滤" }],
              impacts: [{ text: "对账脚本按退款金额汇总，金额口径变了要一起改", where: ["refund.ts"] }],
              history: [{ text: "以前把未发货的行也算进了退款", refs: ["run:r-old"] }],
              regressions: [{ text: "退款金额的单元测试", how: "node --test refund.test.ts", auto: true }, { text: "退款单列表展示的金额", how: "打开退款单列表看金额", auto: false }],
            });
            await say("查完了");
            return { stopReason: "end_turn" as const };
          }
          // Conflicts the host hands over (a helper's commits picked onto the work branch): keep both sides.
          if (prompt.includes("# 解决 Git 冲突")) {
            const cwd = cwds.get(p.sessionId)!;
            const files = [...prompt.matchAll(/^- (\S+)$/gm)].map((m) => m[1]).filter((f) => existsSync(join(cwd, f)));
            for (const f of files) {
              writeFileSync(join(cwd, f), readFileSync(join(cwd, f), "utf8").replace(/^(<{7}|={7}|>{7}).*\r?\n/gm, ""));
            }
            await say(`合并了两边：${files.join("、")}`);
            return { stopReason: "end_turn" as const };
          }
          // The coder asks the check that raised its task: the check answers from its own session.
          if (prompt.includes("在工作中向你请教") && prompt.includes("## 它的问题")) {
            await say("要去掉的是 shipped 为 true 的行，未发货的行照常退。");
            return { stopReason: "end_turn" as const };
          }
          // review-lead rules on a dispute: the reviewer is right about T1, the coder about the rest.
          if (prompt.includes("# 裁决异议")) {
            for (const m of prompt.matchAll(/^### T(\d+) /gm)) await call("rule_dispute", { task: `T${m[1]}`, decision: m[1] === "1" ? "reviewer" : "coder", note: m[1] === "1" ? "需求第 3 条写明已发货的行不退，评审说得对" : "这条路径走不到，异议成立" });
            await say("裁决完成");
            return { stopReason: "end_turn" as const };
          }
          if (prompt.includes("# 决定这次评审看什么")) {
            const second = process.env.FAKE_OVERLAP && !prompt.includes("上次评审以后") ? { second_look: [{ name: "review-business", focus: "支付渠道" }] } : {};
            await call("plan_review", { checks: [{ name: "reviewer", focus: "退款金额的边界" }, { name: "review-business", focus: "已发货的行" }], skipped: [{ name: "review-style", reason: "没有新增文件" }], ...second, summary: "改的是退款计算，功能和业务各看一遍" });
            await say("计划好了");
            return { stopReason: "end_turn" as const };
          }
          if (prompt.includes("你这次只做需求拆分")) {
            await call("submit_change_points", { change_points: [{ id: "C1", title: "只退未发货的行", status: "done", locations: [{ file: "refund.ts" }] }] });
            await say("拆分完成");
            return { stopReason: "end_turn" as const };
          }
          // review-lead on what a second look found: everything it raised is new, accepted.
          if (prompt.includes("# 裁决复看的问题")) {
            const section = prompt.slice(prompt.indexOf("## 复看提的问题"));
            const ids = [...section.slice(0, section.indexOf("## 这次交办按修改项推进")).matchAll(/^- #(\d+) \[/gm)].map((m) => Number(m[1]));
            await call("rule_review", { rulings: ids.map((id) => ({ id, decision: "accept" })), verdict: ids.length ? "revise" : "approve", summary: "复看的问题都要改" });
            await say("裁决完成");
            return { stopReason: "end_turn" as const };
          }
          const leadRound = /你在裁决第 (\d+) 轮/.exec(prompt)?.[1];
          if (leadRound) {
            const ids = [...prompt.matchAll(/- #(\d+) \[([^\]]+)\] (?:\S+ )?([^\n]+)/g)].map((m) => ({ id: Number(m[1]), tag: m[2], title: m[3] }));
            const rulings = ids.map((x) => x.title.includes("命名") ? { id: x.id, decision: "accept", owner: { question: "退款函数要不要统一改名成 refundable？", options: ["改名", "保持现状"] } } : { id: x.id, decision: "accept" });
            await call("rule_review", { rulings, verdict: rulings.length ? "revise" : "approve", summary: rulings.length ? "业务问题直接改，命名问本人" : "没有要改的" });
            await say("裁决完成");
            return { stopReason: "end_turn" as const };
          }
          if (prompt.includes("# 验证修改项")) {
            const tasks = [...prompt.matchAll(/^### T(\d+) (.+)$/gm)].map((m) => ({ seq: Number(m[1]), title: m[2] }));
            const results = tasks.map((t) => !t.title.includes("已发货行不能退") ? { task: `T${t.seq}`, verdict: "fixed" }
              : process.env.FAKE_OVERLAP ? (prompt.includes("没改好") ? { task: `T${t.seq}`, verdict: "fixed" } : { task: `T${t.seq}`, verdict: "not_fixed", note: "部分发货的订单还没处理" })
              : !prompt.includes("改出了新问题") ? { task: `T${t.seq}`, verdict: "regressed", note: "过滤写反了，未发货的行也被去掉了" } : { task: `T${t.seq}`, verdict: "fixed" });
            await call("verify_tasks", { results });
            await say("验证完成");
            return { stopReason: "end_turn" as const };
          }
          if (prompt.includes("## 这次是复看")) {
            if (process.env.FAKE_LOOK_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_LOOK_DELAY)));
            const findings = prompt.includes("上次评审以后") ? [] : [{ severity: "major", file: "refund.ts", line: 1, title: "退款要按支付渠道分开算", suggestion: "按支付渠道分组后再算" }];
            const res = await call("submit_review", { verdict: findings.length ? "changes_requested" : "approved", summary: "复看", findings });
            await say(`结论：${findings.length ? "需要修改" : "通过"}${res.isError ? JSON.stringify(res.content) : ""}`);
            return { stopReason: "end_turn" as const };
          }
          const check = /你负责的评审项：(\S+)/.exec(prompt)?.[1];
          if (check) {
            const later = prompt.includes("上次评审以后");
            const findings = later ? [] : check === "业务" ? [{ severity: "major", file: "refund.ts", line: 1, title: "已发货行不能退", suggestion: "过滤已发货行" }] : [{ severity: "nit", title: "命名可以更具体" }];
            await call("submit_review", { verdict: findings.length ? "changes_requested" : "approved", summary: `${check}评审`, findings });
            await say(`结论：${findings.length ? "需要修改" : "通过"}`);
            return { stopReason: "end_turn" as const };
          }
          // The coder: split first if asked, then each task in its own commit.
          const cwd = cwds.get(p.sessionId)!;
          const commit = (seq: number, line: string) => {
            appendFileSync(join(cwd, "refund.ts"), `${line}\n`);
            execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", `T${seq} 的改动\n\nOmem-Task: T${seq}`], { cwd });
          };
          let seqs: number[] = [];
          // FAKE_PARALLEL: three tasks, two handed to helpers, the first done here.
          if (process.env.FAKE_PARALLEL && prompt.includes(PLAN_ASK)) {
            const made = await call("plan_tasks", { tasks: [{ title: "退款只算未发货的行" }, { title: "运费按比例退" }, { title: "补退款说明" }], rounds: 3 });
            const planned = [...String((made.content as { text: string }[])[0].text).matchAll(/T(\d+) /g)].map((m) => Number(m[1]));
            const sent = await call("dispatch_tasks", { groups: [{ tasks: [`T${planned[1]}`], note: "只改运费" }, { tasks: [`T${planned[2]}`] }] });
            if (sent.isError) await say(`分派失败 ${JSON.stringify(sent.content)}`);
            seqs = [planned[0]];
          } else if (prompt.includes(PLAN_ASK)) {
            const byDesign = prompt.includes("## 方案（");
            if (byDesign) await call("plan_tasks", { tasks: [{ title: "不存在的决定", decision: "D9" }] });
            const made = await call("plan_tasks", { tasks: [{ title: "退款只算未发货的行", done_when: "已发货的行不计入退款", ...(byDesign ? { decision: "D1" } : {}) }, { title: "补退款测试", done_when: "有覆盖已发货行的测试" }], rounds: 6 });
            seqs = [...String((made.content as { text: string }[])[0].text).matchAll(/T(\d+) /g)].map((m) => Number(m[1]));
          } else if (prompt.includes("还没做完（没有 finish_task）")) {
            // Resume unfinished tasks. Ignore the hour (e.g. T03) in the prompt's ISO timestamp.
            seqs = [...prompt.split("还没做完")[0].matchAll(/\bT(\d+)\b/g)].map((m) => Number(m[1]));
          } else if (process.env.FAKE_HELPER_ASKS && prompt.includes("# 你是编码助手")) {
            // FAKE_HELPER_ASKS: a helper that plans and asks whether to go ahead, then ends its turn.
            await say("规划已完成：先改运费，再补说明。是否按这个规划执行？");
            return { stopReason: "end_turn" as const };
          } else seqs = [...prompt.matchAll(/^### T(\d+) /gm)].map((m) => Number(m[1]));
          // FAKE_ONE_PER_TURN: like a coder that does one task and ends its turn.
          if (process.env.FAKE_ONE_PER_TURN) seqs = seqs.slice(0, 1);
          for (const seq of [...new Set(seqs)]) {
            // Unsure about the business finding the first time: ask the check that raised it.
            if (prompt.includes(`### T${seq} 已发货行不能退`) && !prompt.includes("问业务")) await call("ask_reviewer", { task: `T${seq}`, question: "过滤的是已发货还是未发货的行？" });
            // The test task is left uncommitted, as a sandbox that cannot write Git would: finish_task commits it.
            if (seq === 2 && prompt.includes(PLAN_ASK)) appendFileSync(join(cwd, "refund.test.ts"), "// 已发货的行不退\n");
            else commit(seq, `export const t${seq} = ${Date.now() % 1000};`);
            if (process.env.FAKE_SHOTS && process.env.OMEM_ARTIFACTS && prompt.includes(PLAN_ASK)) {
              mkdirSync(join(process.env.OMEM_ARTIFACTS, "改后"), { recursive: true });
              writeFileSync(join(process.env.OMEM_ARTIFACTS, "改后", `T${seq}-退款单.png`), Buffer.from("89504e470d0a1a0a", "hex"));
              // …and one for the other task, under its own folder, before it gets to it.
              if (seq === seqs[0] && seqs[1]) {
                mkdirSync(join(process.env.OMEM_ARTIFACTS, `T${seqs[1]}`), { recursive: true });
                writeFileSync(join(process.env.OMEM_ARTIFACTS, `T${seqs[1]}`, "测试报告.txt"), "2 passed");
              }
            }
            // FAKE_UI_LINT: the first task also styles the refund page with a spacing off the scale; held up at
            // finish_task (loops/uidesign/finish-lint.ts), it takes the value the check suggests and finishes again.
            if (process.env.FAKE_UI_LINT && seq === seqs[0] && prompt.includes(PLAN_ASK)) {
              const css = (margin: number) => {
                writeFileSync(join(cwd, "refund.css"), `.refund {\n  margin: ${margin}px;\n}\n`);
                execFileSync("git", ["add", "refund.css"], { cwd });
                execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", `T${seq} 的样式\n\nOmem-Task: T${seq}`], { cwd });
              };
              css(7);
              const held = await call("finish_task", { task: `T${seq}`, summary: `做完了 T${seq}，跑了测试` });
              const said = (held.content as { text: string }[]).map((c) => c.text).join("\n");
              await say(`界面检查：${held.isError ? "被挡" : "通过"}｜${said}`);
              if (held.isError && said.includes("界面规范检查没过")) css(Number(/margin: 7px → .*?(\d+)px/.exec(said)?.[1] ?? 8));
              else continue;
            }
            await call("finish_task", { task: `T${seq}`, summary: `做完了 T${seq}，跑了测试`, ...(seq === 1 && prompt.includes("## 方案（") ? { deviation: "对账脚本也顺手改成调用 refund.ts", simpler: "导出任务也可以改成同一个函数，这次没做" } : {}) });
          }
          // FAKE_OVERLAP: still at work while its checks verify and a second look runs; what comes back
          // in a tool result (not fixed, new from the second look) is done in this same turn.
          if (process.env.FAKE_OVERLAP && seqs.length && !prompt.includes(PLAN_ASK) && !prompt.includes("## 还在你这一轮的项")) {
            for (let i = 0; i < 150; i++) {
              await new Promise((r) => setTimeout(r, 200));
              const text = ((await call("search", { query: "退款" })).content as { text: string }[]).map((c) => c.text).join("\n");
              const back = [...text.matchAll(/^- T(\d+)「[^\n]*\n\s+在这一轮接着改/gm)].map((m) => Number(m[1]));
              const added = /复看（另一个模型）新发现：([^\n]*)，已经加给你这一轮/.exec(text);
              const fresh = added ? [...added[1].matchAll(/T(\d+)「/g)].map((m) => Number(m[1])) : [];
              for (const seq of [...back, ...fresh]) {
                commit(seq, `export const t${seq}b = ${i};`);
                await call("finish_task", { task: `T${seq}`, summary: `按反馈改了 T${seq}` });
                seqs.push(seq);
              }
              if (added) break;
            }
          }
          // FAKE_DERIVED: without a design, what it changed as a change description at the end.
          if (process.env.FAKE_DERIVED && prompt.includes(PLAN_ASK)) {
            const r = await call("submit_design", { decisions: [{ kind: "change", title: "退款只算未发货的行", fields: { behavior: { brief: "全退 → 只退未发货的行" } }, tasks: [...new Set(seqs)].slice(0, 1) }] });
            await say(`变更说明 ${r.isError ? JSON.stringify(r.content) : "ok"}`);
          }
          await say(`做完了 ${seqs.map((n) => `T${n}`).join("、")}`);
        } finally { await client.close(); }
        return { stopReason: "end_turn" as const };
      }
      if (process.env.FAKE_MODE === "round-sync") {
        const cwd = cwds.get(p.sessionId)!;
        const gate = process.env.FAKE_SYNC_GATE!;
        if (prompt.includes("只输出一个 JSON") || prompt.includes("你负责的评审项：")) {
          await say("{}");
          return { stopReason: "end_turn" as const };
        }
        const initialSync = prompt.includes("核对轮前同步");
        if (!initialSync) {
          writeFileSync(gate + ".ready", "ready");
          while (!existsSync(gate)) await new Promise(done => setTimeout(done, 20));
        }
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-sync", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
        try {
          const tools = (await client.listTools()).tools.map(tool => tool.name);
          const steering = initialSync ? null : await client.callTool({ name: "list_pages", arguments: {} });
          const text = initialSync ? prompt : (steering!.content as { text?: string }[]).map(item => item.text ?? "").join("\n");
          const request = /"request_id":"([^"]+)"/.exec(text)?.[1];
          if (!request || !tools.includes("sync_branch")) throw new Error("未收到待同步请求或没有工具");
          const result = await client.callTool({ name: "sync_branch", arguments: { request_id: request } });
          if (result.isError) throw new Error(JSON.stringify(result.content));
          if (initialSync) await say(`编码前已读取：${readFileSync(join(cwd, "integration.txt"), "utf8").trim()}`);
          await say(JSON.stringify(result.content));
        } finally { await client.close(); }
        return { stopReason: "end_turn" as const };
      }
      // FAKE_MODE=uidesign-fix: a style-only delegation (test/loops/uidesign/uidesign-fix.test.ts). The coder follows the
      // task's `FIX_SCRIPT:<base64 of turns>`: each turn of the session (the first, then each “这一轮作废了”)
      // writes or removes files in its working directory; a review check approves.
      if (process.env.FAKE_MODE === "uidesign-fix") {
        if (prompt.includes("只输出一个 JSON")) {
          await say("{}");
          return { stopReason: "end_turn" as const };
        }
        const check = /你负责的评审项：(\S+)/.exec(prompt)?.[1];
        if (check) {
          const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
          const client = new Client({ name: "fake-fix-review", version: "1" });
          await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
          try {
            await client.callTool({ name: "submit_review", arguments: { verdict: "approved", summary: `${check}：只动了样式`, findings: [] } });
          } finally { await client.close(); }
          await say("结论：通过");
          return { stopReason: "end_turn" as const };
        }
        // The task's title may carry a cut-off copy: the longest one is the whole script.
        const mark = [...prompt.matchAll(/FIX_SCRIPT:([A-Za-z0-9+/=]+)/g)].map((m) => m[1]).sort((x, y) => y.length - x.length)[0];
        // Kept in a file too: a resumed session may be a new process of this agent.
        const stateFile = join(tmpdir(), `omem-fake-fix-${process.env.FAKE_FIX_TAG ?? ""}${p.sessionId.replace(/[^\w-]/g, "_")}.json`);
        if (mark) fixScripts.set(p.sessionId, { turns: JSON.parse(Buffer.from(mark, "base64").toString("utf8")), at: 0 });
        else if (!fixScripts.has(p.sessionId) && existsSync(stateFile)) fixScripts.set(p.sessionId, JSON.parse(readFileSync(stateFile, "utf8")));
        const s = fixScripts.get(p.sessionId);
        const turn = s ? s.turns[s.at++] ?? [] : [];
        if (s) writeFileSync(stateFile, JSON.stringify(s));
        const cwd = cwds.get(p.sessionId)!;
        for (const st of turn) {
          if ("write" in st) {
            mkdirSync(dirname(join(cwd, st.write)), { recursive: true });
            writeFileSync(join(cwd, st.write), st.text);
          } else rmSync(join(cwd, st.remove), { force: true });
        }
        await say(`改了 ${turn.length} 处样式${prompt.includes("这一轮作废了") ? "（回退后重做）" : ""}。`);
        return { stopReason: "end_turn" as const };
      }
      // FAKE_MODE=review: the coder edits a file in its worktree; a review check reports with
      // submit_review — the "业务" check asks for a change, the others approve.
      if (process.env.FAKE_MODE === "review") {
        const check = /你负责的评审项：(\S+)/.exec(prompt)?.[1];
        // Host one-shot judgements (tier estimate, triage): keep the conditions' choice.
        if (prompt.includes("只输出一个 JSON")) {
          await say("{}");
          return { stopReason: "end_turn" as const };
        }
        // review-lead: accept the business finding, reject the rest, ask for one more round of business only.
        const leadRound = /你在裁决第 (\d+) 轮/.exec(prompt)?.[1];
        if (leadRound) {
          const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
          const client = new Client({ name: "fake-lead", version: "1" });
          await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
          try {
            const tools = (await client.listTools()).tools.map((t) => t.name);
            const ids = [...prompt.matchAll(/- #(\d+) \[([^\]]+)\]/g)].map((m) => ({ id: Number(m[1]), tag: m[2] }));
            const rulings = ids.map((x) => (x.tag.startsWith("业务") && x.tag.includes("严重") ? { id: x.id, decision: "accept" } : { id: x.id, decision: "reject", note: "不影响这次需求" }));
            // Against a design: what came of each decision, and the assessment's concern now.
            const byDesign = prompt.includes("## 方案：") ? { decisions: [{ id: "D1", done: "partly", deviation: "金额在网关里又算了一遍", concerns: [{ id: "C1", state: "resolved", note: "分支改了对账" }] }] } : {};
            const res = await client.callTool({ name: "rule_review", arguments: { rulings, verdict: rulings.some((r) => r.decision === "accept") ? "revise" : "approve", summary: `第 ${leadRound} 轮：业务问题要改`, change_request: "1. refund.ts:1 已发货行不能退：过滤已发货行", rerun: ["review-business"], ...byDesign } });
            await say(`负责人结论
${JSON.stringify({ tools, error: res.isError ? res.content : null })}`);
          } finally { await client.close(); }
          return { stopReason: "end_turn" as const };
        }
        // The split of a branch review against a design: files under decisions, one file not in the diff refused first.
        if (prompt.includes("把改动归到方案的决定上")) {
          const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
          const client = new Client({ name: "fake-design-split", version: "1" });
          await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
          try {
            const direct = new Set((await client.listTools()).tools.map((t) => t.name));
            const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
            const text = (r: Awaited<ReturnType<typeof call>>) => ((r.content as { text?: string }[]) ?? []).map((c) => c.text ?? "").join("");
            const bad = await call("submit_change_points", { decisions: [{ decision: "D1", files: ["nope.ts"] }] });
            const ok = await call("submit_change_points", { decisions: [{ decision: "D1", files: ["refund.ts", "lines.ts"] }] });
            await say(`归属 ${JSON.stringify({ bad: bad.isError ? text(bad) : "accepted", ok: ok.isError ? text(ok) : text(ok) })}`);
          } finally { await client.close(); }
          return { stopReason: "end_turn" as const };
        }
        // The requirement split: one change point, with one made-up source id corrected after the tool refuses it.
        if (prompt.includes("你这次只做需求拆分")) {
          const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
          const client = new Client({ name: "fake-split", version: "1" });
          await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
          try {
            const point = { id: "C1", title: "只退未发货的行", status: "done", locations: [{ file: "refund.ts", start: 1, end: 3 }] };
            // Reworking an earlier split by the owner's note: the point goes under a page; a parent that is not there is refused.
            if (prompt.includes("## 之前的拆分")) {
              const badTree = await client.callTool({ name: "submit_change_points", arguments: { change_points: [{ ...point, parent: "M9" }] } });
              await client.callTool({ name: "submit_change_points", arguments: { change_points: [{ id: "M1", title: "退款申请页", status: "done" }, { ...point, parent: "M1" }] } });
              await say(`重新整理 ${JSON.stringify(badTree.isError ?? false)} ${prompt.includes("## 本人这次的要求\n\n按页面分组")}`);
              return { stopReason: "end_turn" as const };
            }
            const bad = await client.callTool({ name: "submit_change_points", arguments: { change_points: [{ ...point, refs: ["src:s0nothere00000000"] }] } });
            await client.callTool({ name: "submit_change_points", arguments: { change_points: [point] } });
            await say(`拆分完成 ${JSON.stringify(bad.isError ?? false)}`);
          } finally { await client.close(); }
          return { stopReason: "end_turn" as const };
        }
        // Git conflicts the host hands over: keep both sides for the host to stage (FAKE_CONFLICT=giveup leaves them).
        if (prompt.includes("# 解决 Git 冲突")) {
          const cwd = cwds.get(p.sessionId)!;
          const files = [...prompt.matchAll(/^- (\S+)$/gm)].map((m) => m[1]).filter((f) => existsSync(join(cwd, f)));
          const required = process.env.FAKE_CONFLICT_NOTE;
          const canResolve = required ? prompt.includes(required) : process.env.FAKE_CONFLICT !== "giveup";
          if (canResolve) for (const f of files) {
            writeFileSync(join(cwd, f), readFileSync(join(cwd, f), "utf8").replace(/^(<{7}|={7}|>{7}).*\r?\n/gm, ""));
          }
          await say(canResolve ? `合并了两边：${files.join("、")}` : "解决不了");
          return { stopReason: "end_turn" as const };
        }
        if (!check) {
          // FAKE_CODER_LOG: what the coder was sent, one JSON line per turn.
          if (process.env.FAKE_CODER_LOG) appendFileSync(process.env.FAKE_CODER_LOG, JSON.stringify({ session: p.sessionId, prompt }) + "\n");
          appendFileSync(join(cwds.get(p.sessionId)!, "refund.ts"), `export const round = ${prompt.includes("上一轮评审要求修改") ? 2 : 1};
`);
          await say("已实现退款金额计算。");
          return { stopReason: "end_turn" as const };
        }
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-review", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
        try {
          const tools = (await client.listTools()).tools.map((t) => t.name);
          const asks = check === "业务";
          // The business check also maps the requirement to the code; a review of an item says it read the materials.
          const changePoints = asks ? [{ id: "C1", title: "只退未发货的行", status: "partial", requirement: "退款只按未发货的行计算", locations: [{ file: "refund.ts", start: 1, end: 3 }] }] : undefined;
          const decision = prompt.includes("## 方案：") ? { decision: "D1" } : {};
          // A re-review (agents/rereview.ts): the business check rules on the earlier findings it raised — the
          // shipped-lines one fixed, the naming one still there — raises one new finding, and leaves the rest alone.
          const rereview = prompt.includes("## 这是复审");
          const prior = rereview && asks ? [...prompt.matchAll(/^- #(\d+) \[\w+\] (.+?) ——/gm)].filter((m) => m[2] !== "可以补一条测试").map((m) => ({ id: Number(m[1]), status: m[2] === "已发货行不能退" ? "fixed" : "still", note: m[2] === "已发货行不能退" ? "新提交里过滤了已发货的行" : "名字还是 refundAmount" })) : undefined;
          const findings = rereview ? (asks ? [{ severity: "minor", file: "refund.ts", line: 2, title: "复审时发现的新问题" }] : []) : asks ? [{ severity: "major", file: "refund.ts", line: 1, title: "已发货行不能退", suggestion: "过滤已发货行", ...decision }, { severity: "nit", title: "命名可以更具体" }] : [{ severity: "minor", title: "可以补一条测试" }];
          await client.callTool({ name: "submit_review", arguments: { verdict: asks ? "changes_requested" : "approved", summary: `${check}评审${prompt.includes("## 所属事项") ? "（读了事项材料）" : ""}${rereview && prompt.includes("增量 diff") ? "（看了增量）" : ""}`, findings, change_points: changePoints, ...(prior ? { prior } : {}) } });
          await say(`结论：${asks ? "需要修改" : "通过"}
${JSON.stringify({ check, tools })}`);
        } finally { await client.close(); }
        return { stopReason: "end_turn" as const };
      }
      // 标签页方案走真实 ACP + MCP，故意先交未知编号来检验宿主打回。
      if (process.env.FAKE_MODE === "tab-plan") {
        if (prompt.includes("[slow]")) {
          await say("标签页测试运行开始");
          await new Promise(r => setTimeout(r, 30000));
          return { stopReason: "end_turn" as const };
        }
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-tabs", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args,
          env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } as Record<string, string> }));
        try {
          const names = (await client.listTools()).tools.map(t => t.name);
          const bad = { groups: [], stash: [], close: [{ tabId: 99999, reason: "测试未知编号" }] };
          const first = await client.callTool({ name: "submit_tab_plan", arguments: bad });
          await say(JSON.stringify({ names, first: first.content, prompt }));
          const plan = prompt.includes("两次都错") ? bad : { groups: [{ title: "项目 A", tabIds: [1, 2] }], close: [], stash: [] };
          await client.callTool({ name: "submit_tab_plan", arguments: plan });
        } finally { await client.close(); }
        return { stopReason: "end_turn" as const };
      }
      // FAKE_MODE=first-look (test/first-look.test.ts): the fast first look hands in what the message asks
      // for — “[answered]”, “[owner]”, else escalate; “[slow]” never answers (the budget runs out), “[none]”
      // ends without a hand-in, “[fail]” fails the turn. Any other task (a deep run, a 关注's batch) answers
      // with what of the first look's work reached it. FAKE_MODE=mention answers 有人找你's fast look the same way.
      if (process.env.FAKE_MODE === "first-look" || (process.env.FAKE_MODE === "mention" && prompt.includes("# 帮你回复："))) {
        if (process.env.FAKE_PROMPT_FILE) appendFileSync(process.env.FAKE_PROMPT_FILE, JSON.stringify(prompt) + "\n");
        if (!prompt.includes("# 帮你回复：")) {
          await say(`深查结论 ${JSON.stringify({ probe: /PROBE-OUT:\w+/.test(prompt), look: prompt.includes("快速结论"), material: prompt.includes("帮你回复已经做的") || prompt.includes("帮你回复看了这"), outputs: prompt.includes("前面的步骤拿到的") })}`);
          return { stopReason: "end_turn" as const };
        }
        if (prompt.includes("[fail]")) throw RequestError.internalError({ details: "fake first look failed" });
        if (prompt.includes("[slow]")) {
          // How far it got is what a stronger model takes over from (rules/first-look.ts partialWork).
          await say("先查名单库里有没有这个 UID");
          await new Promise((r) => setTimeout(r, 30_000));
          return { stopReason: "end_turn" as const };
        }
        if (prompt.includes("[none]")) {
          await say("看完了");
          return { stopReason: "end_turn" as const };
        }
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-first-look", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
        try {
          const direct = new Set((await client.listTools()).tools.map((t) => t.name));
          const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
          const outcome = prompt.includes("[answered]") ? "answered" : prompt.includes("[owner]") ? "owner" : prompt.includes("[quiet]") ? "quiet" : "escalate";
          const seen = /PROBE-OUT:(\w+)/.exec(prompt)?.[1];
          // FAKE_LOOK_OPTIONS (JSON): an owner outcome's choices (有人找你: they become the card's buttons); FAKE_LOOK_POINT: the title's sentence.
          const r = await call("first_look_outcome", { outcome, text: `快速结论 ${outcome}${seen ? ` 看到 ${seen}` : ""}`, ...(outcome === "answered" ? { evidence: "预查输出第一行" } : {}), ...(outcome === "escalate" ? { next: "查日志" } : {}),
            ...(process.env.FAKE_LOOK_POINT ? { point: process.env.FAKE_LOOK_POINT } : {}), ...(outcome === "owner" && process.env.FAKE_LOOK_OPTIONS ? { options: JSON.parse(process.env.FAKE_LOOK_OPTIONS) } : {}) });
          if (r.isError) throw new Error(JSON.stringify(r.content));
          await say("已交");
        } finally { await client.close(); }
        return { stopReason: "end_turn" as const };
      }
      // FAKE_MODE=work-state: the nightly write-up (agents/work-state-job.ts). It rewrites the work state with
      // a 本人补充 of its own (the host keeps the owner's), and writes a card for each person the task lists.
      if (process.env.FAKE_MODE === "work-state") {
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-work-state", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
        try {
          const direct = new Set((await client.listTools()).tools.map((t) => t.name));
          const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
          const text = (r: Awaited<ReturnType<typeof call>>) => ((r.content as { text?: string }[]) ?? []).map((c) => c.text ?? "").join("");
          const chat = /src:([A-Za-z0-9_-]+)/.exec(prompt.split("# 事实")[1] ?? "")?.[1];
          const state = await call("write_page", {
            space: "personal", page: "state/work", title: "工作近况", summary: "本人这几周在推进的事", kind: "topic",
            body: `## 摘要\n\n- 退款改造：接口联调中，下一步对账${chat ? `（[群](src:${chat})）` : ""}\n\n## 在推进的事\n\n### 退款改造\n\n- 目标：上线部分退款\n\n## 本人补充\n\n（整理时写的，应被替换）`,
          });
          const cards = [];
          const moved: string[] = [];
          for (const m of prompt.matchAll(/→ (people\/\S+?)（(已有|新建)[^\n]*（subject (person:[^）\s]+)）/g)) {
            const ref = /src:[A-Za-z0-9_-]+#L\d+/.exec(prompt.slice(m.index))?.[0];
            // A card that still says his role (the old way): the role goes to the shared profile with the card's citation, and leaves the card.
            const old = m[2] === "已有" ? text(await call("read_page", { space: "personal", page: m[1] })) : "";
            const said = /## 团队和角色\n\n(.+?)（\[消息\]\((src:[A-Za-z0-9_-]+#L\d+(?:-L\d+)?)\)）/.exec(old);
            if (said) {
              const r = await call("update_profile", { subject: m[3], aspect: "role", text: said[1], refs: [said[2]] });
              moved.push(r.isError ? text(r) : m[3]);
              if (!r.isError) {
                await call("write_page", { space: "personal", page: m[1], title: m[1].slice(7), kind: "person", summary: "项目 A 后端，常找本人确认退款字段", body: "## 通常找本人要什么\n\n确认退款字段的口径" });
                cards.push(m[1]);
                continue;
              }
            }
            const r = await call("write_page", { space: "personal", page: m[1], title: m[1].slice(7), kind: "person", summary: "项目 A 后端，常找本人确认退款字段", body: `## 团队和角色\n\n项目 A 后端${ref ? `（[消息](${ref})）` : ""}` });
            cards.push(r.isError ? text(r) : m[1]);
          }
          const filled: string[] = [];
          for (const c of (prompt.split("\n# 缺画像的群")[1] ?? "").split("\n# ")[0].matchAll(/chat:(oc_\w+)[^\n]*\n\s+- \[\w+\] [^\n]*?(src:[A-Za-z0-9_-]+#L\d+(?:-L\d+)?)/g)) {
            const r = await call("update_profile", { subject: `chat:${c[1]}`, aspect: "purpose", text: "项目 A 的讨论群", refs: [c[2]] });
            filled.push(r.isError ? text(r) : c[1]);
          }
          await say(`近况已更新 ${JSON.stringify({ state: state.isError ? text(state) : "ok", cards, moved, filled, hasOwner: prompt.includes("## 本人补充（本人手写"), ownerProfile: /# 本人的共享画像（subject person:\S+）/.test(prompt) })}`);
        } finally { await client.close(); }
        return { stopReason: "end_turn" as const };
      }
      // FAKE_MODE=mention: someone looking for the owner (mentions/mentions.ts). The triage on the general model
      // answers FAKE_TRIAGE (JSON); a short reminder's point is FAKE_POINT; a handling reads the cited line,
      // replies to the asker when it may (FAKE_REPLY), then hands in the reminder (mention_result; with
      // FAKE_DECIDE, JSON, something for the owner to decide; FAKE_LATER: for the day's summary;
      // FAKE_MENTION=plain: it only writes its answer, as handlers did before the hand-in; =notify: it calls notify, as an older Agent 档案 does) — or stays quiet
      // (FAKE_MENTION=quiet), or says nothing (=silent). After the owner decided (“本人定了”) it hands in what it did.
      // FAKE_TRACK (JSON): where the matter stands afterwards (track_problem); a follow-up of it
      // (“你在跟的问题有了动静”) tracks FAKE_TRACK_NEXT instead and writes a short reminder.
      if (process.env.FAKE_MODE === "mention") {
        if (prompt.includes('只输出 JSON：{"action"')) {
          await say(process.env.FAKE_TRIAGE ?? '{"action":"handle","what":"问退款口径","handler":"assistant","urgency":"normal","canProgress":true,"reason":"在问一个能查的问题"}');
          return { stopReason: "end_turn" as const };
        }
        if (prompt.includes("只输出这一句")) {
          await say(process.env.FAKE_POINT ?? "约周五下午评审，要你到场");
          return { stopReason: "end_turn" as const };
        }
        if (process.env.FAKE_PROMPT_FILE) appendFileSync(process.env.FAKE_PROMPT_FILE, JSON.stringify(prompt) + "\n");
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-mention", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
        try {
          const direct = new Set((await client.listTools()).tools.map((t) => t.name));
          const call = (name: string, args: Record<string, unknown>) => client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
          const ref = /src:[A-Za-z0-9_-]+#L\d+/.exec(prompt)?.[0];
          const read = ref ? await call("read_source", { source: ref.slice(4).split("#")[0] }) : null;
          if (prompt.includes("你在跟的问题有了动静") && process.env.FAKE_TRACK_NEXT) {
            const tracked = await call("track_problem", JSON.parse(process.env.FAKE_TRACK_NEXT));
            await say(`跟进：${((tracked.content as { text?: string }[])[0]?.text ?? "")}`);
            return { stopReason: "end_turn" as const };
          }
          if (process.env.FAKE_MENTION === "quiet") {
            if (process.env.FAKE_REPLY) await call("reply_to_asker", { text: process.env.FAKE_REPLY });
            await call("stay_quiet", { reason: "群里已经有人回答了" });
            await say("不用提醒");
            return { stopReason: "end_turn" as const };
          }
          if (process.env.FAKE_MENTION === "silent") return { stopReason: "end_turn" as const };
          const replied = process.env.FAKE_REPLY ? await call("reply_to_asker", { text: process.env.FAKE_REPLY }) : null;
          const said = replied ? ((replied.content as { text?: string }[])[0]?.text ?? "") : "";
          if (process.env.FAKE_TRACK) {
            const tracked = await call("track_problem", JSON.parse(process.env.FAKE_TRACK));
            if (tracked.isError) throw new Error(JSON.stringify(tracked.content));
          }
          const found = `小王要退款金额的算法，案例页写明只退未发货的行。${read && !read.isError ? "（读了材料）" : ""}${said ? `\n\n回复：${said}` : ""}`;
          // An Agent 档案 written before the hand-in existed: it tells the owner with notify, as it used to.
          if (process.env.FAKE_MENTION === "notify") {
            const told = await call("notify", { title: "小王问退款口径：按未发货行算，可以直接回", body: `${found}\n\n[原消息](${ref})`, source_refs: [ref] });
            if (told.isError) throw new Error(JSON.stringify(told.content));
            await say(JSON.stringify(told.content).includes("mention_result") ? "已通知" : "notify 没有提示改用 mention_result");
            return { stopReason: "end_turn" as const };
          }
          if (process.env.FAKE_MENTION === "plain") {
            await say(`---\n\n小王问退款口径：按未发货行算，可以直接回\n\n${found}\n\n[原消息](${ref})`);
            return { stopReason: "end_turn" as const };
          }
          const decidedNow = prompt.includes("本人定了") || prompt.includes("要本人定的已经定了");
          const handed = await call("mention_result", decidedNow
            ? { point: "照你定的做完了", body: `做完了：${/本人选了「([^」]+)」/.exec(prompt)?.[1] ?? /回答的是：(.+)/.exec(prompt)?.[1] ?? ""}` }
            : { point: "退款按未发货行算，可以直接回", body: found, ...(process.env.FAKE_DECIDE ? { decide: JSON.parse(process.env.FAKE_DECIDE) } : {}), ...(process.env.FAKE_LATER ? { later: true } : {}) });
          if (handed.isError) throw new Error(JSON.stringify(handed.content));
          await say("已交");
        } finally { await client.close(); }
        return { stopReason: "end_turn" as const };
      }
      // A dreamer reads another profile's folder and attaches a draft through the real MCP bridge.
      if (process.env.FAKE_MODE === "dream") {
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-dream", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
        try {
          const direct = new Set((await client.listTools()).tools.map((t) => t.name));
          const call = async (name: string, args: Record<string, unknown>) => {
            const r = await client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
            if (r.isError) throw new Error(JSON.stringify(r.content));
            return (r.content as { text?: string }[]).map((b) => b.text ?? "").join("\n");
          };
          const folder = /经验太多的目录：\n- 档案\/角色 (\S+) · 目录 (.+) · \d+ 条经验/.exec(prompt);
          if (!folder) throw new Error("没有收到经验目录");
          const memories = await call("recall", { agent: folder[1], folder: folder[2] });
          const id = /^- (m_[\w-]+)/m.exec(memories)?.[1];
          if (!id) throw new Error("没有读到档案经验");
          await call("save_skill", { name: "folder-troubleshooting", description: "排查项目 A 的重复故障", body: `先核对现象，再按经验查原因。\n\n| 现象 | 原因 | 处理 |\n| --- | --- | --- |\n| 超时 | 连接耗尽 | 检查连接池，见 mem:${id} |`, agent: folder[1] });
          await say("已读完目录并保存技能，经验保持原样。");
        } finally {
          await client.close();
          // This stand-in serves one turn; exit even where Windows taskkill is unavailable.
          setTimeout(() => process.exit(0), 500).unref();
        }
        return { stopReason: "end_turn" as const };
      }
      // FAKE_MODE=aware (test/awareness.test.ts): the task is a script. `@wait <file>` writes <file>.ready and
      // waits for <file> (the test speaks as the owner meanwhile); `@call <tool> <json>` calls an omem tool and
      // logs its result to FAKE_TOOL_LOG. Then it answers FAKE_ANSWER. The check before posting (“# 发出前复核”)
      // is answered with a rewritten conclusion, or with stay_quiet when FAKE_AWARE_QUIET is set.
      if (process.env.FAKE_MODE === "aware") {
        if (process.env.FAKE_PROMPT_FILE) appendFileSync(process.env.FAKE_PROMPT_FILE, JSON.stringify(prompt) + "\n");
        const server = sessions.get(p.sessionId)![0] as { command: string; args: string[]; env: { name: string; value: string }[] };
        const client = new Client({ name: "fake-aware", version: "1" });
        await client.connect(new StdioClientTransport({ command: server.command, args: server.args, env: { ...process.env, ...Object.fromEntries(server.env.map((e) => [e.name, e.value])) } as Record<string, string> }));
        try {
          const direct = new Set((await client.listTools()).tools.map((t) => t.name));
          const call = async (name: string, args: Record<string, unknown>) => {
            const r = await client.callTool(direct.has(name) ? { name, arguments: args } : { name: "omem_call", arguments: { tool: name, args } });
            const text = (r.content as { text?: string }[]).map((c) => c.text ?? "").join("");
            if (process.env.FAKE_TOOL_LOG) appendFileSync(process.env.FAKE_TOOL_LOG, JSON.stringify({ name, text, isError: !!r.isError }) + "\n");
            return text;
          };
          if (process.env.FAKE_ITEM_COMMANDS) {
            for (const command of JSON.parse(process.env.FAKE_ITEM_COMMANDS) as string[][]) {
              const { outcome } = await conn.requestPermission({ sessionId: p.sessionId,
                toolCall: { toolCallId: `item-${command.join("-")}`, kind: "execute", rawInput: { command } },
                options: [{ kind: "allow_once", optionId: "yes", name: "allow" }, { kind: "reject_once", optionId: "no", name: "reject" }] });
              if (process.env.FAKE_TOOL_LOG) appendFileSync(process.env.FAKE_TOOL_LOG, JSON.stringify({ command, outcome }) + "\n");
              if (process.env.FAKE_ITEM_EXECUTE) {
                const step_id = [...prompt.matchAll(/（step_id: ([^\s）]+)）/g)].at(-1)?.[1];
                if (!step_id) throw Error("执行轮没有收到要写回的步骤");
                const allowed = outcome.outcome === "selected" && outcome.optionId === "yes";
                await call("submit_item_step", { step_id, execution_status: allowed ? "executed" : "failed", result: allowed ? "已核对：示例单 A-17 已转为待复测" : "命令未获批准", refs: [] });
              }
            }
          }
          if (process.env.FAKE_ITEM_STEP) {
            if (direct.has("lark_send")) throw Error("接手调查不能直接发送飞书消息");
            await call("submit_item_step", JSON.parse(process.env.FAKE_ITEM_STEP));
          }
          if (prompt.includes("# 发出前复核")) {
            if (process.env.FAKE_AWARE_QUIET) {
              await call("stay_quiet", { reason: "本人已经处理了" });
              await say("已结束");
            } else await say("复核后的结论：本人已经补充了，按本人说的办");
            return { stopReason: "end_turn" as const };
          }
          for (const line of prompt.split("\n")) {
            const wait = /^@wait (\S+)$/.exec(line.trim());
            if (wait) {
              writeFileSync(`${wait[1]}.ready`, "1");
              while (!existsSync(wait[1])) await new Promise((r) => setTimeout(r, 50));
              continue;
            }
            const c = /^@call (\S+) (.*)$/.exec(line.trim());
            if (c) await call(c[1], JSON.parse(c[2]));
          }
          await say(process.env.FAKE_ANSWER ?? "结论：要本人看一下");
        } finally { await client.close(); }
        return { stopReason: "end_turn" as const };
      }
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
            const { expectText, ...call } = step;
            const result = await client.callTool(call);
            if (result.isError) throw new Error(JSON.stringify(result.content));
            if (expectText && !JSON.stringify(result.content).includes(expectText)) throw new Error(`工具结果缺少 ${expectText}`);
          }
        } finally { await client.close(); }
        await say(process.env.FAKE_SEARCH_ANSWER ?? "查好了。");
        return { stopReason: "end_turn" };
      }
      // FAKE_MODE=gap: a turn that spans a restart of omem (test/agent-host.test.ts). It says a first part,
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
        appendFileSync(join(home, "pair-turns.jsonl"), JSON.stringify({ key, scout, check, watching, revision, second, merge, prompt, sessionId: p.sessionId, pid: process.pid }) + "\n");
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
          } else if (revision) {
            if (prompt.includes("@revision-gate")) await gate("revision");
            if (prompt.includes("@revision-fail")) throw Error("假补答失败");
            if (prompt.includes("@same")) await say(answer);
            else if (prompt.includes("@quiet")) { await say("清单 2 的 must 不采纳：这个规则不适用于提问的订单类型。"); await call("stay_quiet", { reason: "原回答已经包括这个限制" }); }
            else await say(prompt.includes("改好的完整回答") ? "退款需要七天。" : "补充：退款需要七天。");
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
        const part = prompt.slice(prompt.lastIndexOf("# 本人新消息"));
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
