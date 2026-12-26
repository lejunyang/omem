import { seqFilter } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, iterate, one, run, tx, withinTx, dbAfter } from "../../../core/db.ts";
import { audit } from "../../identity/permissions.ts";
import { canResumeLogin } from "../../identity/run-subjects.ts";
import { activeUser, findUser, userName } from "../../../core/users.ts";
import { json, now } from "../../../core/util.ts";
import type { AiPick } from "../backends/choose-ai.ts";

/**
 * A conversation stopped because a command's login was missing or expired (credential-outcome.ts):
 * remembered per holder and credential, and once that login works again (credentials.ts, a finished
 * login or a check that finds it valid) the conversation goes on by itself with an `[授权]` turn, as
 * a Feishu authorization does (auth/connect-wait.ts). The agent does not poll or set wake-ups for it.
 */
type Waiting = { conversationId: string; runId: string; requester: string; at: string };
/** A request older than this is not picked up again: the person has moved on. */
const KEEP_MS = 6 * 3600_000;
const key = (holder: string, kind: string) => `credential_wait:${holder}:${kind}`;

async function waiting(app: App, holder: string, kind: string): Promise<Waiting[]> {
  const list = json<Waiting[]>((await one<{ value: string }>(app.db, "select value from kv where key = ?", key(holder, kind)))?.value, []);
  return list.filter((w) => Date.now() - Date.parse(w.at) < KEEP_MS);
}
async function save(app: App, holder: string, kind: string, list: Waiting[]) {
  if (!list.length) await run(app.db, "delete from kv where key = ?", key(holder, kind));
  else await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key(holder, kind), JSON.stringify(list.slice(-10)));
}

/** Only an actual new request resets this login's automatic continuation. The marker lives on the
 * message, so merging it into a running turn or restarting the service does not reset the limit. */
export async function alreadyResumed(app: App, holder: string, kind: string, runId: string, requester: string) {
  const row = await one<{ input: string }>(app.db, "select input from runs where id=?", runId);
  const thread = row && json<{ conversationId?: string }>(row.input, {}).conversationId;
  if (!thread) return false;
  const marker = key(holder, kind);
  for await (const m of iterate<{ meta: string }>(app.db, "select meta from messages where conversation_id=? and role='user' order by created_at desc, id desc", thread)) {
    const meta = json<Record<string, unknown>>(m.meta, {});
    if ((meta.userId ?? "owner") !== requester || meta.asker || meta.speaker) continue;
    if (meta.credentialResume === marker) return true;
    if (!meta.fromAsk && !meta.situationRoutine && !meta.wake) break;
  }
  return false;
}

/** Remember the run's conversation; false when there is no eligible continuation. */
export async function waitForCredential(app: App, holder: string, kind: string, runId: string, requester: string, replaces?: string) {
  const row = await one<{ input: string }>(app.db, "select input from runs where id=?", runId);
  const conversationId = row && json<{ conversationId?: string }>(row.input, {}).conversationId;
  if (!conversationId || !await canResumeLogin(app, requester, conversationId, runId) || await alreadyResumed(app, holder, kind, runId, requester)) return false;
  const list = (await waiting(app, holder, kind)).filter((w) => w.conversationId !== conversationId);
  await save(app, holder, kind, [...list, { conversationId, runId, requester, at: now() }]);
  // A combined authorization only resumes after all its steps. Preserve unrelated conversations.
  if (replaces && replaces !== kind) {
    const previous = await waiting(app, holder, replaces);
    const remaining = previous.filter(w => w.conversationId !== conversationId || w.requester !== requester);
    if (remaining.length !== previous.length) await save(app, holder, replaces, remaining);
  }
  return true;
}

export async function credentialWaits(app: App, holder: string, kind: string) {
  return waiting(app, holder, kind);
}
export function clearCredentialWaits(app: App, holder: string, kind: string) {
  return save(app, holder, kind, []);
}

/** Operator stop: a cancelled turn must not wake up when a shared login next becomes ready. */
export async function cancelCredentialWaits(app: App, runId: string) {
  return tx(app.db, async () => {
    let removed = 0;
    for (const { key, value } of await all<{ key: string; value: string }>(app.db, "select key,value from kv where key >= 'credential_wait:' and key < 'credential_wait;' and value like ?", `%${runId}%`)) {
      const list = JSON.parse(value) as Waiting[];
      const keep = list.filter(w => w.runId !== runId);
      if (keep.length === list.length) continue;
      if (keep.length) await run(app.db, "update kv set value=? where key=?", JSON.stringify(keep), key);
      else await run(app.db, "delete from kv where key=?", key);
      removed += list.length - keep.length;
    }
    if (removed) await audit(app, "owner", "credentials.cancel-wait", runId, { removed });
    return removed;
  });
}

