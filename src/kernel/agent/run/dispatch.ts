import { doubaoAuthorizationReason, doubaoRunCredential } from "../../../adapters/backends/doubao/doubao-auth.ts";
import { selectedMemberAccount } from "../accounts/accounts.ts";
import { runUser } from "./runs.ts";
import { agentRunError } from "../types.ts";
import type { DoubaoCredential } from "../../../adapters/backends/doubao/doubao.ts";

import type { App } from "../../../core/app.ts";
import { one, dbLater, dbStart } from "../../../core/db.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { credentialSucceeded } from "../credentials/credentials.ts";
import { runAcp } from "../acp/run-acp.ts";
import { SessionHandover } from "../acp/compaction.ts";
import { runCli } from "../backends/cli.ts";
import { doubaoAppFor, doubaoApps, resumeDoubaoReply, runDoubao } from "../../../adapters/backends/doubao/doubao.ts";
import { retireRecordedSession, sessionCleanup } from "../session/session-cleanup.ts";
import { backendCapabilities } from "../backends/capabilities.ts";
import { doubaoAcpNote, doubaoAcpProfile, doubaoAcpSessionId, doubaoFeatures, doubaoMcpName, doubaoRetry, runDoubaoCli, withoutRunToken } from "../../../adapters/backends/doubao/doubao-cli.ts";
import { probeFor } from "../../../loops/improve/probe.ts";
import { requireReviewModel, resolveModelOption, reviewProfileAllowed } from "../backends/models.ts";
import { afterTurn, quotaEvents } from "../accounts/quota.ts";
import { sessionPrompt, type AgentEvent, type AgentRequest, type AgentResult } from "../types.ts";
import { networkEnvironment, withNetworkPolicy } from "../egress/network-policy.ts";
import { cloudTurn } from "../backends/cloud-tools.ts";
import { relayFailure } from "../ai/ai-relay.ts";
import { contextToolNames, mcpTools, toolContextForToken, revokeToolToken } from "../../../agents/tools.ts";
import { getRun, setRunOutput } from "./runs.ts";
import { backendLabel, modelLabel } from "../ai/model-names.ts";

export type CloudTurn = { profileId: string; model?: string; effort?: string; sessionId: string; queryId: string; replyId?: string; deadline?: number; done?: boolean };
export async function pendingCloudTurn(app: App, runId: string, slot: string): Promise<CloudTurn | undefined> {
  const saved = ((await getRun(app, runId)).output.doubaoTurns as Record<string, CloudTurn> | undefined)?.[slot];
  return saved && !saved.done ? saved : undefined;
}

/** One turn on any backend: ACP, a CLI fallback, the Doubao CLI or the Doubao OpenAPI. */
export async function runBackend(app: App, profile: AgentProfile, req: AgentRequest, emit: (e: AgentEvent) => void): Promise<AgentResult> {
  try {
    const result = await withNetworkPolicy(app, profile, { signal: req.signal, runId: req.runId, stop: async () => { if (req.mcp) await revokeToolToken(req.mcp.token); } }, async (p, signal) => {
      const turn = { ...req, capabilities: req.capabilities ?? await backendCapabilities(p, app, req.userId ?? await runUser(app, req.runId ?? null)), signal, env: { ...req.env, ...await networkEnvironment(app, p) } };
      const events = quotaEvents(app, p, emit);
      const run = async () => {
        if (!["http", "cloud-cli"].includes(turn.capabilities.omemAccess)) return runOn(app, p, turn, (a) => dbLater(() => events(a)));
        const ctx = req.mcp && await toolContextForToken(app, req.mcp.token);
        if (!ctx) throw new Error("缺少本轮的工具权限");
        // Cloud Git turns retain their grant hash and scope for this slot across a restart.
        return cloudTurn(app, profile, ctx, turn, (a) => dbLater(() => events(a)), (request, watch) => runOn(app, p, request, watch));
      };
      if (!p.keyRelay) return run();
      // On an API key through omem's relay: the provider's own error, as the relay read it, says why the
      // run failed (a rate limit, a spent quota) better than the agent's words do (core/ai-relay.ts).
      const started = Date.now();
      return run().then((r) => {
        // An agent may hand the provider's refusal back as its answer (Codex shows the 400 body as text):
        // a spent quota or a refused key the relay saw in this run means the turn did not happen.
        const seen = relayFailure(app, p, started);
        if (seen && (seen as { kind?: string }).kind === "quota") throw seen;
        return r;
      }, (e) => { throw (e as Error).message === "CANCELLED" || e instanceof SessionHandover ? e : relayFailure(app, p, started) ?? e; });
    });
    await credentialSucceeded(app, profile);
    return result;
  } finally {
    afterTurn(app, profile);
  }
}

