import { seqEach } from "../../../core/seq.ts";
import { dbTurn, dbLater } from "../../../core/db.ts";
import { modelLaunchInfo,materializeModelLaunch } from "../credentials/member-model-launch.ts";
import { rolloutReader } from "./rollout-usage.ts";
import { pluginBackendStatus } from "../backends/catalog.ts";
import { isTraeModelRestriction, modelRestriction, noteModelRestriction, sourceOf } from "../backends/model-restriction.ts";
import { modelDisplayName } from "../ai/ai-keys.ts";
import { keyedModelEnv, keyedModelInfo } from "../../../core/config.ts";
import { packageVersion } from "../../../core/version.ts";
import { ClientSideConnection, ndJsonStream, type RequestPermissionRequest, type SessionConfigOption } from "@agentclientprotocol/sdk";
import { Readable } from "node:stream";
import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import type { ProbeInfo } from "../../../loops/improve/probe.ts";
import { archiveSession } from "../session/session-archive.ts";
import { resolveModelChoice, resolveModelOption, sameModel, similarModels } from "../backends/models.ts";
import { entryForProfile, extraWritableArgs, launchConfigEnv, launchSwitches, promptUsageOf, requirePluginBackend } from "../backends/catalog.ts";
import { codexAcpEnv } from "../backends/codex-launch.ts";
import { layeredCaches } from "../sandbox/sandbox-home.ts";
import { sandboxStartError, idleTimeoutFor, idleWatchdog, launch, stop } from "../host/spawn.ts";
import { accountOf, privateTmpAlias } from "../sandbox/sandbox.ts";
import { queueUnavailableReason } from "../backends/capacity.ts";
import { claudeRateLimitEvent } from "../accounts/quota.ts";
import { agentRunError, cutSegment, replyFromSegments, sessionPrompt, unfinishedReply, type AgentEvent, type AgentRequest, type AgentResult } from "../types.ts";
import { keyEnv } from "../ai/ai-keys.ts";
import { registerRelayClient, relayUsage, type RelayActivity } from "../ai/ai-relay-addr.ts";
import { keyBudget } from "../ai/key-budget.ts";
import { compactionWatch, handoverNote, handoverPrompt, SessionHandover, wrapUpPrompt } from "./compaction.ts";
import { NetworkUnavailableError } from "../egress/network-policy.ts";
import { QUEUE_TEXT, QUEUE_END_TEXT, promptUsageReader, splitNotices, codexErrorReply, safeguardRefusal, STREAM_QUOTA_NOTICE, keptInput, toolOutput, watchQueueLines, rememberCallShape } from "./updates.ts";
import { type PromptQueue, watchPrompt } from "./watch.ts";
import { optionValues, optionNames, catalogRetryMs, effortWaitMs, isModelOption, probeEfforts, sessionMcp, type SessionInfo, sessionMode, sessionProbe } from "./options.ts";
import type { AcpOpenOptions, AcpHandle } from "./types.ts";
import { promptError, explain, deleteAcpSession } from "./sessions.ts";

export { splitNotices, codexErrorReply, safeguardRefusal, queueStatusOf, keptInput, toolOutput } from "./updates.ts";
export { COMMAND_IDLE_MS, COMMAND_IDLE_UNMEASURED_MS, setCommandLookForTests } from "./watch.ts";
export { modelNotes, setCatalogRetryForTests, setEffortWaitForTests, pickMode } from "./options.ts";
export type { AcpOpenOptions, AcpHandle } from "./types.ts";
export { deleteAcpSession, findAcpSession, cleanupAcpSession } from "./sessions.ts";

/** How many times one turn is sent on after the agent ended it over a refused operation. */
const REFUSED_RETRIES = 2;
/** An agent that ends its turn over a refusal does so within seconds of it. */
const REFUSED_END_MS = 30_000;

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
  entry.done = dbTurn(async (): Promise<ProbeInfo | null> => {
    const { hostAccount } = await import("../../identity/space-jobs.ts");
    const { probeProfile, saveProbe, cachedProbe } = await import("../../../loops/improve/probe.ts");
    const before = await cachedProbe(app, profile.id, userId);
    const probe = await probeProfile({ ...profile, model: undefined, effort: undefined }, app, userId ?? (await hostAccount(app)).userId);
    if (probe.error || !probe.models.length) return null;
    if (before && !before.error && probe.models.length < Math.ceil(distinctModels(before) * 0.8)) return null;
    await saveProbe(app, profile.id, probe, userId);
    return cachedProbe(app, profile.id, userId);
  }).catch(() => null).then((p) => { entry.found = !!p; return p; });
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
 * Network or login failures can leave only a built-in catalog without thinking levels. Such sessions
 * may hang. Reopen until the requested model and level appear or report a retryable error. When
 * neither was specified, accept the defaults after two retries.
 */
