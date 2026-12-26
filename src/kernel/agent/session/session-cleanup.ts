import { seqFlatMap } from "../../../core/seq.ts";
import { doubaoRunCredential } from "../../../adapters/backends/doubao/doubao-auth.ts";
import { restartMarks, runUser } from "../run/runs.ts";

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { all, one, run, dbTurn, dbAfter } from "../../../core/db.ts";
import { json, now } from "../../../core/util.ts";
import { PluginBackendUnavailable, requirePluginBackend, referencedPluginProfiles } from "../backends/catalog.ts";
import { cleanupAcpSession } from "../acp/acp.ts";
import { disposableChildren } from "./session-children.ts";
import { deleteDoubaoCliSession, doubaoFeatures } from "../../../adapters/backends/doubao/doubao-cli.ts";
import { deleteDoubaoSession, doubaoAppFor, doubaoApps, doubaoSessionStatus } from "../../../adapters/backends/doubao/doubao.ts";
import type { AgentEvent, AgentRequest, SessionCleanup } from "../types.ts";
import { MENTION_FOLLOW_MS } from "../../../loops/mentions/channel.ts";
import { NetworkUnavailableError, networkProfile, networkReason, withNetworkPolicy } from "../egress/network-policy.ts";
import { recordedAccount } from "../accounts/accounts.ts";
import { accountOf } from "../sandbox/sandbox.ts";
import { ownRun } from "../run/own-run.ts";
import { pruneUnusableSessions } from "./person-sessions.ts";
import { withKeyedUser } from "../ai/ai-keys.ts";
import { OWNER } from "../../../core/users.ts";
import type { CloudTurn } from "../run/dispatch.ts";

type Pending = {
  backend_key: string; session_id: string; transport: string; profile_id: string | null;
  fingerprint: string | null; command: string | null; app_id: string | null; cwd: string; run_id: string | null;
  user_id: string; owner_pid: number; ready: number; retry_at: string; attempts: number;
};
type Key = Pick<Pending, "backend_key" | "session_id">;
type Emit = (e: AgentEvent) => void;
/** How long the sessions of work handed to agents are kept after the last run in it. */
const RETAIN_IDLE_MS = 2 * 86400_000;
/** How long a kept session no rule below claims stays after the last run in it. */
const UNCLAIMED_IDLE_MS = 7 * 86400_000;
/** Keep exhausted rows for the owner to inspect and requeue. */
const GIVE_UP_AFTER = 12;
const retryDelay = (attempts: number) => Math.min(60_000 * 2 ** attempts, 6 * 3600_000);
const busy = new Set<string>();
const activeTurns = new Set<string>();
/** The failure last told about a kept session's helpers, by session (sessionKey): told again when it changes or after an hour. */
const childFailures = new Map<string, { why: string; at: number }>();
const CHILD_FAILURE_REPEAT_MS = 3600_000;
const sessionKey = (app: App, p: Key) => `${app.home}:${p.backend_key}:${p.session_id}`;

// Resolve credentials from current configuration; never copy environment values into the ledger.
function fingerprint(p: AgentProfile) {
  return createHash("sha256").update(JSON.stringify([p.transport, p.command, p.args, p.archiveArgs ?? [], Object.entries(p.env).sort(([a], [b]) => a.localeCompare(b))])).digest("hex");
}

/** A member may change accounts between background turns of the same task. */
export async function sessionMatchesAccount(app: App, sessionId: string, profile: AgentProfile) {
  const account = accountOf(profile);
  const key = `acp:${fingerprint(profile)}${account ? `@acct:${account.userId}` : ""}`;
  return !!await one(app.db, "select 1 from session_cleanup where backend_key = ? and session_id = ? and profile_id = ?", key, sessionId, profile.id);
}