/** The names the run's MCP server lists (what the Doubao note tells the agent to search for). */
export async function doubaoToolNames(app: App, req: Pick<AgentRequest, "mcp">) {
  const ctx = req.mcp && await toolContextForToken(app, req.mcp.token);
  if (!ctx) return [];
  try { return mcpTools(await contextToolNames(ctx)).map((t) => t.name); } catch { return []; }
}

async function runOn(app: App, profile: AgentProfile, req: AgentRequest, emit: (e: AgentEvent) => void): Promise<AgentResult> {
  const excluded = req.codeReview ? app.config.review.excludedModels : undefined;
  if (excluded?.length) {
    if (!reviewProfileAllowed(profile, excluded)) throw new Error(`编码评审的模型限制不允许使用 ${backendLabel(profile.id)} · ${await modelLabel(profile.model, profile.id) || "默认模型"}`);
    req = { ...req, strictSelection: { ...req.strictSelection, model: true, excludedModels: excluded } };
  }
  if (profile.transport === "acp") return runAcp(profile, { ...req, app, cleanup: await sessionCleanup(app, profile, req, emit) }, emit);
  if (profile.transport === "doubao-cli" && doubaoFeatures(profile).acp) {
    // A Doubao CLI that speaks ACP runs as an ACP agent. Its sessions stay under the Doubao CLI's cleanup
    // (it has no session/delete): deleted with `doubao delete`, or through the OpenAPI on older installs.
    if (profile.model) profile = { ...profile, model: resolveModelOption(profile.model, (await probeFor(app, profile))?.models ?? []).value };
    const cleanup = await sessionCleanup(app, profile, req, emit);
    const acpProfile = doubaoAcpProfile(profile);
    const resumeSessionId = req.resumeSessionId && doubaoAcpSessionId(req.resumeSessionId);
    return doubaoRetry(async () => runAcp(acpProfile, {
      ...req, app,
      // The CLI's sessions share one background service that keeps tool servers by name: two runs at
      // once must not share "omem", or one would call omem with the other's token. Its shells run with
      // that service's environment, so the token stays out of the process (`withoutRunToken`).
      ...(req.mcp ? { mcp: { ...req.mcp, name: doubaoMcpName(req.mcp.token), env: withoutRunToken(req.mcp.env) } } : {}),
      env: withoutRunToken(req.env),
      system: [req.system, doubaoAcpNote(await doubaoToolNames(app, req))].filter(Boolean).join("\n\n"),
      resumeSessionId,
      // Older conversations must appear in the session list first. Use this turn's connection.
      beforeResume: resumeSessionId?.startsWith("conversation-") ? list => doubaoRetry(list, req.signal).catch(() => null) : undefined,
      cleanup: { ...cleanup, discard: (id) => cleanup.discard(id) },
    }, emit), req.signal, () => emit({ type: "status", text: "豆包 CLI 的后台服务正在退出，稍后重新连接" }));
  }
  if (profile.transport === "doubao" || profile.transport === "doubao-cli") {
    // Doubao keeps every conversation in the owner's account: a one-off turn's session is deleted
    // once the turn is over, failed or not (ACP agents do the same with session/delete).
    // Background work in a member's space may run on their own Doubao authorization (space-payer.ts).
    const userId = (profile.transport === "doubao" ? selectedMemberAccount(profile)?.holder : undefined) ?? (req.runId ? await runUser(app, req.runId) : req.userId ?? "owner");
    const credential = profile.transport === "doubao" && !req.guest ? await doubaoRunCredential(app, userId, profile, req.signal) : null;
    if (profile.transport === "doubao" && !credential) throw agentRunError(await doubaoAuthorizationReason(app, userId), "unavailable");
    const cleanup = await sessionCleanup(app, profile, { ...req, userId, doubaoAppId: credential?.appId }, emit);
    const discardAfterTurn = new Map<string, boolean>();
    const remember = async (id: string) => {
      // A create receipt arriving after cancellation has no caller to retain the new session.
      const retain = !!req.persistSession && !(profile.transport === "doubao" && req.signal?.aborted);
      await cleanup.created(id, retain);
      discardAfterTurn.set(id, !retain);
    };
    const track = async (e: AgentEvent) => {
      if (e.type === "session" && !e.resumed) await remember(e.sessionId);
      emit(e);
    };
    try {
      const r = await runDoubaoTurn(app, profile, req, (a) =>
        profile.transport === "doubao" && a.type === "session" && !a.resumed
          ? dbStart(() => track(a)) : dbLater(() => track(a)), credential ?? undefined);
      if (r.sessionId && r.sessionId !== req.resumeSessionId && !discardAfterTurn.has(r.sessionId)) await remember(r.sessionId);
      return r;
    } finally {
      const pending = req.runId ? await pendingCloudTurn(app, req.runId, req.hostSlot ?? "conversation") : undefined;
      for (const [id, discard] of discardAfterTurn) if (discard && (pending?.sessionId !== id || req.signal?.aborted)) await cleanup.discard(id);
    }
  }
  // The CLIs take no system prompt here: the instructions open a new session, a resumed one has them
  // (a session that cannot be resumed fails, and the caller starts a new one).
  return runCli(profile, { ...req, app, prompt: sessionPrompt({ resumed: !!req.resumeSessionId }, req, req.prompt, emit), system: undefined }, emit);
}

