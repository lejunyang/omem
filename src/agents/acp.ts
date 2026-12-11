import { modelDisplayName } from "../core/ai-keys.ts";
import { keyedModelEnv } from "../core/config.ts";
import { packageVersion } from "../core/version.ts";
import { ClientSideConnection, ndJsonStream, type McpServer, type RequestPermissionRequest, type SessionConfigOption } from "@agentclientprotocol/sdk";
import { Readable } from "node:stream";
import type { App } from "../core/app.ts";
import type { AgentProfile } from "../core/config.ts";
import type { ProbeInfo } from "./probe.ts";
import { archiveSession } from "./session-archive.ts";
import { resolveModelChoice, resolveModelOption, sameModel, similarModels } from "./models.ts";
import { entryForProfile, extraWritableArgs, launchConfigEnv, launchSwitches, requirePluginBackend } from "./catalog.ts";
import { codexAcpEnv } from "./codex-launch.ts";
import { sandboxStartError, idleTimeoutFor, idleWatchdog, launch, stop } from "./spawn.ts";
import { commandProgressed, probeCommand, type CommandActivity } from "./command-activity.ts";
import { accountOf, privateTmpAlias } from "./sandbox.ts";
import { isQuotaMessage, noteQueueAbandoned, queuePolicyOf, queueUnavailableReason, type QueuePolicy } from "./capacity.ts";
import { claudeRateLimitEvent } from "./quota.ts";
import { agentRunError, cutSegment, replyFromSegments, sessionPrompt, type AgentEvent, type AgentProbe, type AgentRequest, type AgentResult, type SessionCleanup } from "./types.ts";
import { keyEnv } from "../core/ai-keys.ts";
import { registerRelayClient } from "../core/ai-relay-addr.ts";
import { NetworkUnavailableError } from "./network-policy.ts";

// Provider queue text shown as a normal message by some CLIs (traex included).
const QUEUE_TEXT = /(?:排队|队列|queue[d]?|waiting (?:in )?(?:the )?queue)[^\d]{0,20}(\d+)?/i;
const QUEUE_END_TEXT = /(?:已排到|轮到你|队列已结束|(?:no longer|out of) (?:in )?queue|开始处理你的请求)/i;
// Housekeeping lines some CLIs print as message text before the model answers.
// Also the agent's own warnings about its setup (a model its catalog has no metadata for, features under development).
/** How many times one turn is sent on after the agent ended it over a refused operation. */
const REFUSED_RETRIES = 2;
/** An agent that ends its turn over a refusal does so within seconds of it. */
const REFUSED_END_MS = 30_000;
/** Most silence allowed while the agent runs a command that keeps working (profile `commandIdleTimeoutMs` overrides). */
export const COMMAND_IDLE_MS = 2 * 60 * 60_000;
/** Silence allowed in a command where its processes cannot be looked at (not Linux). */
export const COMMAND_IDLE_UNMEASURED_MS = 30 * 60_000;
/** How often the processes of a silent command are looked at. */
let commandLookMs = 60_000;
export function setCommandLookForTests(ms: number) { const before = commandLookMs; commandLookMs = ms; return before; }
const AGENT_NOTICE = /^(?:Skill descriptions were shortened|Disable unused skills or plugins|Warning: (?:Model metadata for\b|Under-development features enabled))/i;
/**
 * Before the model's first output in a turn (or while the session starts), any "Warning:" / "Config warning:"
 * line is the CLI starting up: settings it ignores, a plugin source it could not update, a repository it cannot reach.
 */
const STARTUP_NOTICE = /^(?:Config warning|Warning):/i;
/**
 * The notice paragraphs a message chunk starts with (a notice line, the indented lines under it, the blank lines
 * after), and the text after them: an agent may send its first real sentence in the same chunk.
 */
export function splitNotices(chunk: string, starting: boolean): { notices: string[]; rest: string } {
  const lines = chunk.split("\n");
  const notices: string[] = [];
  let i = 0;
  for (;;) {
    let j = i;
    while (j < lines.length && !lines[j]!.trim()) j++;
    const head = lines[j]?.trim();
    if (!head || !(AGENT_NOTICE.test(head) || (starting && STARTUP_NOTICE.test(head)))) break;
    const notice = [head];
    for (j++; j < lines.length && /^\s+\S/.test(lines[j]!); j++) notice.push(lines[j]!.trim());
    notices.push(notice.join("\n"));
    i = j;
  }
  if (!notices.length) return { notices, rest: chunk };
  while (i < lines.length && !lines[i]!.trim()) i++;
  return { notices, rest: lines.slice(i).join("\n") };
}
/**
 * Codex hands a provider's error back as the turn's last message instead of failing it: "exceeded
 * retry limit, last status: 429 Too Many Requests", "unexpected status 403 Forbidden: …", "We're
 * currently experiencing high demand…". Such a turn is a failure (`codexErrorReply`).
 * So is "The 'gpt-x' model is not supported when using Codex with a ChatGPT account": the
 * logged-in account cannot use that model; another model or backend can.
 */
const CODEX_ERROR_REPLY = /^(?:exceeded retry limit, last status: (\d{3})\b|unexpected status (\d{3})\b|We[’']re currently experiencing high demand\b)/i;
const CODEX_MODEL_REFUSED = /^The '([^']+)' model is not supported when using Codex with\b/i;
export function codexErrorReply(last: string): Error | null {
  const refused = CODEX_MODEL_REFUSED.exec(last.trim());
  if (refused) return agentRunError(`后端不让这个账号用模型 ${refused[1]}：${last.trim().slice(0, 300)}`, "unavailable", false, refused[1]);
  const m = CODEX_ERROR_REPLY.exec(last.trim());
  if (!m) return null;
  const status = Number(m[1] ?? m[2] ?? 503);
  // Busy or failing upstream: worth another backend. A refusal (403, 404…): not retried as busy.
  return agentRunError(`后端报错：${last.trim().slice(0, 300)}`, status === 429 || status >= 500 ? "rate-limit" : "other");
}
/**
 * The provider's safeguards stopped the turn (Claude Code: stopReason "refusal", and the turn's text is the
 * API error — "…'s safeguards flagged this message…", "This request was blocked as our automated systems
 * flagged…" — not an answer). It concerns this request on this provider, not the backend: another one
 * takes the same request, and this one stays in use for the next runs. The text is only matched where the
 * error itself begins a line of the last segment, so an answer that quotes it is still an answer.
 */
const SAFEGUARD_REFUSAL = /(?:^|\n)(?:API Error: [^\n]{0,80}safeguards flagged this message|This request was blocked as our automated systems flagged)/;
export function safeguardRefusal(name: string, stopReason: string, last: string): Error | null {
  if (stopReason !== "refusal" && !SAFEGUARD_REFUSAL.test(last)) return null;
  const why = /competing model products/i.test(last) ? "判定可能违反提供方关于开发竞品模型的条款"
    : /safeguards flagged/i.test(last) ? "提供方的安全检查拦下了这次请求" : "模型拒绝回答";
  return agentRunError(`${name} 触发了风控，拒绝回答这次请求（${why}）`, "refused");
}
const STREAM_QUOTA_NOTICE = /^⚠\uFE0F? Individual quota reached\. Please upgrade your subscription to increase your limits\.(?: Resets in (?:\d+[dhms]\s*)+\.)?$/i;

function optionValues(option: SessionConfigOption): string[] {  if (option.type !== "select") return [];
  const out: string[] = [];
  for (const o of option.options as unknown[]) {
    const group = o as { options?: { value: string }[]; value?: string };
    if (Array.isArray(group.options)) out.push(...group.options.map((x) => x.value));
    else if (typeof group.value === "string") out.push(group.value);
  }
  return out;
}

/** Option names → values, for a model chosen by the name the agent shows (Doubao's ids are numbers). */
function optionNames(option: SessionConfigOption): Map<string, string> {
  const out = new Map<string, string>();
  if (option.type !== "select") return out;
  for (const o of option.options as unknown[]) {
    const group = o as { options?: { value: string; name?: string }[]; value?: string; name?: string };
    for (const x of Array.isArray(group.options) ? group.options : [group]) if (typeof x.value === "string" && typeof x.name === "string" && x.name) out.set(x.name, x.value);
  }
  return out;
}

/**
 * What the agent tells about each model besides its id: the entry's description and `_meta` (a
 * provider may put a model's daily limit or what is left of it there). Kept as text, not parsed:
 * which fields mean what differs per agent, and the chooser reads it as written.
 */
export function modelNotes(option: SessionConfigOption | undefined, available?: { modelId: string; name?: string; description?: string | null; _meta?: unknown }[] | null): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (id: unknown, e: { name?: unknown; description?: unknown; _meta?: unknown }) => {
    if (typeof id !== "string") return;
    const parts = [
      typeof e.description === "string" && e.description.trim() ? e.description.trim() : "",
      e._meta && typeof e._meta === "object" && Object.keys(e._meta).length ? JSON.stringify(e._meta) : "",
    ].filter(Boolean);
    if (parts.length) out[id] = parts.join(" ").slice(0, 300);
  };
  if (option?.type === "select") {
    for (const o of option.options as unknown[]) {
      const group = o as { options?: Record<string, unknown>[]; value?: unknown };
      if (Array.isArray(group.options)) for (const x of group.options) add(x.value, x);
      else add(group.value, group as Record<string, unknown>);
    }
  }
  for (const m of available ?? []) add(m.modelId, m);
  return out;
}

export type AcpOpenOptions = {
  ownSandbox?: AgentRequest["ownSandbox"];
  workspace?: AgentRequest["workspace"];
  app?: App;
  runId?: string | null;
  signal?: AbortSignal;
  cwd: string;
  cleanup?: SessionCleanup;
  mcp?: AgentRequest["mcp"];
  extraMcp?: AgentRequest["extraMcp"];
  allowWrites?: boolean;
  modes?: string[];
  fullAccess?: boolean;
  backendFull?: boolean;
  acpWritable?: boolean;
  env?: Record<string, string>;
  /** Continue an earlier agent session (resume, or load when only that is offered). */
  resumeSessionId?: string;
  /** Standing instructions, as the session's system prompt when the agent takes one. */
  system?: string;
  probe?: boolean;
  strictSelection?: AgentRequest["strictSelection"];
  /** Max time to wait in the provider queue before failing with kind="queue". 0 = unlimited. */
  queueTimeoutMs?: number;
  /** How the agent's requests wait in an API key's minute queue in omem's relay, asked per request (the process's current turn may be an answer or not). */
  relay?: AgentRequest["relay"];
  /**
   * A run's turn that may live on through a restart of omem (agents/hosted.ts): which run and which of
   * its roles or checks. One a host already holds for it is taken back instead of starting a new one.
   */
  host?: { runId: string; slot: string };
  attached?: import("./hosted.ts").Attached;
};

