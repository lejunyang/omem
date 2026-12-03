import type { App } from "../core/app.ts";
import { one, run } from "../core/db.ts";
import { activeUser, findUser, userName } from "../core/users.ts";
import { json, now } from "../core/util.ts";
import type { AiPick } from "./choose-ai.ts";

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

function waiting(app: App, holder: string, kind: string): Waiting[] {
  const list = json<Waiting[]>(one<{ value: string }>(app.db, "select value from kv where key = ?", key(holder, kind))?.value, []);
  return list.filter((w) => Date.now() - Date.parse(w.at) < KEEP_MS);
}
function save(app: App, holder: string, kind: string, list: Waiting[]) {
  if (!list.length) run(app.db, "delete from kv where key = ?", key(holder, kind));
  else run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key(holder, kind), JSON.stringify(list.slice(-10)));
}

/** Remember the run's conversation; false when the run has none (a rule or a schedule: nothing to go on with). */
export function waitForCredential(app: App, holder: string, kind: string, runId: string, requester: string) {
  const conversationId = one<{ c: string | null }>(app.db, "select json_extract(input, '$.conversationId') c from runs where id = ?", runId)?.c;
  if (!conversationId) return false;
  const list = waiting(app, holder, kind).filter((w) => w.conversationId !== conversationId);
  save(app, holder, kind, [...list, { conversationId, runId, requester, at: now() }]);
  return true;
}

export function credentialWaits(app: App, holder: string, kind: string) {
  return waiting(app, holder, kind);
}

// A command still waiting on its lender should finish in place, not enqueue a new conversation turn.
const readyListeners = new WeakMap<App, Map<string, Set<() => void>>>();
export function waitUntilCredentialReady(app: App, holder: string, kind: string, ready: () => boolean, signal: AbortSignal) {
  if (signal.aborted || ready()) return Promise.resolve(!signal.aborted);
  const listeners = readyListeners.get(app) ?? new Map<string, Set<() => void>>();
  readyListeners.set(app, listeners);
  const id = key(holder, kind), waiting = listeners.get(id) ?? new Set<() => void>();
  listeners.set(id, waiting);
  return new Promise<boolean>(resolve => {
    const finish = (ok: boolean) => {
      signal.removeEventListener("abort", abort);
      waiting.delete(wake);
      if (!waiting.size) listeners.delete(id);
      resolve(ok);
    };
    const abort = () => finish(false);
    const wake = () => { if (ready()) finish(true); };
    waiting.add(wake);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** The login works again: every conversation waiting on it goes on. */
export function credentialReady(app: App, holder: string, kind: string, name: string) {
  for (const wake of readyListeners.get(app)?.get(key(holder, kind)) ?? []) wake();
  const list = waiting(app, holder, kind);
  if (!list.length) return 0;
  save(app, holder, kind, []);
  for (const w of list) {
    if (!activeUser(findUser(app, w.requester))) continue;
    void import("./inbox.ts")
      .then(({ receive }) => receive(app, { conversationId: w.conversationId, text: `[授权] ${userName(app, holder)}已完成${name}登录。接着做刚才因为没登录没做成的事，做完照常回复。`, userId: w.requester, fromAsk: true }))
      .catch((e) => console.warn(`[omem] ${name}登录后接着做没有开始：${(e as Error).message}`));
  }
  return list.length;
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

export function aiLoginWait(app: App, runId: string | null): AiLoginWait | undefined {
  if (!runId) return;
  const value = one<{ value: string | null }>(app.db, "select json_extract(input, '$.aiLoginWait') value from runs where id = ?", runId)?.value;
  return value ? json<AiLoginWait | undefined>(value, undefined) : undefined;
}

export function waitForBackendLogin(app: App, runId: string, wait: AiLoginWait) {
  run(app.db, "update runs set input = json_set(input, '$.aiLoginWait', json(?)) where id = ? and status = 'running'", JSON.stringify(wait), runId);
}

/** Called only after the provider login and any plugin provisioning have succeeded. */
export function backendLoginReady(app: App, userId: string, backend: string) {
  if (!activeUser(findUser(app, userId))) return;
  run(app.db, `update runs set input = json_set(input, '$.aiLoginWait.ready', json('true')),
    not_before = case when status = 'queued' then null else not_before end
    where (user_id = ? or user_id is null) and status in ('queued','running')
      and json_extract(input, '$.aiLoginWait.userId') = ?
      and json_extract(input, '$.aiLoginWait.backend') = ?
      and json_extract(input, '$.aiLoginWait.deadline') > ?`, userId, userId, backend, now());
}