/** One lifecycle for temporary turns, pooled ACP sessions and explicitly replaced sessions. */
export async function sessionCleanup(app: App, profile: AgentProfile, req: Pick<AgentRequest, "cwd" | "runId" | "persistSession" | "resumeSessionId" | "userId"> & { doubaoAppId?: string }, emit: Emit): Promise<SessionCleanup> {
  const acp = profile.transport === "acp";
  // A Doubao CLI with `doubao delete` deletes its own conversations, under whichever account made them.
  const cli = profile.transport === "doubao-cli" && doubaoFeatures(profile).delete;
  const appId = acp || cli ? null : (req.doubaoAppId ?? profile.env.DOUBAO_APP_ID ?? doubaoAppFor(app.home, profile, await doubaoApps(app))?.appId ?? null);
  // Runtime proxy variables are derived from the network policy, not a change of backend identity.
  const configured = allProfiles(app.config).find((p) => p.id === profile.id);
  const original = configured && fingerprint(await networkProfile(app, configured)) === fingerprint(profile) ? configured : profile;
  const hash = acp || cli ? fingerprint(original) : null;
  // A member's own account (agents/accounts.ts): its sessions are cleaned up with that account.
  const account = accountOf(profile);
  // Without `doubao delete`, the CLI's conversations are deleted through the owner's OpenAPI login, which cannot reach a member's own.
  if (account && !acp && !cli) return { created() {}, active() {}, async children() {}, async discard() {} };
  const userId = profile.transport === "doubao-cli" ? "owner" : req.runId ? await runUser(app, req.runId) : req.userId ?? "owner";
  const backend = acp || cli ? `${acp ? "acp" : "doubao-cli"}:${hash}${account ? `@acct:${account.userId}` : ""}` : `doubao:${appId ?? ""}${profile.transport === "doubao" && userId !== "owner" ? `@user:${userId}` : ""}`;
  const record = async (id: string, ready: number) => {
    await run(app.db, `insert into session_cleanup(backend_key,session_id,transport,profile_id,fingerprint,command,app_id,cwd,run_id,owner_pid,ready,retry_at,user_id) values(?,?,?,?,?,?,?,?,?,?,?,?,?)
      on conflict(backend_key,session_id) do update set run_id = coalesce(excluded.run_id, session_cleanup.run_id), owner_pid = excluded.owner_pid, ready = excluded.ready`, backend, id, profile.transport, profile.id, hash, acp || cli ? original.command : null, appId, req.cwd, req.runId ?? null, process.pid, ready, now(), userId);
  };
  return {
    async created(id, retain = req.persistSession || id === req.resumeSessionId) { await record(id, retain ? -1 : 0); },
    active(id, active) {
      const key = sessionKey(app, { backend_key: backend, session_id: id });
      if (active) activeTurns.add(key);
      else activeTurns.delete(key);
    },
    async children(id) {
      const p = await one<Pending>(app.db, "select * from session_cleanup where backend_key = ? and session_id = ?", backend, id);
      if (p) await cleanChildren(app, p, profile, emit);
    },
    async discard(id, operation) {
      await run(app.db, "update session_cleanup set ready = 1 where backend_key = ? and session_id = ?", backend, id);
      const p = await one<Pending>(app.db, "select * from session_cleanup where backend_key = ? and session_id = ?", backend, id);
      if (p) await clean(app, p, emit, false, operation ?? (acp ? () => cleanLocal(app, profile, p) : undefined), profile);
    },
  };
}

/** An explicitly replaced retained session: its original backend is recorded even if routing changed. */
export async function retireRecordedSession(app: App, sessionId: string, emit: Emit) {
  const records = await all<Pending>(app.db, "select * from session_cleanup where session_id = ?", sessionId);
  // Older runs have no recorded backend; ambiguous ids cannot safely choose one.
  if (!records.length) return false;
  if (records.length !== 1) {
    emit({ type: "status", text: "后端会话清理未执行：这个会话 ID 对应多个后端，无法唯一识别" });
    return true;
  }
  const p = records[0];
  await update(app, p, "ready = 1");
  await clean(app, p, emit, false);
  return true;
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}
function activeElsewhere(app: App, p: Pending) {
  return activeTurns.has(sessionKey(app, p)) || (p.owner_pid !== process.pid && alive(p.owner_pid));
}
async function update(app: App, p: Key, sql: string, ...args: (string | number)[]) {
  await run(app.db, `update session_cleanup set ${sql} where backend_key = ? and session_id = ?`, ...args, p.backend_key, p.session_id);
}

