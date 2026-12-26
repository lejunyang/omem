import { packageVersion } from "../../../core/version.ts";
import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import { Readable } from "node:stream";
import type { AgentProfile } from "../../../core/config.ts";
import { archiveSession, launchSessionCommand, type SessionScope } from "../session/session-archive.ts";
import { launchSwitches, requirePluginBackend } from "../backends/catalog.ts";
import { codexAcpEnv } from "../backends/codex-launch.ts";
import { stop } from "../host/spawn.ts";
import { accountOf } from "../sandbox/sandbox.ts";
import { isQuotaMessage } from "../backends/capacity.ts";
import { agentRunError } from "../types.ts";
import { keyEnv } from "../ai/ai-keys.ts";

/**
 * A failed turn: JSON-RPC errors say why in `data` (Codex answers "Internal error" with
 * codexErrorInfo "usageLimitExceeded" and "try again at …" when the plan's quota is spent).
 */
export function promptError(error: unknown) {
  if (!(error instanceof Error) || !("code" in error)) return error;
  const data = (error as Error & { data?: unknown }).data;
  const detail = data === undefined || data === null ? "" : typeof data === "string" ? data : JSON.stringify(data).slice(0, 600);
  const text = detail ? `${error.message}：${detail}` : error.message;
  return isQuotaMessage(text) ? agentRunError(text, "quota") : detail ? new Error(text) : error;
}

/** JSON-RPC errors carry the useful part ("GOOSE_PROVIDER not set", "please log in") in `data`. */
export function explain(error: unknown, profile: AgentProfile) {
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
async function withAcpConnection<T>(profile: AgentProfile, cwd: string, env: Record<string, string> | undefined, signal: AbortSignal | undefined, work: (connection: ClientSideConnection, caps: { sessionCapabilities?: { delete?: unknown; list?: unknown } } | undefined) => Promise<T>, timeoutMs = 30_000, scope?: SessionScope): Promise<T> {
  if (signal?.aborted) throw new Error("CANCELLED");
  requirePluginBackend(profile);
  const memoryOff = launchSwitches(profile);
  const child = await launchSessionCommand(profile, [...profile.args, ...memoryOff.args], cwd,
    codexAcpEnv(profile, { ...memoryOff.env, ...profile.env, ...keyEnv(profile), ...env }), signal, scope);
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
export async function deleteAcpSession(profile: AgentProfile, sessionId: string, cwd: string, env?: Record<string, string>, signal?: AbortSignal, scope?: SessionScope) {
  await withAcpConnection(profile, cwd, env, signal, async (connection, caps) => {
    if (!caps?.sessionCapabilities?.delete) throw Object.assign(new Error("该后端不支持自动清理会话：未声明 session/delete"), { unsupportedCleanup: true });
    await connection.deleteSession({ sessionId }).catch(e => { throw promptError(e); });
  }, undefined, scope);
}

/**
 * Look one session up in the agent's `session/list` (in `cwd`, then anywhere); null when it is not listed.
 * `timeoutMs` covers starting the agent too: a slow starter (the Doubao CLI takes about half a minute) needs more.
 */
export async function findAcpSession(profile: AgentProfile, sessionId: string, cwd: string, signal?: AbortSignal, timeoutMs?: number, scope?: SessionScope): Promise<{ sessionId: string; cwd?: string | null; title?: string | null; updatedAt?: string | null } | null> {
  return withAcpConnection(profile, cwd, undefined, signal, async (connection, caps) => {
    if (!caps?.sessionCapabilities?.list) throw new Error("该后端没有 session/list");
    return lookup(connection, sessionId, cwd);
  }, timeoutMs, scope);
}

async function lookup(connection: ClientSideConnection, sessionId: string, cwd: string, signal?: AbortSignal) {
  for (const scope of [{ cwd }, {}]) {
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      if (signal?.aborted) return null;
      const r = await connection.listSessions({ ...scope, ...(cursor ? { cursor } : {}) });
      const hit = r.sessions.find(s => s.sessionId === sessionId);
      if (hit) return hit;
      cursor = r.nextCursor ?? undefined;
      if (!cursor) break;
    }
  }
  return null;
}

/** Best effort, with the short connection's original budget. Do not close the run's connection on timeout. */
export async function listBeforeResume(connection: ClientSideConnection, sessionId: string, cwd: string) {
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([lookup(connection, sessionId, cwd, stop.signal),
      new Promise<void>(resolve => { timer = setTimeout(resolve, 30_000); })]);
  } finally { clearTimeout(timer); stop.abort(); }
}

/** Negotiate protocol deletion first; an archive command is only a fallback for unsupported agents. */
export async function cleanupAcpSession(profile: AgentProfile, sessionId: string, cwd: string, signal?: AbortSignal, scope?: SessionScope) {
  try { await deleteAcpSession(profile, sessionId, cwd, undefined, signal, scope); }
  catch (e) {
    if (!(e as { unsupportedCleanup?: boolean }).unsupportedCleanup || !profile.archiveArgs?.length) throw e;
    if (signal?.aborted) throw new Error("CANCELLED");
    await archiveSession(profile, sessionId, cwd, undefined, signal, scope);
  }
}