/**
 * A connected ACP agent session that can take several prompt turns. Threads
 * keep one alive between messages so the agent keeps its own working context
 * (files read, tool results); one-shot runs open, prompt once and close.
 */
export type AcpHandle = {
  sessionId: string;
  agent: string;
  /** true when an earlier session was resumed (the agent remembers it). */
  resumed: boolean;
  /** true when the standing instructions went in as the session's system prompt. */
  system: boolean;
  alive(): boolean;
  retargetHost?(runId: string, slot: string): void;
  prompt(text: string, emit: (e: AgentEvent) => void, signal?: AbortSignal): Promise<AgentResult>;
  close(): void;
  stopped?: Promise<void>;
  /** Remove an omem-owned temporary session from the backend list, when advertised. */
  discard(): Promise<void>;
  /**
   * Hand words to the turn in progress without waiting for it to call a tool (codex-acp's
   * `_session/steering`): "injected" when the turn took them; otherwise the caller keeps them for later.
   */
  steer(text: string): Promise<"injected" | "idle" | "unsupported" | "failed">;
  /** A command the agent runs is under way in this turn (words steered in now can make the agent move it to the background). */
  runningCommand?(): boolean;
  probe?: AgentProbe;
};

/** How long a run that named a thinking level waits, within one session, for the agent to list that setting. */
let effortWaitMs = 3_000;
export function setEffortWaitForTests(ms: number) {
  effortWaitMs = ms;
}

/**
 * How long to wait before opening a fresh session when the agent listed less than it is known to have
 * (openAcpOnce `cutDown`): for a run whose model or level was named, and for the others (which go on with
 * the agent's defaults once these are used up).
 */
let catalogRetryMs = { named: [15_000, 30_000, 60_000, 120_000], other: [15_000, 45_000] };
export function setCatalogRetryForTests(v: typeof catalogRetryMs) {
  const before = catalogRetryMs;
  catalogRetryMs = v;
  return before;
}

/**
 * Detect a backend's models again because a session did not list the one a run asked for, and save what
 * it lists now (probe.ts saveProbe, which notes renames). A list clearly shorter than the last is the same
 * cut-down catalog the session got, not what the backend has: not saved, null, and the run waits as before.
 * Runs missing a model at the same time share one detection; a saved one is reused for some minutes.
 */
const redetections = new WeakMap<App, Map<string, { at: number; done: Promise<ProbeInfo | null>; found?: boolean }>>();
const REDETECT_REUSE_MS = 10 * 60_000, REDETECT_RETRY_MS = 60_000;
async function redetectModels(app: App, profile: AgentProfile, emitSetup: (e: AgentEvent) => void): Promise<ProbeInfo | null> {
  if (profile.keyModels || profile.transport !== "acp") return null;
  const userId = accountOf(profile)?.userId;
  const key = `${profile.id}@${userId ?? ""}`;
  const mine = redetections.get(app) ?? new Map();
  redetections.set(app, mine);
  const last = mine.get(key);
  if (last && (last.found === undefined || Date.now() - last.at < (last.found ? REDETECT_REUSE_MS : REDETECT_RETRY_MS))) return last.done;
  emitSetup({ type: "status", text: `${profile.name ?? profile.id} 这次没有列出指定的模型，先重新检测它的模型列表` });
  const entry: { at: number; done: Promise<ProbeInfo | null>; found?: boolean } = { at: Date.now(), done: Promise.resolve(null) };
  entry.done = (async (): Promise<ProbeInfo | null> => {
    const { probeProfile, saveProbe, cachedProbe } = await import("./probe.ts");
    const before = cachedProbe(app, profile.id, userId);
    const probe = await probeProfile({ ...profile, model: undefined, effort: undefined }, app);
    if (probe.error || !probe.models.length) return null;
    if (before && !before.error && probe.models.length < Math.ceil(distinctModels(before) * 0.8)) return null;
    saveProbe(app, profile.id, probe, userId);
    return cachedProbe(app, profile.id, userId);
  })().catch(() => null).then((p) => { entry.found = !!p; return p; });
  mine.set(key, entry);
  return entry.done;
}

/** How many models a probe lists, counting once a model also listed under its display name (recordModelId adds those). */
function distinctModels(p: ProbeInfo) {
  const names = Object.entries(p.modelNames ?? {}).filter(([id, name]) => !sameModel(id, name)).map(([, name]) => name);
  const kept: string[] = [];
  for (const m of p.models) if (!kept.some((k) => sameModel(k, m)) && !names.some((n) => sameModel(n, m))) kept.push(m);
  return kept.length;
}

/**
 * Open a session, and open a fresh one after a wait when the agent's list of models or thinking levels
 * came back cut down. An adapter that cannot fetch its model catalog at that moment (a flaky network, a
 * login being refreshed) serves a shorter built-in list without thinking levels; seen on a real machine,
 * the same backend lists everything again a minute or a few later, and a session started on the cut-down
 * list tends to hang. A run that named its model or level keeps trying for some minutes and then fails
 * with a retryable error; one that did not goes on with the agent's defaults after two tries.
 */
export async function openAcp(profile: AgentProfile, opts: AcpOpenOptions, emitSetup: (e: AgentEvent) => void = () => {}): Promise<AcpHandle> {
  profile = { ...profile, idleTimeoutMs: idleTimeoutFor(profile) };
  const named = !!(opts.strictSelection?.model || opts.strictSelection?.effort);
  const waits = named ? catalogRetryMs.named : catalogRetryMs.other;
  let redetected = false;
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= waits.length;
    try {
      return await openAcpOnce(profile, last && !named ? { ...opts, tolerateCatalog: true } : opts, emitSetup);
    } catch (e) {
      if (!(e instanceof Error) || (e as { kind?: string }).kind !== "catalog" || opts.probe || opts.signal?.aborted) throw e;
      // A model the session does not list: detect the backend's models again before waiting it out. Still there
      // (the session only got a short catalog) or renamed: open again now. Gone: say so, with what is close.
      const missing = (e as { missing?: { key: string; value: string } }).missing;
      if (!redetected && missing?.key === "model" && opts.app) {
        redetected = true;
        const fresh = await redetectModels(opts.app, profile, emitSetup);
        if (fresh) {
          const { renamedModel } = await import("./probe.ts");
          if (fresh.models.some((m) => sameModel(m, missing.value)) || renamedModel(opts.app, fresh, missing.value, fresh.models)) continue;
          const close = similarModels(missing.value, fresh.models);
          throw agentRunError(`指定的模型 ${missing.value} 不可用：刚重新检测过 ${fresh.agent}，它已经没有这个模型了${close.length ? `，最接近的是 ${close.join("、")}；在 设置 → AI 里把用到 ${missing.value} 的地方换成它` : `，现在列出 ${fresh.models.slice(0, 12).join("、")}；在 设置 → AI 里换一个`}`, "other", false, missing.value);
        }
      }
      if (last) throw e;
      const wait = waits[attempt];
      emitSetup({ type: "status", text: `${e.message}；${Math.round(wait / 1000)} 秒后重开会话再试（第 ${attempt + 1} 次）` });
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(new Error("CANCELLED")); };
        const timer = setTimeout(() => { opts.signal?.removeEventListener("abort", onAbort); resolve(); }, wait);
        opts.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}