async function cleanChildren(app: App, p: Pending, profile: AgentProfile, emit: Emit) {
  if (await networkReason(app, profile)) return;
  for (const id of await disposableChildren(profile, p.session_id, p.cwd)) {
    // Each helper gets its own durable retry, including when its parent is kept or already archived.
    await run(app.db, `insert into session_cleanup(backend_key,session_id,transport,profile_id,fingerprint,command,app_id,cwd,run_id,owner_pid,ready,retry_at,user_id)
      values(?,?,?,?,?,?,?,?,?,?,1,?,?) on conflict(backend_key,session_id) do nothing`,
    p.backend_key, id, p.transport, p.profile_id, p.fingerprint, p.command, p.app_id, p.cwd, p.run_id, process.pid, now(), p.user_id);
    const child = (await one<Pending>(app.db, "select * from session_cleanup where backend_key = ? and session_id = ?", p.backend_key, id))!;
    await clean(app, child, emit, false, () => cleanLocal(app, profile, child), profile);
  }
}

const ACCOUNT_KEY = /@acct:([^@]+)$/;
/** A session of a member's own account whose account folder is gone (they logged out): nothing left to clean. */
async function accountGone(app: App, p: Pending) {
  const m = ACCOUNT_KEY.exec(p.backend_key);
  if (!m) return false;
  const profile = allProfiles(app.config).find(a => a.id === p.profile_id);
  return !!profile && !await recordedAccount(app, m[1], profile);
}
/**
 * The backend a recorded session is cleaned up with: its configuration as it was, else the same backend,
 * started as the same program, as it is configured now. The fingerprint also changes with what does not
 * move a backend's sessions: an extra `-c` the owner adds, a new flag in a later omem. A member's run on
 * the owner's API key keeps its sessions in a folder of its own (ai-keys.ts withKeyedUser): the same here. Session IDs are unique, so a backend whose store did move answers that it has no
 * such session; nothing else is touched. Another program is another identity: not used. Records from before
 * the program was kept (`command` null) take the configured one.
 */
async function recordedProfile(app: App, p: Pending) {
  const profiles = allProfiles(app.config).filter(a => a.id === p.profile_id && a.transport === p.transport)
    .map(a => withKeyedUser(a, p.user_id, OWNER));
  const profile = profiles.find(a => fingerprint(a) === p.fingerprint) ?? profiles.find(a => p.command === null || a.command === p.command);
  if (!profile) throw new Error("创建时使用的后端配置已变更或移除，等待原配置恢复后重试");
  const m = ACCOUNT_KEY.exec(p.backend_key);
  if (!m) return profile;
  const own = await recordedAccount(app, m[1], profile);
  if (!own) throw new Error("创建这个会话的账号已经退出");
  return own;
}

/** A fresh cleanup process can outlive the turn or even a previous sandbox setting.
 * Rebuild a minimal read-only scope now. Never persist the turn's mounts or token. */
async function cleanLocal(app: App, profile: AgentProfile, p: Pending) {
  const reason = await networkReason(app, profile);
  if (reason) throw new NetworkUnavailableError(reason);
  const cwd = existsSync(p.cwd) ? p.cwd : app.home;
  const remove = p.transport === "acp" ? cleanupAcpSession : deleteDoubaoCliSession;
  await withNetworkPolicy(app, profile, {}, async (backend, signal) => {
    if (accountOf(backend)) return remove(backend, p.session_id, cwd, signal);
    const task = p.run_id && await one<{ kind: string; user_id: string; role: string | null }>(app.db,
      `select r.kind,coalesce(r.user_id,?) as user_id,u.role from runs r
       left join users u on u.id=coalesce(r.user_id,?) where r.id=?`, p.user_id, p.user_id, p.run_id);
    // A missing run cannot prove a type exclusion under mandatory isolation.
    const kind = task ? task.role === "owner" ? task.kind : null : app.config.agents.ownSandbox.mode === "require" ? null : undefined;
    const runId = task ? p.run_id : null;
    const { box } = await ownRun(app, backend, cwd, true, runId, {
      kind, userId: task ? task.user_id : p.user_id, restricted: true, sessionCleanup: true,
    });
    await remove(backend, p.session_id, cwd, signal, box ? { app, ownSandbox: box, runId } : undefined);
  });
}