async function runDoubaoTurn(app: App, profile: AgentProfile, req: AgentRequest, emit: (e: AgentEvent) => unknown, credential?: DoubaoCredential): Promise<AgentResult> {
  if (profile.transport === "doubao") {
    if (req.runId) await setRunOutput(app, req.runId, { cloudExecution: { backend: "doubao", commandsApproved: false, notice: "在豆包云端执行，命令未经 omem 审批" } });
    const da = credential ? { appId: credential.appId, secret: "" } : doubaoAppFor(app.home, profile, await doubaoApps(app));
    if (!da) throw new Error("豆包需要一个绑定了 App Secret 的飞书应用（omem setup → 飞书机器人），再运行 omem doubao auth 授权");
    if (req.mcp || Object.keys(req.extraMcp ?? {}).length) emit({ type: "status", text: "豆包在云端运行，用不了 omem 的工具；只按提示里给的材料回答" });
    const title = req.runId ? (await one<{ title: string }>(app.db, "select title from runs where id = ?", req.runId))?.title : undefined;
    const slot = req.hostSlot ?? "conversation";
    const saved = req.runId ? await pendingCloudTurn(app, req.runId, slot) : undefined;
    const update = async (turn: NonNullable<AgentRequest["doubaoTurn"]>, done = false) => {
      if (!req.runId) return;
      const turns = ((await getRun(app, req.runId)).output.doubaoTurns ?? {}) as Record<string, CloudTurn>;
      await setRunOutput(app, req.runId, { doubaoTurns: { ...turns, [slot]: { ...turn, done, profileId: profile.id, model: profile.model, effort: profile.effort } } });
    };
    const runTurn = saved?.replyId ? resumeDoubaoReply : runDoubao;
    const result = await runTurn(profile, { ...req, app, doubaoTurn: saved, onDoubaoTurn: turn => update(turn) }, emit, { home: app.home, app: da, project: app.config.agents.doubao.project, title, credential });
    const last = req.runId ? await pendingCloudTurn(app, req.runId, slot) : undefined;
    if (last) await update(last, true);
    return result;
  }
  if (Object.keys(req.extraMcp ?? {}).length) emit({ type: "status", text: "豆包 CLI 接不了额外的 MCP 服务器，只用 omem 的工具" });
  // The CLI requires its exact offered spelling, including spaces and capitalization.
  // Resolve here so profile defaults, role overrides and automatic choices all use the probe.
  if (profile.model) profile = { ...profile, model: resolveModelOption(profile.model, (await probeFor(app, profile))?.models ?? []).value };
  requireReviewModel(profile.model, req.strictSelection?.excludedModels);
  return runDoubaoCli(profile, { ...req, app, prompt: sessionPrompt({ resumed: !!req.resumeSessionId }, req, req.prompt, emit), system: undefined }, emit);
}

/**
 * Remove a backend session omem made and no longer needs (a one-off turn's, or a thread's that a
 * fresh one replaced). Only ids omem itself got back from the backend reach here. ACP agents archive
 * through their archive command or `session/delete` on a connection of their own; Doubao (the
 * OpenAPI, and the CLI's conversations through it when the OpenAPI is authorized on this machine)
 * deletes it; the claude/codex CLI fallbacks keep theirs. Never throws: a failure is a status line.
 */
export async function retireSession(app: App, profile: AgentProfile, sessionId: string, cwd: string, emit: (e: AgentEvent) => void = () => {}) {
  try {
    if (!["acp", "doubao", "doubao-cli"].includes(profile.transport)) return;
    if (await retireRecordedSession(app, sessionId, emit)) return;
    const cleanup = await sessionCleanup(app, profile, { cwd }, emit);
    await cleanup.created(sessionId);
    await cleanup.discard(sessionId);
  } catch (e) {
    emit({ type: "status", text: `${profile.transport.startsWith("doubao") ? "豆包" : "后端"}会话清理失败：${(e as Error).message.slice(0, 160)}` });
  }
}