async function openAcpOnce(profile: AgentProfile, opts: AcpOpenOptions & { tolerateCatalog?: boolean }, emitSetup: (e: AgentEvent) => void = () => {}): Promise<AcpHandle> {
  if (opts.signal?.aborted) throw new Error("CANCELLED");
  // What this backend listed the last time it was probed (probe.ts): what it is known to have.
  const probes = opts.app && !opts.probe ? await import("./probe.ts") : null;
  const known = probes ? probes.cachedProbe(opts.app!, profile.id, accountOf(profile)?.userId) : null;
  // The model and level go in at launch where the backend takes them (catalog.ts launchConfig): the session then
  // runs on them even while its catalog lists neither. A level the backend is known not to have for the model is left out.
  // An empty list for the model, from a catalog that predates it, is no answer: the level goes in at launch.
  const listed = probes && known && !known.error ? probes.effortsFor(known, profile.model) : null;
  // A level the model does not have (a group set to medium, a model with none / low / high / max) would leave
  // the backend on its own default: the nearest level it has instead, stronger first. Not when it was named.
  // A model the probe knows to have no levels at all (TraeX's Seed models) has nothing to set, named or not: a level
  // that came along from a group or candidate entry is dropped instead of failing a run that required it.
  const noLevels = !!profile.effort && !!listed && !listed.length && !entryForProfile(profile)?.launchConfig?.effort;
  if (noLevels) {
    emitSetup({ type: "status", text: `${modelDisplayName(profile.model) || "这个模型"} 没有思考强度设置，不用 ${profile.effort}，按它的默认` });
    profile = { ...profile, effort: undefined };
  }
  const fitted = listed && !opts.strictSelection?.effort ? probes!.fitEffort(profile.effort, listed) : profile.effort;
  if (fitted !== profile.effort) {
    emitSetup({ type: "status", text: `${modelDisplayName(profile.model) || "这个模型"} 没有思考强度 ${profile.effort}，改用 ${fitted}` });
    profile = { ...profile, effort: fitted };
  }
  const levelKnown = !profile.effort || !listed || listed.includes(profile.effort) || (!listed.length && !!entryForProfile(profile)?.launchConfig?.effort);
  // A key's model settings (Codex's context window in its CODEX_CONFIG) are the base the launch config adds to.
  const atLaunch = opts.probe ? {} : launchConfigEnv({ ...profile, env: { ...profile.env, ...keyedModelEnv(profile) } }, { model: profile.model, effort: levelKnown ? profile.effort : null });
  let emit = emitSetup;
  let touch = () => {};
  // A run's turn may be held by an agent host through a restart of omem (hosted.ts): take it back when one
  // holds this one; otherwise start the agent under a new host when this turn may live on, as before when not.
  const hosted = opts.host && opts.app && !opts.probe ? await import("./hosted.ts") : null;
  const hostLaunch = hosted ? hosted.hostPlan(opts.app!, profile, opts) : null;
  const taken = opts.attached ?? (hosted && opts.host ? await hosted.claimHost(opts.app!, opts.host, profile.id, opts.cwd, opts.mcp?.token) : null);
  const relay = !taken && profile.keyRelay && !opts.probe ? registerRelayClient(profile.id, (text) => {
    touch();
    emit({ type: "status", text });
  }, opts.relay) : undefined;
  if (hostLaunch && relay) hostLaunch.relayToken = relay.token;
  const overrides = { ...atLaunch, ...opts.mcp?.env, ...opts.env };
  const env = { ...profile.env, ...overrides };
  const child = taken ? taken.child as unknown as ReturnType<typeof launch> : await (await import("./egress-run.ts")).launchRun(profile, { ...opts, hostLaunch: hostLaunch ?? undefined }, (sandbox, ownSandbox) => {
    requirePluginBackend(profile);
    const memoryOff = launchSwitches(profile);
    const launchEnv = { ...memoryOff.env, ...profile.env, ...keyEnv(profile, relay?.token), ...overrides };
    // What omem's sandbox lets this run write, minus the backend's own state: its scratch and artifact folders, the workspace.
    const writable = extraWritableArgs(profile, [...(ownSandbox?.plan.work.rw ?? opts.workspace?.rw ?? []), launchEnv.OMEM_ARTIFACTS, launchEnv.OMEM_RUN_DIR]);
    return launch(profile.command, [...profile.args, ...memoryOff.args, ...writable], { cwd: opts.cwd, env: codexAcpEnv(profile, launchEnv), workspace: opts.workspace, ownSandbox, sandbox, host: hostLaunch ?? undefined });
  }).catch((error) => {
    relay?.close();
    throw error;
  });
  const guardedToken = env.OMEM_COMMAND_GATE && env.OMEM_TOKEN === opts.mcp?.token ? opts.mcp?.token : undefined;
  if (guardedToken) (await import("./tools.ts")).trackCommandTurns(guardedToken);
  const stopped = new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.once("error", () => resolve()); });
  void stopped.then(() => relay?.close());
  if (hosted && child instanceof hosted.HostedChild) await hosted.configureHost(opts.app!, child, profile, opts.mcp?.token, text => { touch(); emit({ type: "status", text }); }, opts.signal, taken ?? undefined, opts.relay);
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-4000);
  });
  let dead = false;
  let fail: (e: Error) => void = () => {};
  let failed = new Promise<never>((_, reject) => (fail = reject));
  failed.catch(() => {});
  // Killed by a signal (no exit code): possibly a restart of omem stopping its children first (runs.ts graceForInterrupt).
  const exitError = (code: number | null) => Object.assign(new Error(`Agent 进程退出（${code}）${/auth|login|登录|unauthori/i.test(stderr) ? "：需要登录对应 Agent CLI" : ""}\n${stderr.slice(-800)}`.trimEnd()), code === null ? { interrupted: true } : {});
  child.once("error", (e) => {
    dead = true;
    fail(e);
  });
  child.once("exit", (code) => {
    dead = true;
    fail(exitError(code));
  });
  // Everything the agent says goes to the emitter of the turn in progress.
  let replaying = false;
  /** The newest option list the agent sent on its own (`config_option_update`), until setup reads it. */
  let announced: SessionConfigOption[] | null = null;
  let onAnnounced: (() => void) | null = null;
  let text = "";
  let contextUsage: AgentResult["contextUsage"];
  let sessionId = "";
  let discard: (() => Promise<void>) | undefined;
  /** Set when setup gives up on a session it resumed that is still good (a cut-down catalog): it is not deleted. */
  let keepSession = false;
  // Text between tool calls; the last segment is the reply proper (see replyFromSegments).
  let segments: string[] = [""];
  // Whether the model produced anything real (text, thought, tool call) in the current turn.
  let gotOutput = false;
  // The tool call the agent last started and has not finished, while nothing came after it: silence
  // then is that call's (a command that does not end, a backend waiting on an approval of its own).
  let inTool: string | null = null;
  /** The kind of the tool call in progress (`execute`: a command the agent runs) and when it began. */
  let inToolKind: string | undefined;
  let inToolSince = 0;
  /** When the turn under way began: tool calls started before it belong to an earlier turn. */
  let turnStartedAt = 0;
  // The last operation omem refused in the turn under way (codex-family agents end the turn on one).
  let refused: { message: string; files: boolean; at: number } | null = null;
  // Remember unknown session update kinds once per process (for OMEM_DEBUG_ACP).
  const seenUnknown = new Set<string>();
  // The active prompt registers queue handling here so sessionUpdate can switch watchdogs.
  let promptQueue: { enter: (position?: number, message?: string) => void; exit: () => void } | null = null;
  const tools = new Map<string, { title: string; kind?: string; status?: string; startedAt?: number; input?: unknown }>();
  // What each tool call said it touches, for a permission request that names the call by id only (withKnownCall).
  const callShapes = new Map<string, Partial<RequestPermissionRequest["toolCall"]>>();
  const rememberShape = (u: RequestPermissionRequest["toolCall"]) => {
    const prev = callShapes.get(u.toolCallId) ?? {};
    const next = { ...prev, ...(u.kind ? { kind: u.kind } : {}), ...(u.title ? { title: u.title } : {}),
      ...(u.locations?.length ? { locations: u.locations } : {}), ...(u.content?.length ? { content: u.content } : {}), ...(u.rawInput != null ? { rawInput: u.rawInput } : {}) };
    if (!next.locations && !next.content && next.rawInput === undefined) return;
    callShapes.delete(u.toolCallId);
    callShapes.set(u.toolCallId, next);
    // Calls that never report an end are forgotten oldest first.
    if (callShapes.size > 200) callShapes.delete(callShapes.keys().next().value!);
  };
  const output = new WritableStream<Uint8Array>({
    write: (chunk) => new Promise((resolve, reject) => child.stdin.write(chunk, (e) => (e ? reject(e) : resolve()))),
  });
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  // Tap raw lines: the SDK validates session/update against its schema and drops
  // non-standard kinds (traex queue_begin/queue_end), so queue state is read here.
  let pending = "";
  child.stdout.on("data", (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    let nl: number;
    while ((nl = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (/queue/i.test(line)) sniffQueue(line);
    }
    if (pending.length > 1_000_000) pending = "";
  });
  /** The turn a host held through a restart: what the agent said in it so far, replayed at its first prompt(). */
  let heldTurn = taken?.hello.turn ?? null;
  const emitNow = (e: AgentEvent) => emit(e);
  const queueNow = () => promptQueue;
  function sniffQueue(line: string) {
    let msg: { method?: string; params?: { update?: Record<string, unknown> } };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const u = msg.params?.update;
    if (msg.method !== "session/update" || !u) return;
    const q = queueStatusOf(u);
    if (!q) return;
    touch();
    emit({ type: "queue", ...q });
    if (q.queued) promptQueue?.enter(q.position, q.message);
    else promptQueue?.exit();
  }
  // In a sandbox /tmp is the run's own folder, next to its scratch folder: the agent's file tool may write there.
  const ownTmp = opts.ownSandbox?.plan.privateTmp ?? opts.workspace?.privateTmp;
  const scratch = [(opts.ownSandbox || ownTmp) && "/tmp", privateTmpAlias(ownTmp), opts.ownSandbox?.runDir].filter((p): p is string => !!p);
  const connection = new ClientSideConnection(
    () => ({
      async requestPermission(request) {
        touch();
        const { acpPermission, withKnownCall } = await import("./acp-permission.ts");
        request = { ...request, toolCall: withKnownCall(request.toolCall, callShapes.get(request.toolCall.toolCallId)) };
        const { optionId, message } = await acpPermission(request, {
          app: opts.app, token: opts.mcp?.token, runId: opts.runId, backend: profile.id, cwd: opts.cwd,
          guardedDir: guardedToken ? env.OMEM_COMMAND_GATE : undefined,
          writable: opts.acpWritable ?? !!opts.allowWrites, scratch,
        });
        emit({ type: "status", text: message });
        if (!optionId || request.options.find(o => o.optionId === optionId)?.kind.startsWith("reject")) {
          refused = { message, files: ["edit", "delete", "move"].includes(request.toolCall.kind ?? ""), at: Date.now() };
        }
        return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
      },
      async sessionUpdate({ sessionId: updatedSession, update }) {
        onUpdate(updatedSession, update, false);
      },
      async readTextFile() {
        throw new Error("omem does not expose client fs");
      },
      async writeTextFile() {
        throw new Error("omem does not expose client fs");
      },
    }),
    ndJsonStream(output, input),
  );
  /**
   * One session update. `quiet`: one replayed from a held turn that omem had already seen before the
   * restart (it counts for the reply, its events are not reported again).
   */
  function onUpdate(updatedSession: string, update: Parameters<NonNullable<ReturnType<ConstructorParameters<typeof ClientSideConnection>[0]>["sessionUpdate"]>>[0]["update"], quiet: boolean) {
        if (sessionId && updatedSession !== sessionId) return;
        touch();
        if (update.sessionUpdate === "config_option_update") {
          announced = update.configOptions;
          onAnnounced?.();
          return;
        }
        if (replaying) return; // history replayed by session/load is not new output
        const emit = quiet ? () => {} : emitNow;
        const promptQueue = quiet ? null : queueNow();
        switch (update.sessionUpdate) {
          case "usage_update": {
            // claude-agent-acp passes Claude's rate-limit info along on a usage update.
            const limit = claudeRateLimitEvent((update._meta as Record<string, unknown> | undefined)?.["_claude/rateLimit"]);
            if (limit) emit(limit);
            if (Number.isFinite(update.used) && update.used >= 0 && Number.isFinite(update.size) && update.size > 0) {
              contextUsage = { used: update.used, size: update.size };
              emit({ type: "usage", ...contextUsage });
            }
            break;
          }
          case "agent_message_chunk":
            inTool = null;
            if (update.content.type === "text") {
              // CLI notices (traex: "Skill descriptions were shortened…", "Config warning: … is ignored") are not the answer.
              const { notices, rest: chunk } = splitNotices(update.content.text, !gotOutput);
              for (const notice of notices) emit({ type: "status", text: notice.slice(0, 500) });
              if (notices.length && !chunk.trim()) break;
              gotOutput = true;
              text += chunk;
              segments[segments.length - 1] += chunk;
              if (!STREAM_QUOTA_NOTICE.test(chunk.trim())) emit({ type: "text", text: chunk });
              // Some agents show provider queue state as ordinary message text.
              const q = QUEUE_TEXT.exec(chunk);
              if (q) {
                const position = q[1] ? Number(q[1]) : undefined;
                promptQueue?.enter(Number.isFinite(position) ? position : undefined);
              } else if (QUEUE_END_TEXT.test(chunk)) promptQueue?.exit();
            }
            break;
          case "agent_thought_chunk":
            gotOutput = true;
            inTool = null;
            if (update.content.type === "text") emit({ type: "thought", text: update.content.text });
            break;
          case "tool_call": {
            gotOutput = true;
            cutSegment(segments, update.title);
            const t = { title: update.title, kind: update.kind ?? undefined, status: update.status ?? "pending", startedAt: Date.now(), input: update.rawInput };
            tools.set(update.toolCallId, t);
            rememberShape(update);
            inTool = t.status === "completed" || t.status === "failed" ? null : t.title;
            inToolKind = inTool ? t.kind : undefined;
            inToolSince = t.startedAt;
            emit({ type: "tool", id: update.toolCallId, title: t.title, kind: t.kind, status: t.status, input: update.rawInput });
            break;
          }
          case "tool_call_update": {
            const prev = tools.get(update.toolCallId) ?? { title: update.title ?? "tool" };
            const t = { ...prev, kind: update.kind ?? prev.kind, title: update.title ?? prev.title, status: update.status ?? prev.status, input: update.rawInput ?? prev.input };
            tools.set(update.toolCallId, t);
            if (update.status === "completed" || update.status === "failed") {
              callShapes.delete(update.toolCallId);
              if (inTool === t.title) { inTool = null; inToolKind = undefined; }
            } else {
              rememberShape(update);
              inTool = t.title;
              inToolKind = t.kind;
              inToolSince = (t as { startedAt?: number }).startedAt ?? Date.now();
            }
            // How long the call took (diag reports the p90; slow omem tools show up there).
            const { startedAt, input, ...shown } = t;
            if (update.status === "completed" || update.status === "failed") {
              const output = toolOutput(update.content, update.rawOutput);
              // The arguments: Claude's adapter announces a call with rawInput {} and fills it in a later update,
              // so the finishing event carries them for every kind (long strings cut, e.g. a file being written).
              const args = keptInput(input);
              emit({ type: "tool", id: update.toolCallId, ...shown, ...(args !== undefined ? { input: args } : {}), ...(startedAt ? { ms: Date.now() - startedAt } : {}), ...(output ? { output } : {}) });
            }
            break;
          }
          case "plan":
            emit({ type: "plan", entries: update.entries.map((e) => ({ content: e.content, status: e.status })) });
            break;
          default: {
            // Non-standard kinds that survive SDK validation; queue state is read from raw lines (sniffQueue).
            if (!seenUnknown.has(update.sessionUpdate)) {
              seenUnknown.add(update.sessionUpdate);
              if (process.env.OMEM_DEBUG_ACP) console.warn(`[acp] 未识别的 sessionUpdate：${update.sessionUpdate}`, JSON.stringify(update).slice(0, 500));
            }
          }
        }
  }
  /** Replay what a host held of the turn: the part omem had seen quietly, the rest as new output. */
  function replayHeld(t: NonNullable<typeof heldTurn>) {
    t.log.forEach((line, i) => {
      const quiet = t.first + i < t.delivered;
      let m: { method?: string; params?: { sessionId?: string; update?: unknown } };
      try { m = JSON.parse(line); } catch { return; }
      if (m.method !== "session/update" || !m.params?.update) return;
      if (!quiet && /queue/i.test(line)) sniffQueue(line);
      onUpdate(m.params.sessionId ?? sessionId, m.params.update as never, quiet);
    });
  }
  const close = () => {
    dead = true;
    stop(child);
  };
  const onSetupAbort = () => { fail(new Error("CANCELLED")); close(); };
  opts.signal?.addEventListener("abort", onSetupAbort, { once: true });
  if (opts.signal?.aborted) onSetupAbort();
  // Setup gets the profile's idle budget too.
  const setupWatch = idleWatchdog(profile.idleTimeoutMs, () => {
    fail(new Error(`Agent 超过 ${Math.round(profile.idleTimeoutMs / 1000)} 秒没有任何活动，已停止`));
    close();
  });
  touch = () => setupWatch.touch();
  try {
    // A turn taken back from a host: the agent was set up by the omem before the restart, as recorded.
    const init = taken ? { agentCapabilities: JSON.parse(taken.row.caps) as unknown, agentInfo: { name: taken.row.agent, version: "" } } : await Promise.race([
      connection.initialize({
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "omem", version: packageVersion() },
      }),
      failed,
    ]);
    touch();
    const caps = init.agentCapabilities as { mcpCapabilities?: { http?: boolean }; loadSession?: boolean; sessionCapabilities?: { resume?: unknown; delete?: unknown; systemPrompt?: unknown } } | undefined;
    const httpMcp = !!caps?.mcpCapabilities?.http;
    // Standing instructions as the system prompt (ACP systemPrompt, append mode): not a message the
    // agent can compact away, and Codex keeps them with a resumed session. Sent again on resume,
    // since some agents (Claude Code) set the system prompt per process.
    const system = opts.system && caps?.sessionCapabilities?.systemPrompt ? { systemPrompt: { mode: "append", content: [{ type: "text", text: opts.system }] } } : {};
    const mcpServers: McpServer[] = opts.mcp
      ? httpMcp
        ? [{ type: "http", name: opts.mcp.name ?? "omem", url: opts.mcp.url, headers: [{ name: "authorization", value: `Bearer ${opts.mcp.token}` }] }]
        : [
            {
              name: opts.mcp.name ?? "omem",
              command: opts.mcp.stdio.command,
              args: opts.mcp.stdio.args,
              env: Object.entries({ OMEM_URL: opts.mcp.baseUrl, OMEM_TOKEN: opts.mcp.token }).map(([name, value]) => ({ name, value })),
            },
          ]
      : [];
    for (const [name, srv] of Object.entries(opts.extraMcp ?? {})) {
      if ("url" in srv) {
        if (httpMcp) mcpServers.push({ type: "http", name, url: srv.url, headers: Object.entries(srv.headers).map(([n, value]) => ({ name: n, value })) });
        else emitSetup({ type: "status", text: `该 Agent 不支持 HTTP MCP，跳过 ${name}` });
      } else mcpServers.push({ name, command: srv.command, args: srv.args, env: Object.entries(srv.env).map(([n, value]) => ({ name: n, value })) });
    }
    type SessionInfo = {
      sessionId?: string;
      modes?: { availableModes: { id: string }[]; currentModeId: string } | null;
      configOptions?: SessionConfigOption[] | null;
      /** Older agents (gemini, qwen, …) list models here and switch with session/set_model. */
      models?: { availableModels?: { modelId: string; name?: string }[]; currentModelId?: string } | null;
    };
    let session: SessionInfo | null = taken ? {} : null;
    let resumed = !!taken?.row.resumed;
    if (taken) sessionId = taken.row.session_id;
    else if (opts.resumeSessionId && (caps?.sessionCapabilities?.resume || caps?.loadSession)) {
      try {
        if (caps.sessionCapabilities?.resume)
          session = (await Promise.race([connection.resumeSession({ sessionId: opts.resumeSessionId, cwd: opts.cwd, mcpServers, ...system }), failed])) as SessionInfo;
        else {
          replaying = true;
          session = (await Promise.race([connection.loadSession({ sessionId: opts.resumeSessionId, cwd: opts.cwd, mcpServers, ...system }), failed])) as SessionInfo;
          replaying = false;
        }
        sessionId = opts.resumeSessionId;
        resumed = true;
      } catch (e) {
        replaying = false;
        if (dead) throw e;
        emitSetup({ type: "status", text: `无法恢复之前的 Agent 会话，改为新会话：${(e as Error).message.slice(0, 120)}` });
      }
    }
    if (!session) {
      session = (await Promise.race([connection.newSession({ cwd: opts.cwd, mcpServers, ...system }), failed])) as SessionInfo;
      sessionId = session.sessionId!;
    }
    opts.cleanup?.created(sessionId);
    if (taken) hosted!.protectSession(opts.app!, sessionId, taken.hello.hostPid);
    let disposal: Promise<void> | undefined;
    discard = () => disposal ??= (async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const operation = async () => {
          if (opts.signal?.reason instanceof NetworkUnavailableError) throw opts.signal.reason;
          if (resumed) return;
          if (!caps?.sessionCapabilities?.delete && profile.archiveArgs?.length) {
            close();
            await archiveSession(profile, sessionId, opts.cwd, opts.env);
          } else if (caps?.sessionCapabilities?.delete) {
            // A cancelled/failed prompt has already rejected `failed`; cleanup has its own budget.
            // The agent keeps sessions on disk, so one whose process has gone (or whose connection
            // closed while it sat idle in the background pool) is deleted through a new connection.
            const here = dead ? Promise.reject(new Error("ACP connection closed")) : connection.deleteSession({ sessionId }).catch(e => { throw promptError(e); });
            await Promise.race([here, new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("会话清理超时")), 5000);
            })]).catch(async (e) => {
              if (!dead && !/connection closed|EPIPE|ECONNRESET|会话清理超时/i.test((e as Error).message)) throw e;
              close();
              if (opts.signal?.reason instanceof NetworkUnavailableError) throw opts.signal.reason;
              await deleteAcpSession(profile, sessionId, opts.cwd, { ...opts.mcp?.env, ...opts.env }, opts.signal?.reason instanceof NetworkUnavailableError ? opts.signal : undefined);
            });
          } else {
            throw new Error("该后端不支持自动清理会话，历史可能仍显示在后端列表中");
          }
        };
        if (opts.cleanup && !resumed) await opts.cleanup.discard(sessionId, operation);
        else await operation();
      } catch (e) {
        emitSetup({ type: "status", text: `后端会话清理失败：${(e as Error).message.slice(0, 120)}` });
      } finally {
        clearTimeout(timer);
        close();
      }
    })();
    // Persist ownership before events or setup choices can fail or the host can exit.
    if (!opts.probe) emitSetup({ type: "session", sessionId, resumed: resumed || !!taken });
    // From here a restart leaves this turn to the next omem (hosted.ts).
    if (hosted && hostLaunch && !taken && child instanceof hosted.HostedChild) {
      await Promise.race([child.ready, failed]);
      hosted.recordHost(opts.app!, child, opts.host!, { profileId: profile.id, model: profile.model, effort: profile.effort, relayToken: relay?.token, cwd: opts.cwd, sessionId, agent: init.agentInfo?.name ?? profile.command, caps, system: "systemPrompt" in system, resumed, token: opts.mcp?.token, privateTmp: opts.workspace?.privateTmp ?? opts.ownSandbox?.plan.privateTmp ?? opts.ownSandbox?.plan.work.privateTmp });
    }
    touch();
    // Permission mode: prefer the role's choice when the agent offers it.
    let options = session.configOptions ?? [];
    const modeOption = options.find(o => o.category === "mode");
    const optionFull = opts.backendFull && !opts.probe && modeOption ? pickMode(["full-access"], optionValues(modeOption)) : undefined;
    const modes = (session.modes?.availableModes ?? []).map(m => m.id);
    const currentMode = optionFull ? modeOption?.currentValue : session.modes?.currentModeId;
    const full = optionFull ?? (opts.fullAccess && !opts.probe ? pickMode(["full-access"], modes) : undefined);
    if (opts.fullAccess && !opts.probe && !taken) emit({ type: "status", text: full ? `完全访问：${full}（后端自己的审批已关闭，omem 的权限和操作规则照常生效）` : "这个后端没有完全访问模式，仍按沙箱和审批运行" });
    // Claude Code's auto mode checks each action on Anthropic's servers: on a third party's key that check
    // is unreachable and every action needing it is refused ("Classifier unavailable"). Ask as default does.
    const picked = full ?? pickMode(opts.modes ?? [], modes);
    const noAuto = !!profile.keyModels && (picked ?? currentMode) === "auto";
    const wanted = noAuto ? pickMode(["default"], modes) ?? picked : picked;
    if (wanted && currentMode !== wanted) {
      if (optionFull && modeOption) {
        const reply = await Promise.race([connection.setSessionConfigOption({ sessionId, configId: modeOption.id, value: wanted }), failed]);
        options = reply.configOptions ?? options;
      } else await Promise.race([connection.setSessionMode({ sessionId, modeId: wanted }), failed]);
    }
    const agentName = init.agentInfo?.name ?? profile.command;
    // A model asked for by an ID the backend has since renamed (the last probe's display name for it, or a
    // rename a later probe saw) is the same model under its new ID: use that, and say so.
    const pickModel = (value: string, values: string[], names: Map<string, string>) => {
      const chosen = resolveModelChoice(value, values, names, opts.strictSelection?.excludedModels);
      const to = chosen.matched || !probes ? null : probes.renamedModel(opts.app!, known, value, values);
      if (!to) return { ...chosen, renamed: false };
      const again = resolveModelChoice(to, values, names, opts.strictSelection?.excludedModels);
      if (!again.matched) return { ...chosen, renamed: false };
      emitSetup({ type: "status", text: `${agentName} 现在把模型 ${value} 叫作 ${again.value}（同一个模型改了名），这次按 ${again.value} 用；设置 → AI 里可以换成新名字` });
      return { ...again, renamed: true };
    };
    if (opts.probe) {
      const effortsByModel = await probeEfforts(connection, sessionId, options, failed);
      const modelOption = options.find(isModelOption);
      const names = modelOption ? optionNames(modelOption) : new Map((session.models?.availableModels ?? []).flatMap(m => m.name ? [[m.name, m.modelId] as const] : []));
      const modelNames = Object.fromEntries([...names].map(([name, id]) => [id, name]));
      const probe = {
        agent: `${init.agentInfo?.name ?? profile.command} ${init.agentInfo?.version ?? ""}`.trim(),
        modes,
        options: [
          ...options.map((o) => ({ id: o.id, category: (o as { category?: string }).category ?? null, current: (o as { currentValue?: string }).currentValue ?? null, values: optionValues(o) })),
          ...(!options.some(isModelOption) && session.models?.availableModels?.length
            ? [{ id: "model", category: "model", current: session.models.currentModelId ?? null, values: session.models.availableModels.map((m) => m.modelId) }]
            : []),
        ],
        ...(effortsByModel ? { effortsByModel } : {}),
        ...(Object.keys(modelNames).length ? { modelNames } : {}),
        ...(() => {
          const notes = modelNotes(options.find(isModelOption), session.models?.availableModels);
          return Object.keys(notes).length ? { modelNotes: notes } : {};
        })(),
      };
      await discard();
      return { sessionId, agent: agentName, resumed, system: false, alive: () => false, prompt: async () => ({ text: "", stopReason: "probe", agent: agentName }), close, discard, steer: async () => "unsupported", probe };
    }
    // What this backend listed the last time it was probed (probe.ts). A session that lists less than that
    // got a cut-down catalog: not “this agent has no such model / level”, but “not right now” (see openAcp).
    // The model and level the session itself says it is on (“model[level]” or “model/level”), which is how one
    // started on a launch-time config shows them when its catalog lists neither.
    const currentId = session.models?.currentModelId ?? "";
    const modelOption = options.find(isModelOption);
    const offeredIds = modelOption ? optionValues(modelOption) : (session.models?.availableModels ?? []).map(m => m.modelId);
    const suffix = offeredIds.includes(currentId) ? null : /^(.*?)(?:\[([^\]]+)\]|\/([^/]+))$/.exec(currentId);
    const level = suffix?.[2] ?? suffix?.[3];
    const efforts = options.filter(o => o.category === "thought_level" || /effort|reasoning/.test(o.id)).flatMap(optionValues);
    const levelNow = level && (efforts.includes(level) || levelKnown && profile.effort === level || probes?.effortsFor(known, suffix![1]).includes(level)) ? level : null;
    const currentModel = levelNow ? suffix![1] : currentId;
    let selectedModel = (modelOption as { currentValue?: string } | undefined)?.currentValue || currentModel || undefined;
    const cutDown = (key: "model" | "effort", value: string, offered: string[]) => {
      if (opts.tolerateCatalog || !probes || !known || known.error) return;
      const usual = key === "model" ? known.models ?? [] : probes.effortsFor(known, profile.model);
      if (!(key === "model" ? resolveModelOption(value, usual).matched : usual.includes(value))) return;
      // A session being resumed is kept: the next try picks it up again.
      keepSession = resumed;
      const now = offered.length ? `这次只列出 ${offered.slice(0, 12).join("、")}` : key === "effort" ? "这次没有列出思考强度" : "这次没有列出模型";
      // Either it could not fetch its model catalog just now, or it no longer has this one and the probe is old: the same from here.
      throw Object.assign(agentRunError(`指定的${key === "model" ? "模型" : "思考强度"} ${value} 这次不可用：${agentName} 上次检测时有它，${now}（多半是它这会儿没取到模型目录；一直这样就在 设置 → AI 里重新检测）`, "catalog"), { missing: { key, value } });
    };
    for (const [key, value] of taken ? [] : [
      // A third party's key: the model went in at launch; the agent's own list has only its vendor's models.
      ["model", profile.keyModels ? undefined : profile.model],
      ["effort", profile.effort],
    ] as const) {
      if (!value) continue;
      const find = () => options.find((o) => (key === "model" ? isModelOption(o) : o.category === "thought_level" || /effort|reasoning/.test(o.id)));
      let option = find();
      if (!option && key === "effort" && levelNow !== value) {
        // An adapter may list the thinking levels only in its answer to a model choice, or some seconds after the
        // session opens: one has opened sessions before its model list was loaded, and a run that named a level
        // then failed within a second and passed when retried. So ask again by choosing the model it already has,
        // and when the level was asked for by name keep asking for a while before deciding there is no such setting.
        const started = Date.now();
        const until = started + (opts.strictSelection?.effort ? effortWaitMs : 0);
        for (let pause = 300; ; pause = Math.min(pause * 2, 2_500)) {
          if (announced) {
            options = announced;
            announced = null;
            option = find();
            if (option) break;
          }
          const model = options.find(isModelOption) as { id: string; currentValue?: string } | undefined;
          if (model?.currentValue) {
            const again = await Promise.race([connection.setSessionConfigOption({ sessionId, configId: model.id, value: model.currentValue }), failed]).catch(() => null);
            if (again?.configOptions) options = again.configOptions;
            option = find();
          }
          if (option || Date.now() >= until) break;
          if (pause === 300) emitSetup({ type: "status", text: "后端还没列出思考强度的选项，等它加载完再取" });
          await Promise.race([
            new Promise<void>((done) => {
              const timer = setTimeout(done, pause);
              onAnnounced = () => {
                clearTimeout(timer);
                done();
              };
            }),
            failed,
          ]);
          onAnnounced = null;
          touch();
        }
        if (option && Date.now() - started > 1_000) emitSetup({ type: "status", text: `思考强度的选项过了 ${Math.round((Date.now() - started) / 1000)} 秒才出现` });
      }
      if (!option && key === "model" && session.models?.availableModels?.length) {
        const ids = session.models.availableModels.map((m) => m.modelId);
        const chosen = pickModel(value, ids, new Map(session.models.availableModels.flatMap(m => m.name ? [[m.name, m.modelId] as const] : [])));
        if (!chosen.matched) {
          cutDown("model", value, ids);
          if (opts.strictSelection?.model) throw new Error(`指定模型 ${value} 不可用，可选：${ids.join(", ")}`);
          emitSetup({ type: "status", text: `该 Agent 没有 ${value}，可选：${ids.join(", ")}；用它的默认模型` });
          continue;
        }
        if (session.models.currentModelId !== chosen.value) await Promise.race([connection.extMethod("session/set_model", { sessionId, modelId: chosen.value }), failed]);
        selectedModel = chosen.value;
        if (chosen.value !== value && !chosen.renamed) emitSetup({ type: "status", text: `模型名按 ${value} 匹配为 ${chosen.value}` });
        continue;
      }
      if (!option && key === "effort" && levelNow === value && (!profile.model || currentModel === ((options.find(isModelOption) as { currentValue?: string } | undefined)?.currentValue ?? currentModel))) {
        // Started on this level (the launch-time config): nothing to choose, though the agent lists no levels now.
        emitSetup({ type: "status", text: `思考强度 ${value} 已在启动时指定（后端这次没有列出思考强度）` });
        continue;
      }
      if (!option) {
        cutDown(key, value, []);
        if (opts.strictSelection?.[key]) throw new Error(`该 Agent 不支持设置 ${key}，无法使用指定值 ${value}`);
        emitSetup({ type: "status", text: `该 Agent 不支持设置 ${key}，使用其默认值` });
        continue;
      }
      const values = optionValues(option);
      const chosen = key === "model" ? pickModel(value, values, optionNames(option)) : { value, matched: values.includes(value) };
      if (!chosen.matched) {
        cutDown(key, value, values);
        if (opts.strictSelection?.[key]) throw new Error(`指定 ${key}=${value} 不可用，可选：${values.join(", ")}`);
        // Never kill the conversation over a model name: fall back to the agent default.
        emitSetup({ type: "status", text: `该 Agent 没有 ${value}，可选：${values.join(", ")}；用它的默认${key === "model" ? "模型" : "思考强度"}` });
        continue;
      }
      if (key === "model") selectedModel = chosen.value;
      if ((option as { currentValue?: string }).currentValue === chosen.value) continue;
      const reply = await Promise.race([connection.setSessionConfigOption({ sessionId, configId: option.id, value: chosen.value }), failed]);
      options = reply.configOptions ?? options;
    }
    selectedModel = (options.find(isModelOption) as { currentValue?: string } | undefined)?.currentValue || selectedModel;
    profile = { ...profile, model: profile.keyModels ? profile.model : selectedModel ?? profile.model };
    if (probes && selectedModel && !profile.keyModels) probes.recordModelId(opts.app!, profile, selectedModel);
    emitSetup({ type: "status", text: taken ? `接回重启前仍在运行的 ${agentName}：这一轮没有中断，等它做完${taken.hello.turn?.done ? "（omem 不在时已经做完）" : ""}` : `${resumed ? "已恢复" : "已连接"} ${agentName}${profile.model ? ` · ${modelDisplayName(profile.model)}` : ""}` });
    setupWatch.close();
    // Updates between setup and the first prompt (a command list, a config change) are no turn's activity.
    touch = () => {};
    opts.signal?.removeEventListener("abort", onSetupAbort);
    let busy = false;
    /** Whether the agent takes words mid-turn (`_session/steering`); null until tried. */
    let steerable: boolean | null = null;
    return {
      sessionId,
      agent: agentName,
      resumed,
      system: "systemPrompt" in system,
      alive: () => !dead,
      runningCommand: () => busy && [...tools.values()].some((t) => t.kind === "execute" && (t.startedAt ?? 0) >= turnStartedAt && t.status !== "completed" && t.status !== "failed"),
      retargetHost: (runId, slot) => {
        if (hosted && child instanceof hosted.HostedChild) hosted.retargetHost(opts.app!, child, { runId, slot });
      },
      close,
      stopped,
      discard: discard!,
      async steer(steerText) {
        if (dead || !busy) return "idle";
        if (steerable === false) return "unsupported";
        try {
          const r = await connection.extMethod("_session/steering", { sessionId, prompt: [{ type: "text", text: steerText }], _meta: { steering: { idleBehavior: "promptRequired" } } }) as { outcome?: string };
          steerable = true;
          return r?.outcome === "injected" ? "injected" : r?.outcome === "promptRequired" ? "idle" : "failed";
        } catch (e) {
          // Agents without it answer "Method not found": stop asking for this session.
          if (/method not found|-32601/i.test(`${(e as { message?: string }).message ?? ""} ${(e as { code?: number }).code ?? ""}`)) steerable = false;
          return steerable === false ? "unsupported" : "failed";
        }
      },
      async prompt(promptText, turnEmit, signal) {
        if (signal?.aborted) { if (signal.reason instanceof NetworkUnavailableError) close(); throw new Error("CANCELLED"); }
        if (dead) throw new Error("Agent 进程已结束");
        if (busy) throw new Error("这个 Agent 会话正在处理上一条消息");
        const unavailable = !heldTurn && opts.app && queueUnavailableReason(opts.app, profile);
        if (unavailable) throw agentRunError(unavailable, "unavailable", false, profile.model);
        busy = true;
        opts.cleanup?.active?.(sessionId, true);
        emit = turnEmit;
        text = "";
        contextUsage = undefined;
        segments = [""];
        gotOutput = false;
        inTool = null;
        turnStartedAt = Date.now();
        // A fresh failure channel for this turn: an earlier exit error has already been consumed.
        failed = new Promise<never>((_, reject) => (fail = reject));
        failed.catch(() => {});
        // Silence before the model's first token is the provider not starting the request
        // (queue/capacity); silence after real output is a stalled turn. Only the former is
        // worth retrying on a fallback backend/model.
        // A command the agent runs (a build, a test suite, a toolchain download) can print nothing for a
        // long time. Once the idle budget is used up inside one, omem looks at the processes the command
        // started (command-activity.ts): while they work it keeps waiting, up to `commandIdleTimeoutMs`
        // (default 2 h); when they do nothing for a look (or there are none: the agent waits for its own
        // approval) the turn stops as before. Where processes cannot be read it waits a fixed while.
        const commandCapMs = Math.max(profile.commandIdleTimeoutMs ?? COMMAND_IDLE_MS, profile.idleTimeoutMs);
        const unmeasuredMs = Math.max(Math.min(COMMAND_IDLE_UNMEASURED_MS, commandCapMs), profile.idleTimeoutMs);
        let commandGrace = false;
        let graceAt = 0;
        let measured: CommandActivity | null = null;
        let commandStop: "idle" | "cap" | "fixed" = "fixed";
        const minutes = (ms: number) => ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1000)} 秒`;
        const stuckText = (tool: string) => {
          const name = `Agent 卡在工具调用「${tool.replace(/\s+/g, " ").slice(0, 80)}」上`;
          if (!commandGrace) return `${name}，超过 ${Math.round(profile.idleTimeoutMs / 1000)} 秒没有任何活动（命令没有结束，或在等 Agent 自己的审批），已停止`;
          if (commandStop === "idle") return `${name}，${minutes(profile.idleTimeoutMs + Date.now() - graceAt)}没有输出，它起的进程也没有在干活（命令卡住，或在等 Agent 自己的审批），已停止`;
          if (commandStop === "cap") return `${name}，命令一直在跑但超过 ${minutes(commandCapMs)}没有输出，已停止`;
          return `${name}，超过 ${Math.round(unmeasuredMs / 1000)} 秒没有任何活动（命令没有结束，或在等 Agent 自己的审批），已停止`;
        };
        const idleError = () =>
          gotOutput && inTool
            ? Object.assign(agentRunError(stuckText(inTool), "idle"), { inTool })
          : gotOutput
            ? agentRunError(`Agent 超过 ${Math.round(profile.idleTimeoutMs / 1000)} 秒没有任何活动，已停止`, "idle")
            : agentRunError(`模型 ${Math.round(profile.idleTimeoutMs / 1000)} 秒内没有开始回答（可能在服务端排队），已停止`, "queue", true, profile.model);
        // Two budgets: ordinary idle (any update resets it) and a separate, usually longer
        // cap for time spent in the provider queue. Queue events pause the idle watchdog.
        const onIdle = () => {
          if (inTool && inToolKind === "execute") {
            const shown = `命令「${inTool.replace(/\s+/g, " ").slice(0, 60)}」`;
            if (!commandGrace) {
              commandGrace = true;
              graceAt = Date.now();
              measured = probeCommand(child.pid, inToolSince);
              if (measured) {
                emit({ type: "status", text: `${shown}${minutes(profile.idleTimeoutMs)}没有输出，看它起的进程还在不在干活` });
                idleW = idleWatchdog(Math.min(commandLookMs, commandCapMs - profile.idleTimeoutMs), onIdle);
                return;
              }
              if (unmeasuredMs > profile.idleTimeoutMs) {
                emit({ type: "status", text: `${shown}${minutes(profile.idleTimeoutMs)}没有输出，还在等它（最多 ${minutes(unmeasuredMs)}）` });
                idleW = idleWatchdog(unmeasuredMs - profile.idleTimeoutMs, onIdle);
                return;
              }
            } else if (measured) {
              const now = probeCommand(child.pid, inToolSince);
              const silent = profile.idleTimeoutMs + Date.now() - graceAt;
              const working = !!now && commandProgressed(measured, now);
              if (working && silent < commandCapMs) {
                measured = now;
                idleW = idleWatchdog(Math.min(commandLookMs, commandCapMs - silent), onIdle);
                return;
              }
              commandStop = working ? "cap" : "idle";
            }
          }
          fail(idleError());
          close();
        };
        let idleW = idleWatchdog(profile.idleTimeoutMs, onIdle);
        let queueW: ReturnType<typeof idleWatchdog> | null = null;
        const startIdle = () => {
          idleW.close();
          commandGrace = false;
          measured = null;
          commandStop = "fixed";
          idleW = idleWatchdog(profile.idleTimeoutMs, onIdle);
        };
        let entered = false;
        let queuedAt = 0;
        let lastPosition: number | undefined;
        const queuePolicy: QueuePolicy = opts.app ? queuePolicyOf(opts.app, profile) : {};
        const queueBudget = queuePolicy.maxWaitSeconds === undefined ? opts.queueTimeoutMs : queuePolicy.maxWaitSeconds * 1000;
        const abandonQueue = () => {
          queueW?.close();
          promptQueue = null;
          const text = `${profile.name ?? profile.id} · ${modelDisplayName(profile.model) || "默认模型"} 排队${lastPosition === undefined ? "" : `第 ${lastPosition} 位 / `}已等 ${Math.round((Date.now() - queuedAt) / 1000)} 秒，换备选`;
          if (opts.app) noteQueueAbandoned(opts.app, profile);
          emit({ type: "status", text });
          fail(agentRunError(text, "queue", true, profile.model));
          close();
        };
        promptQueue = {
          enter(position) {
            // Time in the provider queue is not idleness: only the queue budget (if any) applies.
            idleW.close();
            if (entered && position === lastPosition) return;
            const first = !entered;
            entered = true;
            lastPosition = position;
            if (first) {
              queuedAt = Date.now();
              if (!queueW && queueBudget && queueBudget > 0) {
                queueW = idleWatchdog(queueBudget, abandonQueue);
              }
            }
            if (position !== undefined && queuePolicy.maxPosition !== undefined && position > queuePolicy.maxPosition) {
              abandonQueue();
              return;
            }
            emit({ type: "status", text: `模型排队中${position ? `，前方约 ${position} 位` : ""}…` });
          },
          exit() {
            if (entered) emit({ type: "status", text: `排队结束（约 ${Math.max(1, Math.round((Date.now() - queuedAt) / 1000))} 秒），开始处理` });
            entered = false;
            lastPosition = undefined;
            queueW?.close();
            queueW = null;
            startIdle();
            idleW.touch();
          },
        };
        // While queued, updates (traex sends the queue status as a standard session_info_update the
        // SDK also delivers) must not re-arm the idle timer: only the queue budget applies.
        touch = () => {
          if (entered) return;
          // Activity after a long silent command: back to the ordinary budget.
          if (commandGrace) startIdle();
          else idleW.touch();
        };
        const onAbort = () => {
          void connection.cancel({ sessionId }).catch(() => {});
          fail(new Error("CANCELLED"));
          if (signal?.reason instanceof NetworkUnavailableError) close();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        const endCommandTurn = guardedToken ? (await import("./tools.ts")).beginCommandTurn(guardedToken) : undefined;
        try {
          // The first turn after taking one back from a host is that turn itself: what it said so far is
          // replayed and its own result awaited, no new prompt is sent (promptText is the re-run's, unused).
          const held = heldTurn;
          heldTurn = null;
          if (held) replayHeld(held);
          const asked = held ? connection.extMethod("_omem/await_turn", {}) as Promise<{ stopReason: string }> : connection.prompt({ sessionId, prompt: [{ type: "text", text: promptText }] });
          refused = null;
          // The stream can close a moment before the process reports its exit, and the exit says more:
          // no exit code means it was killed, possibly by a restart of omem (runs.ts graceForInterrupt).
          const whyClosed = async (e: unknown) => e instanceof Error && e.message === "ACP connection closed" && !signal?.aborted
            ? await Promise.race([failed.catch((x: unknown) => x), new Promise<unknown>((ok) => setTimeout(() => ok(e), 500).unref())]) : e;
          let result = await Promise.race([asked, failed]).catch(async (e) => { throw promptError(await whyClosed(e)); });
          // Some agents (codex and its kin) end the whole turn when one operation is refused. A refusal
          // answers that one step, it does not stop the work: say why in the same session and let it go on.
          // Only an end that follows the refusal closely is its doing; a later one is something else (a stop signal).
          // (Set from the permission callback, which the compiler does not follow: read it through a function.)
          const lastRefused = (): { message: string; files: boolean; at: number } | null => refused;
          for (let again = 0; result.stopReason === "cancelled" && !signal?.aborted && again < REFUSED_RETRIES; again++) {
            const last = lastRefused();
            if (!last || Date.now() - last.at >= REFUSED_END_MS) break;
            const { message, files } = last;
            refused = null;
            emit({ type: "status", text: "一步操作被拒绝后 Agent 结束了这一轮：告诉它原因，让它换个办法接着做" });
            const note = `[omem] 刚才的一步操作没有放行（${message}），这一轮因此被中断。这不是让你停下：${files ? scratch.length ? "改文件的工具这一轮只能动 /tmp（本轮临时目录）里的文件，别处的改不了；要留下跟进记录就用 omem 的 write_file；" : "这一轮不能用改文件的工具，要落临时文件就用命令写到 /tmp；" : "这个操作在这一轮里做不了；"}换个办法把刚才的事接着做完，确实绕不开就在回答里说明卡在哪一步。`;
            result = await Promise.race([connection.prompt({ sessionId, prompt: [{ type: "text", text: note }] }), failed]).catch((e) => { throw promptError(e); });
          }
          if (signal?.aborted) throw new Error("CANCELLED");
          // The agent ended the turn as cancelled without omem asking (it got a stop signal: a restart of omem
          // stops its children too): no answer. Failing keeps the run for the next omem while it stops (runs.ts).
          if (result.stopReason === "cancelled") throw Object.assign(new Error("Agent 没做完就结束了这一轮（cancelled）"), { interrupted: true });
          const last = segments.at(-1)!.trim();
          if (STREAM_QUOTA_NOTICE.test(last)) throw agentRunError(last, "quota");
          const refusal = safeguardRefusal(profile.name ?? profile.id, result.stopReason, last);
          if (refusal) throw refusal;
          const codexError = codexErrorReply(last);
          if (codexError) throw codexError;
          return { text, reply: replyFromSegments(segments), stopReason: result.stopReason, sessionId, agent: agentName, contextUsage, model: profile.keyModels ? profile.model : selectedModel };
        } finally {
          endCommandTurn?.();
          idleW.close();
          (queueW as ReturnType<typeof idleWatchdog> | null)?.close();
          promptQueue = null;
          signal?.removeEventListener("abort", onAbort);
          touch = () => {};
          emit = () => {};
          try { if (!(signal?.reason instanceof NetworkUnavailableError)) await opts.cleanup?.children?.(sessionId); }
          catch (e) { emitSetup({ type: "status", text: `后端子会话清理失败，稍后重试：${(e as Error).message.slice(0, 160)}` }); }
          finally { opts.cleanup?.active?.(sessionId, false); busy = false; }
        }
      },
    };
  } catch (error) {
    opts.signal?.removeEventListener("abort", onSetupAbort);
    setupWatch.close();
    if (!(opts.signal?.reason instanceof NetworkUnavailableError) && !keepSession) await discard?.();
    close();
    await stopped;
    // The agent quit while starting: what it printed says why better than the closed connection.
    const why = dead && error instanceof Error && /connection closed/i.test(error.message) && stderr.trim() ? exitError(child.exitCode) : error;
    throw sandboxStartError(accountOf(profile), stderr) ?? explain(why, profile);
  }
}

/**
 * A failed turn: JSON-RPC errors say why in `data` (Codex answers "Internal error" with
 * codexErrorInfo "usageLimitExceeded" and "try again at …" when the plan's quota is spent).
 */
function promptError(error: unknown) {
  if (!(error instanceof Error) || !("code" in error)) return error;
  const data = (error as Error & { data?: unknown }).data;
  const detail = data === undefined || data === null ? "" : typeof data === "string" ? data : JSON.stringify(data).slice(0, 600);
  const text = detail ? `${error.message}：${detail}` : error.message;
  return isQuotaMessage(text) ? agentRunError(text, "quota") : detail ? new Error(text) : error;
}

/** JSON-RPC errors carry the useful part ("GOOSE_PROVIDER not set", "please log in") in `data`. */
function explain(error: unknown, profile: AgentProfile) {
  if (!(error instanceof Error) || !("code" in error)) return error;
  const e = error as Error & { data?: unknown };
  const detail = e.data === undefined || e.data === null ? "" : typeof e.data === "string" ? e.data : JSON.stringify(e.data).slice(0, 400);
  const text = `${e.message}${detail ? "：" + detail : ""}`;
  const cli = profile.command === "npx" || profile.command === "uvx" ? `${profile.command} ${profile.args.filter((a) => !a.startsWith("-") || a === "-y").slice(0, 2).join(" ")}` : profile.command;
  const needsLogin = /auth|login|log in|api.?key|credential|provider|configur/i.test(text);
  const hint = !needsLogin ? "" : accountOf(profile) ? "（这次用的是你自己的账号：在 omem 网页左下角的人员图标（账号页）里的「我的 AI 账号」重新登录后再试）" : `（先在终端直接运行 ${cli} 完成登录或配置，再回来使用）`;
  return new Error(text + hint);
}

/** A short connection of its own: start the agent, initialize, run `work`, stop it. */
async function withAcpConnection<T>(profile: AgentProfile, cwd: string, env: Record<string, string> | undefined, signal: AbortSignal | undefined, work: (connection: ClientSideConnection, caps: { sessionCapabilities?: { delete?: unknown; list?: unknown } } | undefined) => Promise<T>, timeoutMs = 30_000): Promise<T> {
  if (signal?.aborted) throw new Error("CANCELLED");
  requirePluginBackend(profile);
  const memoryOff = launchSwitches(profile);
  const child = launch(profile.command, [...profile.args, ...memoryOff.args], { cwd, env: codexAcpEnv(profile, { ...memoryOff.env, ...profile.env, ...keyEnv(profile), ...env }), sandbox: accountOf(profile) });
  const onAbort = () => stop(child);
  signal?.addEventListener("abort", onAbort, { once: true });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => { stderr = (stderr + d.toString()).slice(-2000); });
  const output = new WritableStream<Uint8Array>({ write: (chunk) => new Promise((resolve, reject) => child.stdin.write(chunk, (e) => (e ? reject(e) : resolve()))) });
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const connection = new ClientSideConnection(
    () => ({
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      sessionUpdate: async () => {},
    }),
    ndJsonStream(output, input),
  );
  let timer: NodeJS.Timeout | undefined;
  const exited = new Promise<never>((_, reject) => child.once("exit", (code) => reject(new Error(`Agent 进程退出（${code}）${stderr.trim() ? `：${stderr.trim().slice(-300)}` : ""}`))));
  exited.catch(() => {});
  try {
    return await Promise.race([
      (async () => {
        const init = await connection.initialize({ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "omem", version: packageVersion() } });
        return work(connection, init.agentCapabilities as { sessionCapabilities?: { delete?: unknown; list?: unknown } } | undefined);
      })(),
      exited,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("会话清理超时")), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    stop(child);
  }
}

/** Delete a session through a connection of its own: start the agent, `session/delete`, stop it. */
export async function deleteAcpSession(profile: AgentProfile, sessionId: string, cwd: string, env?: Record<string, string>, signal?: AbortSignal) {
  await withAcpConnection(profile, cwd, env, signal, async (connection, caps) => {
    if (!caps?.sessionCapabilities?.delete) throw Object.assign(new Error("该后端不支持自动清理会话：未声明 session/delete"), { unsupportedCleanup: true });
    await connection.deleteSession({ sessionId }).catch(e => { throw promptError(e); });
  });
}

/**
 * Look one session up in the agent's `session/list` (in `cwd`, then anywhere); null when it is not listed.
 * `timeoutMs` covers starting the agent too: a slow starter (the Doubao CLI takes about half a minute) needs more.
 */
export async function findAcpSession(profile: AgentProfile, sessionId: string, cwd: string, signal?: AbortSignal, timeoutMs?: number): Promise<{ sessionId: string; cwd?: string | null; title?: string | null; updatedAt?: string | null } | null> {
  return withAcpConnection(profile, cwd, undefined, signal, async (connection, caps) => {
    if (!caps?.sessionCapabilities?.list) throw new Error("该后端没有 session/list");
    for (const scope of [{ cwd }, {}]) {
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const r = await connection.listSessions({ ...scope, ...(cursor ? { cursor } : {}) });
        const hit = r.sessions.find(s => s.sessionId === sessionId);
        if (hit) return hit;
        cursor = r.nextCursor ?? undefined;
        if (!cursor) break;
      }
    }
    return null;
  }, timeoutMs);
}

/** Negotiate protocol deletion first; an archive command is only a fallback for unsupported agents. */
export async function cleanupAcpSession(profile: AgentProfile, sessionId: string, cwd: string, signal?: AbortSignal) {
  try { await deleteAcpSession(profile, sessionId, cwd, undefined, signal); }
  catch (e) {
    if (!(e as { unsupportedCleanup?: boolean }).unsupportedCleanup || !profile.archiveArgs?.length) throw e;
    if (signal?.aborted) throw new Error("CANCELLED");
    await archiveSession(profile, sessionId, cwd, undefined, signal);
  }
}

/** One prompt turn against an ACP agent (Codex/TraeX/Claude Code adapters…). */
export async function runAcp(profile: AgentProfile, req: AgentRequest & { app?: App }, emit: (e: AgentEvent) => void): Promise<AgentResult> {
  const host = req.hostSlot && req.runId && !req.probe ? { runId: req.runId, slot: req.hostSlot } : undefined;
  const handle = await openAcp(profile, { app: req.app, runId: req.runId, signal: req.signal, cwd: req.cwd, workspace: req.workspace, ownSandbox: req.ownSandbox, cleanup: req.cleanup, mcp: req.mcp, extraMcp: req.extraMcp, allowWrites: req.allowWrites, modes: req.modes, fullAccess: req.fullAccess, backendFull: req.backendFull, acpWritable: req.acpWritable, env: req.env, resumeSessionId: req.resumeSessionId, system: req.system, probe: req.probe, strictSelection: req.strictSelection, queueTimeoutMs: req.queueTimeoutMs, relay: req.relay, host }, emit);
  try {
    if (req.probe) return { text: "", stopReason: "probe", agent: handle.agent, probe: handle.probe };
    if (req.signal?.aborted) throw new Error("CANCELLED");
    const prompt = handle.resumed ? req.prompt : req.freshPrompt ?? req.prompt;
    return await handle.prompt(sessionPrompt(handle, req, prompt, emit), emit, req.signal);
  } finally {
    if (req.signal?.reason instanceof NetworkUnavailableError) { handle.close(); await handle.stopped; }
    else if (!req.persistSession && !handle.resumed) await handle.discard();
    else handle.close();
  }
}

function isModelOption(o: SessionConfigOption) {
  return (o as { category?: string }).category === "model" || o.id === "model";
}

/** Agents name permission modes differently; map omem's role modes onto what the agent offers. */
const MODE_ALIASES: Record<string, string[]> = {
  "read-only": ["read-only", "readonly", "read_only", "ask"],
  plan: ["plan", "architect"],
  default: ["default", "normal", "code"],
  acceptEdits: ["acceptEdits", "accept-edits", "auto_edit", "autoEdit", "auto-edit"],
  auto: ["auto", "agent", "act"],
  // The backend's full-access mode, selected by the host for this run.
  "full-access": ["agent-full-access", "full-access", "bypassPermissions", "bypass_permissions", "danger-full-access", "yolo"],
};
export function pickMode(wanted: string[], available: string[]) {
  for (const w of wanted) for (const alias of MODE_ALIASES[w] ?? [w]) if (available.includes(alias)) return alias;
  return undefined;
}

/**
 * Queue state from a session/update, when the agent reports it: traex sends
 * `session_info_update._meta.trae.queueStatus` ({ state: queued|waiting|ready, position, message })
 * with its headless_queue_status feature on; older builds used ad-hoc queue_* update kinds.
 */
export function queueStatusOf(u: Record<string, unknown>): { queued: boolean; position?: number; message?: string } | null {
  const kind = String(u.sessionUpdate ?? "");
  const meta = (u._meta as { trae?: { queueStatus?: Record<string, unknown> } } | undefined)?.trae?.queueStatus;
  let src: Record<string, unknown> | undefined;
  let state = "";
  if (meta && typeof meta === "object") {
    src = meta;
    state = String(meta.state ?? meta.status ?? "");
  } else if (/queue/i.test(kind) || /queue/i.test(String(u.state ?? ""))) {
    if (/^(agent_message_chunk|agent_thought_chunk|tool_call|tool_call_update|plan)$/.test(kind)) return null;
    src = u;
    state = String(u.state ?? kind);
  }
  if (!src) return null;
  const pos = src.position ?? src.queue_position ?? src.queuePosition;
  const position = typeof pos === "number" && Number.isFinite(pos) ? pos : undefined;
  const message = typeof src.message === "string" && src.message.trim() ? src.message.trim() : undefined;
  const queued = /queued|waiting|wait|pending|begin|position/i.test(state) && !/end|ready|done|finish|start(ed)?$|running|dequeued/i.test(state);
  return { queued, position, message };
}

/**
 * Some agents (traex) offer a reasoning-effort option only after a model that has one is selected,
 * so the default model's session says nothing about effort. Switch through the offered models in
 * the probe session and record each one's levels. Returns undefined when there is no model option.
 */
async function probeEfforts(connection: ClientSideConnection, sessionId: string, options: SessionConfigOption[], failed: Promise<never>): Promise<Record<string, string[]> | undefined> {
  const modelOpt = options.find(isModelOption);
  if (!modelOpt) return undefined;
  const isEffort = (o: SessionConfigOption) => !isModelOption(o) && ((o as { category?: string }).category === "thought_level" || /effort|reasoning/i.test(o.id));
  const out: Record<string, string[]> = {};
  const current = (modelOpt as { currentValue?: string }).currentValue;
  const initialEffort = options.find(isEffort);
  if (current) out[current] = initialEffort ? optionValues(initialEffort) : [];
  for (const model of optionValues(modelOpt).slice(0, 60)) {
    if (model in out) continue;
    try {
      const reply = await Promise.race([connection.setSessionConfigOption({ sessionId, configId: modelOpt.id, value: model }), failed, new Promise<never>((_, r) => setTimeout(() => r(new Error("timeout")), 10_000))]);
      const effort = (reply.configOptions ?? []).find(isEffort);
      out[model] = effort ? optionValues(effort) : [];
    } catch {
      // A model that cannot be selected just has no recorded levels.
    }
  }
  return out;
}

/** The end of what a finished tool call printed (its text content, else its raw output), at most OUTPUT_KEEP characters. */
const OUTPUT_KEEP = 3000;
const INPUT_STRING_KEEP = 2000;
/** A tool call's arguments as kept in the run log: long strings cut (any depth), an empty object dropped. */
export function keptInput(input: unknown): unknown {
  const cut = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return v.length > INPUT_STRING_KEEP ? `${v.slice(0, INPUT_STRING_KEEP)}…（共 ${v.length} 字）` : v;
    if (depth > 6 || v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.slice(0, 200).map((x) => cut(x, depth + 1));
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x, depth + 1)]));
  };
  if (input === undefined || input === null) return undefined;
  if (typeof input === "object" && !Array.isArray(input) && Object.keys(input).length === 0) return undefined;
  return cut(input, 0);
}
export function toolOutput(content: unknown, raw: unknown): string {
  const parts: string[] = [];
  for (const c of Array.isArray(content) ? content : []) {
    const inner = (c as { content?: { type?: string; text?: string } })?.content;
    if (inner?.type === "text" && inner.text) parts.push(inner.text);
  }
  let text = parts.join("\n");
  if (!text && raw != null) {
    const r = raw as { stdout?: unknown; output?: unknown; formatted_output?: unknown };
    text = typeof raw === "string" ? raw : String(r.formatted_output ?? r.output ?? r.stdout ?? "") || JSON.stringify(raw);
  }
  text = text.trim();
  return text.length > OUTPUT_KEEP ? `…${text.slice(-OUTPUT_KEEP)}` : text;
}