async function perform(app: App, p: Pending, recovering: boolean): Promise<boolean> {
  if (p.transport === "acp" || p.backend_key.startsWith("doubao-cli:")) {
    await cleanLocal(app, await recordedProfile(app, p), p);
    return true;
  }
  const credential = await doubaoRunCredential(app, p.user_id, { env: p.app_id ? { DOUBAO_APP_ID: p.app_id } : {} });
  if (!credential) throw new Error("创建会话的人没有授权豆包云端 AI，重新授权后重试清理");
  const da = { appId: credential.appId, secret: "" };
  if (!p.app_id) await update(app, p, "app_id = ?", da.appId);
  if (recovering) {
    const status = await doubaoSessionStatus(app.home, da, p.session_id, credential.token);
    if (status !== null && status !== "idle") return false;
    if (status === null) return true;
  }
  await deleteDoubaoSession(app.home, da, p.session_id, credential.token);
  return true;
}

async function clean(app: App, p: Pending, emit: Emit, recovering: boolean, operation?: () => Promise<void>, profile?: AgentProfile) {
  await (await import("../backends/cloud-tools.ts")).revokeCloud(app, p.session_id);
  const key = sessionKey(app, p);
  if (busy.has(key)) return;
  busy.add(key);
  try {
    // Delay both failures and still-running cloud tasks; the next sweep tries again.
    const claim = await run(app.db, `update session_cleanup set retry_at = ?
      where backend_key = ? and session_id = ? and failed_at is null and attempts = ?`,
      new Date(Date.now() + retryDelay(p.attempts)).toISOString(), p.backend_key, p.session_id, p.attempts);
    if (!claim.changes) return;
    if (p.transport === "acp" && p.profile_id) {
      const configured = profile ?? allProfiles(app.config).find(a => a.id === p.profile_id);
      requirePluginBackend(configured ?? referencedPluginProfiles(new Set([p.profile_id]))[0] ?? {id:p.profile_id});
    }
    if (await accountGone(app, p)) {
      await run(app.db, "delete from session_cleanup where backend_key = ? and session_id = ?", p.backend_key, p.session_id);
      return;
    }
    if (p.transport === "acp" && await networkReason(app, profile ?? await recordedProfile(app, p))) return;
    if (p.transport === "acp") await cleanChildren(app, p, profile ?? await recordedProfile(app, p), emit);
    if (operation) await operation();
    else if (!await perform(app, p, recovering)) return;
    await run(app.db, "delete from session_cleanup where backend_key = ? and session_id = ?", p.backend_key, p.session_id);
    emit({ type: "status", text: `已清理后端会话 ${p.session_id}（${p.profile_id ?? p.transport}${p.app_id ? `，应用 ${p.app_id}` : ""}${recovering ? "，恢复待清理会话" : ""}）` });
  } catch (e) {
    if (e instanceof NetworkUnavailableError || e instanceof PluginBackendUnavailable) return; // Defer without spending the cleanup retry budget.
    const attempts = p.attempts + 1;
    const why = (e as Error).message.slice(0, 160);
    // A backend without session/delete will not gain it by waiting: stop now (it can still be retried by hand).
    if ((e as { unsupportedCleanup?: boolean }).unsupportedCleanup) {
      await update(app, p, "attempts = ?, failed_at = ?, failure_reason = ?", attempts, now(), why);
      emit({ type: "status", text: `后端会话 ${p.session_id}（${p.profile_id ?? p.transport}）不能自动清理，不再重试：${why}` });
    } else if (attempts >= GIVE_UP_AFTER) {
      await update(app, p, "attempts = ?, failed_at = ?, failure_reason = ?", attempts, now(), why);
      emit({ type: "status", text: `后端会话 ${p.session_id}（${p.profile_id ?? p.transport}）清理了 ${attempts} 次都失败，不再重试：${why}` });
    } else {
      await update(app, p, "attempts = ?, retry_at = ?", attempts, new Date(Date.now() + retryDelay(attempts)).toISOString());
      emit({ type: "status", text: `后端会话清理失败，稍后重试（第 ${attempts} 次）：${why}` });
    }
  } finally { busy.delete(key); }
}

export async function failedSessionCleanups(app: App) {
  return all(app.db, `select backend_key as backendKey, session_id as sessionId, transport,
    profile_id as profileId, run_id as runId, attempts, failed_at as failedAt, failure_reason as reason
    from session_cleanup where failed_at is not null order by failed_at desc, backend_key, session_id`);
}

export async function retryFailedSessionCleanup(app: App, backendKey: string, sessionId: string) {
  return !!(await run(app.db, `update session_cleanup set attempts = 0, failed_at = null, failure_reason = null, retry_at = ?
    where backend_key = ? and session_id = ? and failed_at is not null`, now(), backendKey, sessionId)).changes;
}