// A command still waiting on its lender should finish in place, not enqueue a new conversation turn.
const readyListeners = new WeakMap<App, Map<string, Set<() => unknown>>>();
export async function waitUntilCredentialReady(app: App, holder: string, kind: string, ready: () => boolean | Promise<boolean>, signal: AbortSignal) {
  if (signal.aborted) return false;
  const listeners = readyListeners.get(app) ?? new Map<string, Set<() => void>>();
  readyListeners.set(app, listeners);
  const id = key(holder, kind), waiting = listeners.get(id) ?? new Set<() => void>();
  listeners.set(id, waiting);
  return new Promise<boolean>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      // A late result after cancellation must not remove a newer wait for the same login.
      if (waiting.delete(wake) && !waiting.size) listeners.delete(id);
    };
    const abort = () => { cleanup(); resolve(false); };
    const wake = async () => {
      try {
        if (await ready()) { cleanup(); resolve(!signal.aborted); }
      } catch (error) {
        // Fail this check only. Other borrowers can still use the same login.
        cleanup();
        reject(error);
      }
    };
    // Both login and cancellation can arrive while the first check is still in flight.
    waiting.add(wake);
    signal.addEventListener("abort", abort, { once: true });
    void wake();
  });
}

/** The login works again: every conversation waiting on it goes on. */
export async function credentialReady(app: App, holder: string, kind: string, name: string, continuation?: string) {
  for (const wake of readyListeners.get(app)?.get(key(holder, kind)) ?? []) await wake();
  const list = await waiting(app, holder, kind);
  if (!list.length) return 0;
  await save(app, holder, kind, []);
  const canResume = (w: Waiting) => canResumeLogin(app, w.requester, w.conversationId, w.runId);
  const eligible = await seqFilter(list, canResume);
  for (const w of eligible) {
    void import("../session/inbox.ts")
      .then(({ receive }) => dbAfter(async () => {
        if (!await canResume(w) || await alreadyResumed(app, holder, kind, w.runId, w.requester)) return;
        return receive(app, { conversationId: w.conversationId, text: continuation ?? `[授权] ${await userName(app, holder)}已完成${name}登录。接着做刚才因为没登录没做成的事，做完照常回复。`, userId: w.requester, fromAsk: true, meta: { credentialResume: key(holder, kind) } });
      }))
      .catch((e) => console.warn(`[omem] ${name}登录后接着做没有开始：${(e as Error).message}`));
  }
  return eligible.length;
}

/** An AI login is needed before any model work. The original run, with all of its inputs, can resume. */
export type AiLoginWait = {
  userId: string;
  backend: string;
  name: string;
  pick: AiPick;
  deadline: string;
  ready?: boolean;
  threadId?: string;
  replyTo?: string;
  inThread?: boolean;
};

export async function aiLoginWait(app: App, runId: string | null): Promise<AiLoginWait | undefined> {
  if (!runId) return;
  const value = (await one<{ value: string | null }>(app.db, "select json_extract(input, '$.aiLoginWait') value from runs where id = ?", runId))?.value;
  return value ? json<AiLoginWait | undefined>(value, undefined) : undefined;
}

export async function waitForBackendLogin(app: App, runId: string, wait: AiLoginWait) {
  await run(app.db, "update runs set input = json_set(input, '$.aiLoginWait', json(?)) where id = ? and status = 'running'", JSON.stringify(wait), runId);
}

/** Called only after the provider login and any plugin provisioning have succeeded. */
export async function backendLoginReady(app: App, userId: string, backend: string) {
  await withinTx(app.db, async () => {
    if (!activeUser(await findUser(app, userId))) return;
    await run(app.db, `update runs set input = json_set(input, '$.aiLoginWait.ready', json('true')),
    not_before = case when status = 'queued' then null else not_before end
    where (user_id = ? or user_id is null) and status in ('queued','running')
      and json_extract(input, '$.aiLoginWait.userId') = ?
      and json_extract(input, '$.aiLoginWait.backend') = ?
      and json_extract(input, '$.aiLoginWait.deadline') > ?`, userId, userId, backend, now());
  });
}