export async function openAcp(profile: AgentProfile, opts: AcpOpenOptions, emitSetup: (e: AgentEvent) => void = () => {}): Promise<AcpHandle> {
  profile = { ...profile, idleTimeoutMs: idleTimeoutFor(profile) };
  if (pluginBackendStatus(profile)?.memberModelSource) {
    if (!opts.app || !modelLaunchInfo(profile) || opts.probe || opts.attached) throw new Error("成员模型需从本人选定模型的会话启动");
    return openAcpOnce(profile,{...opts,host:undefined,strictSelection:{...opts.strictSelection,model:true}},emitSetup);
  }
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
          const { renamedModel } = await import("../../../loops/improve/probe.ts");
          if (fresh.models.some((m) => sameModel(m, missing.value)) || await renamedModel(opts.app, fresh, missing.value, fresh.models)) continue;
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
  const probes = !modelLaunchInfo(profile) && opts.app && !opts.probe ? await import("../../../loops/improve/probe.ts") : null;
  const known = probes ? await probes.cachedProbe(opts.app!, profile.id, accountOf(profile)?.userId) : null;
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
    emitSetup({ type: "status", text: `${await modelDisplayName(profile.model) || "这个模型"} 没有思考强度设置，不用 ${profile.effort}，按它的默认` });
    profile = { ...profile, effort: undefined };
  }
  const fitted = listed && opts.strictSelection?.effort !== true ? probes!.fitEffort(profile.effort, listed) : profile.effort;
  if (fitted !== profile.effort) {
    emitSetup({ type: "status", text: `${await modelDisplayName(profile.model) || "这个模型"} 没有思考强度 ${profile.effort}，改用 ${fitted}` });
    profile = { ...profile, effort: fitted };
  }
  const levelKnown = !profile.effort || !listed || listed.includes(profile.effort) || (!listed.length && !!entryForProfile(profile)?.launchConfig?.effort);
  // A key's model settings (Codex's context window in its CODEX_CONFIG) are the base the launch config adds to.
  const atLaunch = opts.probe ? {} : launchConfigEnv({ ...profile, env: { ...profile.env, ...keyedModelEnv(profile) } }, { model: profile.model, effort: levelKnown ? profile.effort : null });
  let emit = emitSetup;
  let touch = () => {};
  // A run's turn may be held by an agent host through a restart of omem (hosted.ts): take it back when one
  // holds this one; otherwise start the agent under a new host when this turn may live on, as before when not.
  const hosted = opts.host && opts.app && !opts.probe ? await import("../host/hosted.ts") : null;
  const hostLaunch = hosted ? hosted.hostPlan(opts.app!, profile, opts) : null;
  const taken = opts.attached ?? (hosted && opts.host ? await hosted.claimHost(opts.app!, opts.host, profile.id, opts.cwd, opts.mcp?.token) : null);
  const usage = relayUsage();
  const relayOptions = { ...opts.relay, usage };
  const relaySays: RelayActivity = (text, keyWait) => { touch(); emit({ type: "status", text, ...(keyWait ? { keyWait } : {}) }); };
  const relay = !taken && profile.keyRelay && !opts.probe ? registerRelayClient(profile.id, relaySays, relayOptions) : undefined;
  if (hostLaunch && relay) hostLaunch.relayToken = relay.token;
  const memberLaunch = modelLaunchInfo(profile) && opts.app ? await materializeModelLaunch(opts.app,profile) : undefined;
  const overrides = { ...atLaunch, ...opts.mcp?.env, ...opts.env, ...memberLaunch?.env };
  const env = { ...profile.env, ...overrides };
  const child = taken ? taken.child as unknown as ReturnType<typeof launch> : await (await import("../egress/egress-run.ts")).launchRun(profile, { ...opts, hostLaunch: hostLaunch ?? undefined }, (sandbox, ownSandbox) => {
    requirePluginBackend(profile);
    const memoryOff = launchSwitches(profile);
    const launchEnv = { ...memoryOff.env, ...profile.env, ...keyEnv(profile, relay?.token), ...overrides };
    // What omem's sandbox lets this run write, minus the backend's own state: its scratch and artifact folders, the workspace, package caches.
    const writable = extraWritableArgs(profile, [...(ownSandbox?.plan.work.rw ?? opts.workspace?.rw ?? []), launchEnv.OMEM_ARTIFACTS, launchEnv.OMEM_RUN_DIR, ...layeredCaches(ownSandbox)]);
    return launch(profile.command, [...profile.args, ...memoryOff.args, ...writable], { cwd: opts.cwd, env: codexAcpEnv(profile, launchEnv), workspace: opts.workspace, ownSandbox, sandbox, host: hostLaunch ?? undefined });
  }).catch((error) => {
    memberLaunch?.close();relay?.close();
    throw error;
  });
  const guardedToken = env.OMEM_COMMAND_GATE && env.OMEM_TOKEN === opts.mcp?.token ? opts.mcp?.token : undefined;
  if (guardedToken) (await import("../../../agents/tools.ts")).trackCommandTurns(guardedToken);
  const stopped = new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.once("error", () => resolve()); });
  void stopped.then(() => { memberLaunch?.close();relay?.close(); });
  if (hosted && child instanceof hosted.HostedChild) await hosted.configureHost(opts.app!, child, profile, opts.mcp?.token, relaySays, opts.signal, taken ?? undefined, relayOptions);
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
  let replaying = false;
  /** The newest option list the agent sent on its own (`config_option_update`), until setup reads it. */
  let announced: SessionConfigOption[] | null = null;
  let onAnnounced: (() => void) | null = null;
  let text = "";
  let contextUsage: AgentResult["contextUsage"];
  const compaction = compactionWatch(keyBudget(profile, profile.keyRef ? keyedModelInfo(profile)?.context : undefined));
  let sessionId = "";
  let discard: (() => Promise<void>) | undefined;
  /** Set when setup gives up on a session it resumed that is still good (a cut-down catalog): it is not deleted. */
  let keepSession = false;
  // Text between tool calls; the last segment is the reply proper (see replyFromSegments).
  let segments: string[] = [""];
  // Whether the model produced anything real (text, thought, tool call) in the current turn.
  let gotOutput = false, usedTool = false;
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
  let promptQueue: PromptQueue | null = null;
  const tools = new Map<string, { title: string; kind?: string; status?: string; startedAt?: number; input?: unknown }>();
  // What each tool call said it touches, for a permission request that names the call by id only (withKnownCall).
  const callShapes = new Map<string, Partial<RequestPermissionRequest["toolCall"]>>();
  const rememberShape = (u: RequestPermissionRequest["toolCall"]) => rememberCallShape(callShapes, u);
  const output = new WritableStream<Uint8Array>({
    write: (chunk) => new Promise((resolve, reject) => child.stdin.write(chunk, (e) => (e ? reject(e) : resolve()))),
  });
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  /** The turn a host held through a restart: what the agent said in it so far, replayed at its first prompt(). */
  let heldTurn = taken?.hello.turn ?? null;
  const emitNow = (e: AgentEvent) => emit(e);
  const structuredQueue = entryForProfile(profile)?.structuredQueue;
  const queueNow = () => promptQueue;
  const sniffQueue = watchQueueLines(child.stdout, () => touch(), emitNow, queueNow);
  // In a sandbox /tmp is the run's own folder, next to its scratch folder: the agent's file tool may write there.
  const ownTmp = opts.ownSandbox?.plan.privateTmp ?? opts.workspace?.privateTmp;
  const scratch = [(opts.ownSandbox || ownTmp) && "/tmp", privateTmpAlias(ownTmp), opts.ownSandbox?.runDir].filter((p): p is string => !!p);
  const connection = new ClientSideConnection(
    () => ({
      async requestPermission(request) {
        touch(); usedTool = true;
        const { acpPermission, withKnownCall } = await import("./acp-permission.ts");
        request = { ...request, toolCall: withKnownCall(request.toolCall, callShapes.get(request.toolCall.toolCallId)) };
        const { optionId, message } = await acpPermission(request, {
          app: opts.app, token: opts.mcp?.token, runId: opts.runId, accountUserId: accountOf(profile)?.userId, backend: profile.id, cwd: opts.cwd,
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
        await onUpdate(updatedSession, update, false);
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
  async function onUpdate(updatedSession: string, update: Parameters<NonNullable<ReturnType<ConstructorParameters<typeof ClientSideConnection>[0]>["sessionUpdate"]>>[0]["update"], quiet: boolean) {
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
        if (compaction.update(update as Parameters<typeof compaction.update>[0], emit) && !quiet) void connection.cancel({ sessionId }).catch(() => {});
        switch (update.sessionUpdate) {
          case "usage_update": {
            // claude-agent-acp passes Claude's rate-limit info along on a usage update.
            const limit = claudeRateLimitEvent((update._meta as Record<string, unknown> | undefined)?.["_claude/rateLimit"]);
            if (limit) emit(limit);
            if (Number.isFinite(update.used) && update.used >= 0 && Number.isFinite(update.size) && update.size > 0) {
              contextUsage = { used: update.used, size: update.size };
              compaction.usage(update.used);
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
              if (structuredQueue) break;
              const q = QUEUE_TEXT.exec(chunk);
              if (q) {
                const position = q[1] ? Number(q[1]) : undefined;
                await promptQueue?.enter(Number.isFinite(position) ? position : undefined);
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
            usedTool = true;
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
  async function replayHeld(t: NonNullable<typeof heldTurn>) {
    await seqEach(t.log, async (line, i) => {
      const quiet = t.first + i < t.delivered;
      let m: { method?: string; params?: { sessionId?: string; update?: unknown } };
      try { m = JSON.parse(line); } catch { return; }
      if (m.method !== "session/update" || !m.params?.update) return;
      if (!quiet && /queue/i.test(line)) await sniffQueue(line);
      await onUpdate(m.params.sessionId ?? sessionId, m.params.update as never, quiet);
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
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} } },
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
    const mcpServers = sessionMcp(opts, httpMcp, emitSetup);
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
    await opts.cleanup?.created(sessionId);
    const tokensOf = promptUsageReader(promptUsageOf(profile), !taken && !resumed);
    const rollout = rolloutReader(profile, opts.cwd, sessionId, env);
    let prompted = false;
    if (taken) await hosted!.protectSession(opts.app!, sessionId, taken.hello.hostPid);
    let disposal: Promise<void> | undefined;
    discard = () => disposal ??= dbTurn(async () => {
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
    });
    // Persist ownership before events or setup choices can fail or the host can exit.
    if (!opts.probe) emitSetup({ type: "session", sessionId, resumed: resumed || !!taken });
    // From here a restart leaves this turn to the next omem (hosted.ts).
    if (hosted && hostLaunch && !taken && child instanceof hosted.HostedChild) {
      await Promise.race([child.ready, failed]);
      await hosted.recordHost(opts.app!, child, opts.host!, { profileId: profile.id, model: profile.model, effort: profile.effort, relayToken: relay?.token, cwd: opts.cwd, sessionId, agent: init.agentInfo?.name ?? profile.command, caps, system: "systemPrompt" in system, resumed, token: opts.mcp?.token, privateTmp: opts.workspace?.privateTmp ?? opts.ownSandbox?.plan.privateTmp ?? opts.ownSandbox?.plan.work.privateTmp });
    }
    touch();
    const { modes, options: initialOptions, modeOption, optionFull, currentMode, wanted } = sessionMode(profile, opts, session, !!taken, emit);
    let options = initialOptions;
    if (wanted && currentMode !== wanted) {
      if (optionFull && modeOption) {
        const reply = await Promise.race([connection.setSessionConfigOption({ sessionId, configId: modeOption.id, value: wanted }), failed]);
        options = reply.configOptions ?? options;
      } else await Promise.race([connection.setSessionMode({ sessionId, modeId: wanted }), failed]);
    }
    const agentName = init.agentInfo?.name ?? profile.command;
    // A model asked for by an ID the backend has since renamed (the last probe's display name for it, or a
    // rename a later probe saw) is the same model under its new ID: use that, and say so.
    const pickModel = async (value: string, values: string[], names: Map<string, string>) => {
      if (memberLaunch) return {value,matched:values.includes(value),renamed:false};
      const chosen = resolveModelChoice(value, values, names, opts.strictSelection?.excludedModels);
      const to = chosen.matched || !probes ? null : await probes.renamedModel(opts.app!, known, value, values);
      if (!to) return { ...chosen, renamed: false };
      const again = resolveModelChoice(to, values, names, opts.strictSelection?.excludedModels);
      if (!again.matched) return { ...chosen, renamed: false };
      emitSetup({ type: "status", text: `${agentName} 现在把模型 ${value} 叫作 ${again.value}（同一个模型改了名），这次按 ${again.value} 用；设置 → AI 里可以换成新名字` });
      return { ...again, renamed: true };
    };
    if (opts.probe) {
      const effortsByModel = await probeEfforts(connection, sessionId, options, failed);
      const probe = sessionProbe(session, modes, options, `${init.agentInfo?.name ?? profile.command} ${init.agentInfo?.version ?? ""}`.trim(), effortsByModel);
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
        const chosen = await pickModel(value, ids, new Map(session.models.availableModels.flatMap(m => m.name ? [[m.name, m.modelId] as const] : [])));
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
        if (opts.strictSelection?.[key] === true) throw new Error(`该 Agent 不支持设置 ${key}，无法使用指定值 ${value}`);
        emitSetup({ type: "status", text: `该 Agent 不支持设置 ${key}，使用其默认值` });
        continue;
      }
      const values = optionValues(option);
      let chosen = key === "model" ? await pickModel(value, values, optionNames(option)) : { value, matched: values.includes(value), renamed: false };
      if (!chosen.matched) {
        cutDown(key, value, values);
        // The same as at launch, for a backend not probed since it changed.
        const near = key === "effort" && opts.strictSelection?.effort === "near" ? probes?.fitEffort(value, values) : undefined;
        if (near && near !== value) {
          emitSetup({ type: "status", text: `${await modelDisplayName(selectedModel) || "这个模型"} 没有思考强度 ${value}，改用 ${near}` });
          chosen = { value: near, matched: true, renamed: false };
        }
      }
      if (!chosen.matched) {
        if (opts.strictSelection?.[key] === true) throw new Error(`指定 ${key}=${value} 不可用，可选：${values.join(", ")}`);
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
    if (probes && selectedModel && !profile.keyModels) await probes.recordModelId(opts.app!, profile, selectedModel);
    emitSetup({ type: "status", text: taken ? `接回重启前仍在运行的 ${agentName}：这一轮没有中断，等它做完${taken.hello.turn?.done ? "（omem 不在时已经做完）" : ""}` : `${resumed ? "已恢复" : "已连接"} ${agentName}${profile.model ? ` · ${await modelDisplayName(profile.model)}` : ""}` });
    setupWatch.close();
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
        if (hosted && child instanceof hosted.HostedChild) dbLater(() => hosted.retargetHost(opts.app!, child, { runId, slot }));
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
        if (!heldTurn && opts.app) { const restricted = await modelRestriction(opts.app, profile); if (restricted) throw restricted; }
        const unavailable = !heldTurn && opts.app && await queueUnavailableReason(opts.app, profile);
        if (unavailable) throw agentRunError(unavailable, "unavailable", false, profile.model);
        busy = true;
        opts.cleanup?.active?.(sessionId, true);
        emit = turnEmit;
        if (prompted) emit({ type: "session", sessionId, resumed: true });
        text = "";
        contextUsage = undefined;
        segments = [""];
        gotOutput = usedTool = false;
        inTool = null;
        compaction.begin();
        turnStartedAt = Date.now();
        // A fresh failure channel for this turn: an earlier exit error has already been consumed.
        failed = new Promise<never>((_, reject) => (fail = reject));
        failed.catch(() => {});
        const watcher = watchPrompt(profile, opts, child,
          () => ({ gotOutput, inTool, inToolKind, inToolSince }), emitNow, (error) => fail(error), close, () => { promptQueue = null; });
        promptQueue = watcher.queue;
        touch = watcher.touch;
        const onAbort = () => {
          void connection.cancel({ sessionId }).catch(() => {});
          fail(new Error("CANCELLED"));
          if (signal?.reason instanceof NetworkUnavailableError) close();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        let since = turnStartedAt;
        const spent = async (response?: { usage?: unknown }) => {
          const fallback = usage.end(), tokens = tokensOf(response?.usage);
          const verified = (tokens ? resumed || taken || prompted : !fallback) && await rollout?.(since, tokens);
          prompted = true;
          if (verified) emit(verified);
          else if (tokens) emit({ type: "tokens", ...tokens });
          else if (fallback) emit({ type: "tokens", ...fallback, source: "relay" });
          if (response && !signal?.aborted && usage.failure()) throw usage.failure();
        };
        const endCommandTurn = guardedToken ? (await import("../../../agents/tools.ts")).beginCommandTurn(guardedToken) : undefined;
        try {
          // The first turn after taking one back from a host is that turn itself: what it said so far is
          // replayed and its own result awaited, no new prompt is sent (promptText is the re-run's, unused).
          const held = heldTurn;
          heldTurn = null;
          if (held) await replayHeld(held);
          usage.begin();
          const asked = held ? connection.extMethod("_omem/await_turn", {}) as Promise<{ stopReason: string; usage?: unknown }> : connection.prompt({ sessionId, prompt: [{ type: "text", text: promptText }] });
          refused = null;
          // The stream can close a moment before the process reports its exit, and the exit says more:
          // no exit code means it was killed, possibly by a restart of omem (runs.ts graceForInterrupt).
          const whyClosed = async (e: unknown) => e instanceof Error && e.message === "ACP connection closed" && !signal?.aborted
            ? await Promise.race([failed.catch((x: unknown) => x), new Promise<unknown>((ok) => setTimeout(() => ok(e), 500).unref())]) : e;
          const turnError = async (e: unknown) => (signal?.aborted ? undefined : usage.failure()) ?? (sourceOf(profile) === "traex" && isTraeModelRestriction(e)
            ? await noteModelRestriction(opts.app, profile, !gotOutput && !usedTool && !refused && !held) : promptError(e));
          let result = await Promise.race([asked, failed]).catch(async (e) => { throw await turnError(await whyClosed(e)); });
          await spent(result);
          // Stopped here for its context (compaction.ts): a handover for a new session, or the answer as far as it got.
          if (compaction.asked() && result.stopReason === "cancelled" && !signal?.aborted) {
            const said = segments.join("\n\n"), shown = emit;
            segments = [""];
            if (opts.handover) emit = (e) => { if (e.type !== "text" && e.type !== "thought") shown(e); };
            since = Date.now();
            usage.begin();
            result = await Promise.race([connection.prompt({ sessionId, prompt: [{ type: "text", text: (opts.handover ? handoverPrompt : wrapUpPrompt)(compaction.times()) }] }), failed]).catch(async (e) => { throw await turnError(e); });
            await spent(result);
            emit = shown;
            if (opts.handover && !signal?.aborted) throw new SessionHandover(handoverNote(segments.join("\n\n"), said));
          }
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
            since = Date.now();
            usage.begin();
            result = await Promise.race([connection.prompt({ sessionId, prompt: [{ type: "text", text: note }] }), failed]).catch(async (e) => { throw await turnError(e); });
            await spent(result);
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
          return { text, reply: replyFromSegments(segments), unfinished: unfinishedReply(segments), stopReason: result.stopReason, sessionId, agent: agentName, contextUsage, ...(compaction.worn() ? { worn: true } : {}), model: profile.keyModels ? profile.model : selectedModel };
        } finally {
          if (usage.current()) await spent();
          endCommandTurn?.();
          watcher.stop();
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
    // "exit" can come before the last of stderr is read, and that is where a sandbox says why: let it close (half a second at most).
    if (!child.stderr.closed) await new Promise<void>((resolve) => { const t = setTimeout(resolve, 500); child.stderr.once("close", () => { clearTimeout(t); resolve(); }); });
    // The agent quit while starting: what it printed says why better than the closed connection.
    const why = dead && error instanceof Error && /connection closed/i.test(error.message) && stderr.trim() ? exitError(child.exitCode) : error;
    throw sandboxStartError(accountOf(profile), stderr) ?? explain(why, profile);
  }
}