/**
 * Delegations with a run pending or started within a week: what a delegation's rounds, reviews and second
 * looks name it by. One pass over the week's runs per sweep, built only when some delegation needs it.
 */
async function busyDelegations(app: App) {
  const since = new Date(Date.now() - UNCLAIMED_IDLE_MS).toISOString();
  const busy = new Set<string>();
  for (const r of await all<Record<"id" | "a" | "b" | "c" | "d", string | null>>(app.db,
    `select id, json_extract(input,'$.continueFrom') a, json_extract(input,'$.codeRunId') b, json_extract(input,'$.workId') c,
       json_extract(input,'$.secondLookOf') d from runs where status in ('queued','running') or created_at >= ?`, since))
    for (const id of [r.id, r.a, r.b, r.c, r.d]) if (typeof id === "string") busy.add(id);
  return { busy };
}

/** No run of this delegation (its rounds, reviews and second looks) is pending or started within a week. */
async function codingIdle(app: App, rootId: string, recent: () => Awaited<ReturnType<typeof busyDelegations>> | Promise<Awaited<ReturnType<typeof busyDelegations>>>) {
  const root = await one<{ created_at: string }>(app.db, "select created_at from runs where id = ?", rootId);
  if (!root || root.created_at >= new Date(Date.now() - UNCLAIMED_IDLE_MS).toISOString()) return false;
  return !(await recent()).busy.has(rootId);
}

/**
 * Runs a restart cut off that still hold a kept session. Read the partial index of unconsumed
 * restart markers once per process, after each markRestarted and hourly (another process sharing
 * the library); between those, only the runs found still going are looked at again.
 */
const restartedScan = new WeakMap<App, { at: number; marks: number; pending: Set<string> }>();
const RESTARTED_RESCAN_MS = 60 * 60_000;
async function restartedRuns(app: App) {
  const scan = restartedScan.get(app), marks = restartMarks.get(app) ?? 0;
  const full = !scan || scan.marks !== marks || Date.now() - scan.at >= RESTARTED_RESCAN_MS;
  type Row = { id: string; sid: string; ready: number; status: string };
  const rows = full
    ? await all<Row>(app.db, `select id, json_extract(input,'$.restarted.sessionId') sid, json_extract(input,'$.restarted.ready') ready, status from runs
       where json_extract(input,'$.restarted.sessionId') is not null and json_extract(input,'$.restarted.used') is null`)
    : await seqFlatMap([...scan.pending], async id => {
      const r = await one<{ input: string; status: string }>(app.db, "select input, status from runs where id = ?", id);
      const mark = r && json<{ restarted?: { sessionId?: string; ready?: number; used?: unknown } }>(r.input, {}).restarted;
      return r && mark?.sessionId && mark.used == null ? [{ id, sid: mark.sessionId, ready: mark.ready ?? 0, status: r.status }] : [];
    });
  const going = (r: { status: string }) => r.status === "queued" || r.status === "running";
  restartedScan.set(app, { at: full ? Date.now() : scan!.at, marks, pending: new Set(rows.filter(going).map(r => r.id)) });
  return rows.filter(r => !going(r));
}

/** Release retained sessions once their conversation, task or follow-up no longer needs them. */
async function releaseRetainedSessions(app: App) {
  // A session kept for a run a restart cut off (runs.ts markRestarted) goes back to what it was
  // once the run ended without continuing in it.
  for (const r of await restartedRuns(app)) {
    if (r.ready >= 0) await run(app.db, "update session_cleanup set ready = 1, retry_at = ? where session_id = ? and transport = 'acp' and ready = -1", now(), r.sid);
    await run(app.db, "update runs set input = json_set(input, '$.restarted.used', json('true')) where id = ?", r.id);
  }
  const active = await all<{ id: string; lane: string | null; input: string }>(app.db, "select id,lane,input from runs where status in ('queued','running')");
  const lanes = new Set(active.map(r => r.lane).filter(Boolean));
  const resumeIds = new Set<string>();
  const resumeRuns = new Set<string>();
  for (const r of active) {
    const input = json<Record<string, unknown>>(r.input, {});
    if (typeof input.resumeSessionId === "string") resumeIds.add(input.resumeSessionId);
    if (typeof input.resumeFromRun === "string") resumeRuns.add(input.resumeFromRun);
    // A pending timed wake continues the run that set it (wakes.ts fireWake resumes its session).
    const wakeOf = (input.target as { resumeRunId?: unknown } | undefined)?.resumeRunId;
    if (typeof wakeOf === "string") resumeRuns.add(wakeOf);
  }
  // So does a pending wake on a message, kept as a temporary rule with a wake action.
  for (const r of await all<{ actions: string }>(app.db, "select actions from rules where temporary is not null and enabled = 1")) {
    for (const a of json<{ type?: string; target?: { resumeRunId?: unknown } }[]>(r.actions, [])) {
      if (a.type === "wake" && typeof a.target?.resumeRunId === "string") resumeRuns.add(a.target.resumeRunId);
    }
  }
  const followedRuns = new Set<string>();
  for (const r of await all<{ value: string }>(app.db, "select value from kv where key like 'rule_follow:%'")) {
    const f = json<{ runId?: string; until?: string }>(r.value, {});
    if (f.runId && f.until && f.until > now()) followedRuns.add(f.runId);
  }
  for (const runId of followedRuns) {
    const r = await one<{ output: string }>(app.db, "select output from runs where id = ?", runId);
    const id = r && json<{ sessionId?: string }>(r.output, {}).sessionId;
    if (id) resumeIds.add(id);
  }
  const kept = await all<Pending & { input: string; output: string; status: string; lane: string | null; created_at: string }>(app.db,
    `select s.*,r.input,r.output,r.status,r.lane,r.created_at from session_cleanup s join runs r on r.id=s.run_id
     where s.ready=-1 and r.kind='agent' and r.status not in ('queued','running')`);
  for (const p of kept) {
    if (activeElsewhere(app, p)) continue;
    const input = json<Record<string, unknown>>(p.input, {});
    if ((!input.rule && !input.mention) || input.agentWorkId || input.meeting) continue;
    if (resumeIds.has(p.session_id) || (p.lane && lanes.has(p.lane))) continue;
    const currentId = json<{ sessionId?: string }>(p.output, {}).sessionId;
    if (p.run_id && (resumeRuns.has(p.run_id) || followedRuns.has(p.run_id)) && (!currentId || currentId === p.session_id)) continue;
    // Match recentHandling's follow-up window; an interrupted replacement is swept here too.
    if (input.mention && p.status === "done" && Date.parse(p.created_at) > Date.now() - MENTION_FOLLOW_MS) continue;
    await update(app, p, "ready = 1, retry_at = ?", now());
  }
  // A delegation that was confirmed or discarded will not resume its coder's or its reviewers'
  // sessions: without this they stay in the backend's history for good (every check keeps one).
  // One left open (cancelled, failed, or a result nobody confirmed) lets them go after a week without
  // a run in it, like any other kept session; continuing it later starts a new session.
  const coding = await all<Pending & { rid: string; kind: string; input: string }>(app.db,
    `select s.*, r.id rid, r.kind, r.input from session_cleanup s join runs r on r.id = s.run_id
     where s.ready = -1 and r.status not in ('queued','running')
       and (r.kind in ('code','review') or (r.kind='agent' and json_type(r.input,'$.secondLookOf')='text'))`);
  const over = new Map<string, boolean>();
  let recent: Awaited<ReturnType<typeof busyDelegations>> | undefined;
  const recentOnce = async () => recent ??= await busyDelegations(app);
  for (const p of coding) {
    if (activeElsewhere(app, p) || resumeIds.has(p.session_id)) continue;
    const input = json<{ continueFrom?: string; codeRunId?: string; workId?: string; secondLookOf?: string }>(p.input, {});
    let rootId = p.kind === "code" ? input.continueFrom ?? p.rid : p.kind === "review" ? input.codeRunId : input.workId ?? input.secondLookOf;
    if (!rootId) continue;
    const round = await one<{ input: string }>(app.db, "select input from runs where id = ?", rootId);
    rootId = json<{ continueFrom?: string }>(round?.input ?? "{}", {}).continueFrom ?? rootId;
    if (!over.has(rootId)) {
      const root = await one<{ output: string }>(app.db, "select output from runs where id = ?", rootId);
      const o = json<{ appliedAt?: string; discardedAt?: string }>(root?.output ?? "{}", {});
      over.set(rootId, !root || !!o.appliedAt || !!o.discardedAt || await codingIdle(app, rootId, recentOnce));
    }
    if (over.get(rootId)) await update(app, p, "ready = 1, retry_at = ?", now());
  }
  // A restart can lose the immediate retirement after a conversation switched sessions. Keep
  // every session still attached to a conversation, any person's in it (person-sessions.ts), including
  // one available through /resume; an entry of a deleted conversation or a removed member is not.
  await pruneUnusableSessions(app);
  // conversations.agent_session has no index: read the attached sessions once instead of per kept session.
  const attached = new Set((await all<{ id: string }>(app.db, "select agent_session id from conversations where agent_session is not null")).map(r => r.id));
  const replaced = (await all<Pending>(app.db,
    `select s.* from session_cleanup s join runs r on r.id=s.run_id
     where s.ready=-1 and r.kind='ask' and r.status not in ('queued','running')
       and not exists(select 1 from conversation_sessions cs where cs.agent_session=s.session_id)`)).filter(p => !attached.has(p.session_id));
  for (const p of replaced) {
    if (activeElsewhere(app, p) || resumeIds.has(p.session_id) || (p.run_id && resumeRuns.has(p.run_id))) continue;
    await update(app, p, "ready = 1, retry_at = ?", now());
  }
  // Work handed to agents has no end of its own: its sessions go once nothing ran in it for two days.
  const weekAgo = new Date(Date.now() - RETAIN_IDLE_MS).toISOString();
  const working = new Set(active.map((r) => json<{ agentWorkId?: string }>(r.input, {}).agentWorkId).filter(Boolean));
  const idle = await all<Pending & { input: string }>(app.db,
    `select s.*, r.input from session_cleanup s join runs r on r.id = s.run_id
     where s.ready = -1 and r.kind = 'agent' and r.status not in ('queued','running') and coalesce(r.finished_at, r.created_at) < ?`, weekAgo);
  for (const p of idle) {
    const workId = json<{ agentWorkId?: string }>(p.input, {}).agentWorkId;
    if (!workId || working.has(workId) || activeElsewhere(app, p) || resumeIds.has(p.session_id) || (p.run_id && resumeRuns.has(p.run_id))) continue;
    const last = (await one<{ at: string | null }>(app.db, "select max(coalesce(finished_at, created_at)) at from runs where json_extract(input, '$.agentWorkId') = ?", workId))?.at;
    if (last && last >= weekAgo) continue;
    await update(app, p, "ready = 1, retry_at = ?", now());
  }
  // A long task's supervisor keeps one session (supervisor.ts `state.session`) while the task can
  // still run; a paused, ended or done task, or a turn that broke off before saving it, lets it go.
  const supervising = new Set((await all<{ id: string }>(app.db,
    "select json_extract(state,'$.session.id') id from long_tasks where status in ('draft','active') and json_extract(state,'$.session.id') is not null")).map(r => r.id));
  const supervised = await all<Pending>(app.db, `select s.* from session_cleanup s join runs r on r.id=s.run_id
     where s.ready=-1 and r.kind='supervise' and r.status not in ('queued','running')`);
  for (const p of supervised) {
    if (supervising.has(p.session_id) || activeElsewhere(app, p) || resumeIds.has(p.session_id)) continue;
    await update(app, p, "ready = 1, retry_at = ?", now());
  }
  // Every other kept session (a kind of run without a rule above, a private-chat command, a meeting…)
  // goes after a week without a run in it. The rules above are by what the session is for, not by
  // backend; a later turn that wanted it starts a new session (acp.ts falls back when resume fails).
  const stale = await all<Pending & { lane: string | null }>(app.db,
    `select s.*, r.lane from session_cleanup s join runs r on r.id=s.run_id
     where s.ready=-1 and r.status not in ('queued','running') and coalesce(r.finished_at, r.created_at) < ?
       and r.kind not in ('ask','code','review','supervise')
       and not (r.kind='agent' and (json_extract(r.input,'$.agentWorkId') is not null or json_type(r.input,'$.secondLookOf')='text'))`,
    new Date(Date.now() - UNCLAIMED_IDLE_MS).toISOString());
  for (const p of stale) {
    if (activeElsewhere(app, p) || resumeIds.has(p.session_id) || (p.lane && lanes.has(p.lane))) continue;
    if (p.run_id && (resumeRuns.has(p.run_id) || followedRuns.has(p.run_id))) continue;
    await update(app, p, "ready = 1, retry_at = ?", now());
  }
}

/** Recorded disposable sessions only; a live omem process retains ownership, including pool idle time. */
export async function recoverSessionCleanup(app: App, emit: (runId: string | null, e: AgentEvent) => void) {
  await releaseRetainedSessions(app);
  const pending = await all<Pending & { run_status: string | null; run_output: string | null }>(app.db, `select s.*,r.status run_status,r.output run_output from session_cleanup s left join runs r on r.id = s.run_id
    where s.ready >= 0 and s.failed_at is null and s.retry_at <= ?
    order by s.retry_at limit 100`, now());
  // One queue per backend, side by side: a slow one (a Doubao CLI delete takes a minute or two) must not
  // hold back the others' sub-second archives. Within a backend, one at a time and at most 20 per sweep.
  const queues = new Map<string, Pending[]>();
  for (const p of pending) {
    if (p.transport === "doubao" && ["queued", "running"].includes(p.run_status ?? "")) {
      const turns = json<{ doubaoTurns?: Record<string, CloudTurn> }>(p.run_output, {}).doubaoTurns ?? {};
      if (Object.values(turns).some(t => t.sessionId === p.session_id && !t.done)) continue;
    }
    if (!p.ready && alive(p.owner_pid)) continue;
    const queue = queues.get(p.backend_key) ?? [];
    if (queue.length < 20) queues.set(p.backend_key, [...queue, p]);
  }
  await Promise.all([...queues.values()].map(async (queue) => dbTurn(async () => {
    for (const p of queue) {
      // A local cleanup record may outlive its run after a library is overwritten from another device.
      const runId = p.run_id && await one(app.db, "select id from runs where id = ?", p.run_id) ? p.run_id : null;
      await clean(app, p, e => emit(runId, e), true);
    }
  })));
  // Retained coding/chat sessions can also have disposable helpers after an interrupted turn.
  const retained = await all<Pending>(app.db, `select s.* from session_cleanup s join runs r on r.id=s.run_id
    where s.ready=-1 and s.transport='acp' and r.status not in ('queued','running')`);
  const keys = new Set(retained.map(p => sessionKey(app, p)));
  for (const p of retained) {
    if (activeElsewhere(app, p)) continue;
    // Tried again every sweep (a minute); the run hears of a failure when it starts, changes, or once an hour, and when it clears.
    const key = sessionKey(app, p);
    try {
      await cleanChildren(app, p, await recordedProfile(app, p), e => emit(p.run_id, e));
      if (childFailures.delete(key)) emit(p.run_id, { type: "status", text: `后端子会话清理恢复正常（会话 ${p.session_id}）` });
    } catch (e) {
      const why = (e as Error).message.slice(0, 160), last = childFailures.get(key);
      if (last && last.why === why && Date.now() - last.at < CHILD_FAILURE_REPEAT_MS) continue;
      childFailures.set(key, { why, at: Date.now() });
      emit(p.run_id, { type: "status", text: `后端子会话清理失败，稍后重试：${why}` });
    }
  }
  // A session no longer kept is cleaned up as a whole (clean() says how that went).
  for (const key of childFailures.keys()) if (key.startsWith(`${app.home}:`) && !keys.has(key)) childFailures.delete(key);
}

const workers = new WeakMap<App, { timer: NodeJS.Timeout; pending?: Promise<void> }>();
export function startSessionCleanup(app: App, emit: (runId: string | null, e: AgentEvent) => void) {
  if (workers.has(app)) return;
  const tick = () => {
    if (worker.pending) return;
    worker.pending = dbAfter(() => recoverSessionCleanup(app, emit))
      .catch(e => console.warn("[omem] 恢复后端会话清理失败：", (e as Error).message))
      .finally(() => { worker.pending = undefined; });
  };
  const worker = { timer: setInterval(tick, 60_000).unref(), pending: undefined as Promise<void> | undefined };
  workers.set(app, worker); tick();
}
export async function stopSessionCleanup(app: App) {
  const worker = workers.get(app);
  if (!worker) return;
  clearInterval(worker.timer); workers.delete(app); await worker.pending;
}
