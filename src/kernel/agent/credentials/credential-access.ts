import { seqFilter, seqFind } from "../../../core/seq.ts";
import type { DescribedOperation } from "../commands/operation-facts.ts";
import type { Entry } from "./process.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, dbTurn } from "../../../core/db.ts";
import { now } from "../../../core/util.ts";
import { OWNER, userName } from "../../../core/users.ts";
import { audit } from "../../identity/permissions.ts";
import { addRunEvent } from "../run/runs.ts";
import { credentialMethods, type CredentialMethod } from "./credential-registry.ts";
import { pluginLogins, precheckCredential } from "./credential-hooks.ts";
import { availableLogin, checkCredential, credentialHold, usableCredential } from "./credentials.ts";

const retryDeniedAfter = 5 * 60_000;
const cutoff = (dynamic = false) => new Date(Date.now() - (dynamic ? retryDeniedAfter : 30 * 86400_000)).toISOString();
const shares = `(json_extract(h.sharing,'$.scope')='all' or
  (json_extract(h.sharing,'$.scope')='members' and exists(select 1 from json_each(h.sharing,'$.members') where value=?)))`;

export function applicationUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 2000 || !URL.canParse(value)) return null;
  const url = new URL(value);
  return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? value : null;
}

export async function recordAccess(app: App, kind: string, resource: string, user: string, allowed: boolean, source: string, applyUrl?: string) {
  const at = now(), url = allowed ? null : applicationUrl(applyUrl);
  await run(app.db, `insert into credential_access(kind,resource,user_id,allowed,observed_at,source,apply_url,apply_at)
    values(?,?,?,?,?,?,?,?) on conflict(kind,resource,user_id) do update set allowed=excluded.allowed,
    observed_at=excluded.observed_at,source=excluded.source,apply_url=coalesce(excluded.apply_url,apply_url),
    apply_at=coalesce(excluded.apply_at,apply_at)`, kind, resource, user, +allowed, at, source, url, url ? at : null);
}

async function visibleRecords(app: App, readers: readonly string[], resource: string, kind?: string) {
  const visible = readers.map(() => `(?=? or a.user_id=? or ${shares})`).join(" and ") || "1=0";
  return all<{ kind: string; name: string; allowed: number; observed_at: string; apply_at: string | null; apply_url: string | null }>(app.db,
    `select a.kind,u.name,a.allowed,a.observed_at,a.apply_url,a.apply_at from credential_access a
     join users u on u.id=a.user_id left join credential_holds h on h.user_id=a.user_id and h.kind=a.kind
     where a.resource=? and a.observed_at>? ${kind ? "and a.kind=?" : ""}
     and u.disabled_at is null and u.status='active' and u.kind='person'
     and ${visible} order by a.observed_at desc,a.kind,a.user_id`,
    resource, cutoff(), ...(kind ? [kind] : []), ...readers.flatMap(user => [user, OWNER, user, user]));
}

export async function knownAccess(app: App, kind: string, resource: string, user: string, dynamic = false) {
  const since = cutoff(dynamic);
  return one<{ allowed: number; apply_url: string | null }>(app.db,
    "select allowed,case when apply_at>? then apply_url end as apply_url from credential_access where kind=? and resource=? and user_id=? and observed_at>?",
    since, kind, resource, user, since);
}

async function sharedHolders(app: App, requester: string, kind: string, limit?: number) {
  return all<{ id: string }>(app.db, `select u.id from credential_holds h join users u on u.id=h.user_id
    where ${shares} and h.kind=? and (h.state='logged-in' or (h.user_id=? and h.state='none'))
    and (h.expires_at is null or h.expires_at>?) and h.user_id<>?
    and u.disabled_at is null and u.status='active' and u.kind='person'
    order by (u.id=?) desc,coalesce(h.last_used_at,'') desc,u.id${limit === undefined ? "" : " limit ?"}`,
    requester, kind, OWNER, Date.now(), requester, OWNER, ...(limit === undefined ? [] : [limit]));
}

export async function selectReadLogin(app: App, requester: string, kind: string, holders?: { id: string }[]) {
  if (await usableCredential(app, requester, kind)) return requester;
  if (app.config.credentials.lending === "auto")
    return (await seqFind(holders ?? await sharedHolders(app, requester, kind), u => availableLogin(app, u.id, kind)))?.id;
}

/** Whether the borrower may read with this holder's login, and it works now: their own, or one lent to them. */
export async function lentLogin(app: App, borrower: string, holder: string, kind: string) {
  if (!await usableCredential(app, holder, kind)) return false;
  return holder === borrower || app.config.credentials.lending === "auto" && (await sharedHolders(app, borrower, kind)).some(u => u.id === holder);
}

/** `ctx.credential` for a plugin's read with a named person's login (a team subscription's): null for one that is not lent or not usable. */
export async function borrowedLogins(app: App, borrower: string, holder: string, plugin: string) {
  const lent = new Set((await seqFilter(credentialMethods(), async (m) => m.plugin === plugin && await lentLogin(app, borrower, holder, m.kind))).map((m) => m.kind));
  const logins = await pluginLogins(app, holder, plugin);
  // In use: its holder keeps hearing before it expires (credentials.ts idleHold).
  const used = async (kind: string) => { await run(app.db, "update credential_holds set last_used_at=? where user_id=? and kind=?", now(), holder, kind); };
  return (id: string) => {
    const kind = `${plugin}:${id}`, login = lent.has(kind) ? logins(id) : null;
    if (login) void dbTurn(() => used(kind)).catch((e) => console.warn(`[omem] 没有记下 ${kind} 用过：${(e as Error).message}`));
    return login;
  };
}

/** Includes private holders and known readers without a login; execution filters them by lending mode. */
export async function lendingHolders(app: App, requester: string, kind: string, resource: string, dynamic = false) {
  return all<{ id: string }>(app.db, `select u.id from users u
    left join credential_holds h on h.user_id=u.id and h.kind=?
    left join credential_access a on a.kind=? and a.resource=? and a.user_id=u.id and a.observed_at>?
    where u.id<>? and u.disabled_at is null and u.status='active' and u.kind='person'
      and coalesce(a.allowed,1)=1 and (h.kind is not null or a.allowed=1)
    order by coalesce(a.allowed,0) desc,(u.id=?) desc,coalesce(h.last_used_at,'') desc,u.id`, kind, kind, resource, cutoff(dynamic), requester, OWNER);
}

const refreshes = new WeakMap<App, Map<string, Promise<void>>>();

/** A cached refusal is a routing hint. Only an explicit precheck can reverse it here.
 * Loan execution still needs its own verification of the exact command. */
export async function recheckDenied(app: App, requester: string, runId: string, method: CredentialMethod,
  resource: string, holder: string, promptedAt: number, eligible: () => boolean | Promise<boolean>, command?: { name: string; args: readonly string[] }) {
  const { kind } = method;
  if (!method.precheck || !await eligible()) return;
  const denial = await one<{ observed_at: string }>(app.db,
    "select observed_at from credential_access where kind=? and resource=? and user_id=? and allowed=0", kind, resource, holder);
  if (!denial || Date.parse(denial.observed_at) >= Math.max(promptedAt, Date.now() - retryDeniedAfter)) return;
  const pending = refreshes.get(app) ?? new Map<string, Promise<void>>();
  refreshes.set(app, pending);
  const key = JSON.stringify([requester, holder, kind, resource]);
  const current = pending.get(key);
  if (current) return current;
  const task = dbTurn(async () => {
    if (!await availableLogin(app, holder, kind) && (await credentialHold(app, holder, kind)).state === "expired" && method.check)
      await checkCredential(app, holder, kind, { remind: false, timeoutMs: 5000 });
    if (!await eligible() || !await availableLogin(app, holder, kind)) return;
    await checkAccess(app, requester, runId, method, holder, holder, resource, command, denial.observed_at);
  });
  pending.set(key, task);
  try { await task; } finally { pending.delete(key); }
}

export async function checkAccess(app: App, requester: string, runId: string | null, method: CredentialMethod,
  holder: string, target: string, resource: string, command?: { name: string; args: readonly string[] }, deniedAt?: string, dynamic = false) {
  const detail = { holder, target, resource, runId };
  await audit(app, requester, "credentials.precheck", method.kind, detail);
  if (runId) await addRunEvent(app, runId, "status", { text: `使用${await userName(app, holder)}的${method.name}预检${resource}，查询对象为${await userName(app, target)}。`, ...detail });
  try {
    const result = await precheckCredential(app, holder, method, resource, target, command);
    if (deniedAt && !await one(app.db, "select 1 from credential_access where kind=? and resource=? and user_id=? and allowed=0 and observed_at=?",
      method.kind, resource, target, deniedAt)) return;
    if (command && result.allowed === true) {
      // A denial received during this check takes precedence over the in-flight confirmation.
      if (result.verifiedRead !== true || !deniedAt && (await knownAccess(app, method.kind, resource, target, dynamic))?.allowed === 0) return;
    }
    if (typeof result.allowed === "boolean") await recordAccess(app, method.kind, resource, target, result.allowed, "precheck", result.applyUrl);
    return result;
  } catch { /* A failed or cancelled check leaves access unknown. */ }
}

/** The checker must already be entitled to use this login. A saved grant is not proof for this call. */
export async function dynamicReadPermission(app: App, entry: Entry, operation: DescribedOperation | null | undefined,
  { requester, runId, holder, checker = holder, args }: { requester: string; runId: string | null; holder: string; checker?: string; args: readonly string[] }) {
  if (!operation?.dynamic || operation.effect !== "read" || !operation.resource) return "unknown";
  const { method, command } = entry, resource = operation.resource;
  if ((await knownAccess(app, method.kind, resource, holder, true))?.allowed === 0) return "denied";
  if (!method.precheck || method.signal.aborted || !await availableLogin(app, checker, method.kind)) return "unknown";
  const result = await checkAccess(app, requester, runId, method, checker, holder, resource, { name: command.name, args: [...args] }, undefined, true);
  return result?.allowed === true && result.verifiedRead === true && !method.signal.aborted ? "granted" : result?.allowed === false ? "denied" : "unknown";
}

/** Before asking, use only an already available/shared checker, never an unshared candidate's login. */
export async function holderCanRead(ctx: { app: App; runId: string; userId: string; operation?: DescribedOperation | null },
  entry: Entry, args: string[], resource: string, holder: string, budget: { left: number }) {
  const { app, runId, userId: requester } = ctx, { method } = entry, { kind } = method;
  const dynamic = ctx.operation?.dynamic;
  const known = (await knownAccess(app, kind, resource, holder, dynamic))?.allowed;
  if (known === 0 || !dynamic && known === 1) return known === 1;
  for (const checker of new Set([...(dynamic ? [holder] : []), requester, OWNER])) {
    if (!dynamic && checker === holder || !await availableLogin(app, checker, kind)) continue;
    const share = (await credentialHold(app, checker, kind)).sharing;
    if (checker !== requester && !(share.scope === "all" || share.scope === "members" && share.members.includes(requester))) continue;
    if (budget.left-- <= 0) return false;
    if (dynamic) {
      const result = await dynamicReadPermission(app, entry, ctx.operation, { requester, runId, checker, holder, args });
      if (result !== "unknown") return result === "granted";
    } else {
      const result = await checkAccess(app, requester, runId, method, checker, holder, resource);
      if (typeof result?.allowed === "boolean") return result.allowed;
    }
  }
  return false;
}

export async function whoCan(app: App, userId: string | readonly string[], runId: string | null, resource: string, kind?: string) {
  const readers = typeof userId === "string" ? [userId] : userId;
  let rows = await visibleRecords(app, readers, resource, kind);
  // A joint lookup is limited to existing records. It cannot initiate a check using either person's login.
  if (!rows.length && readers.length === 1) {
    const [requester] = readers;
    const jobs: { method: CredentialMethod; target: string }[] = [];
    for (const method of credentialMethods()) {
      if (!method.precheck || kind && kind !== method.kind) continue;
      for (const candidate of await sharedHolders(app, requester, method.kind, 5 - jobs.length)) jobs.push({ method, target: candidate.id });
      if (jobs.length === 5) break;
    }
    async function worker() {
      for (let job; (job = jobs.shift());) {
        const { method, target } = job;
        const holders = await sharedHolders(app, requester, method.kind, 5);
        if (!holders.some(user => user.id === target)) continue;
        const holder = await selectReadLogin(app, requester, method.kind, holders);
        if (!holder) continue;
        await checkAccess(app, requester, runId, method, holder, target, resource);
      }
    }
    await Promise.all([dbTurn(() => worker()), dbTurn(() => worker())]);
    rows = await visibleRecords(app, readers, resource, kind);
  }
  const people = (allowed: number) => rows.filter(row => row.allowed === allowed)
    .map(row => ({ kind: row.kind, name: row.name, observedAt: row.observed_at }));
  const latestLink = rows.filter(row => row.apply_at && row.apply_at > cutoff()).sort((a,b) => b.apply_at!.localeCompare(a.apply_at!))[0];
  return { resource, allowed: people(1), denied: people(0), applyUrl: latestLink?.apply_url ?? null };
}

export async function recentApplicationUrl(app: App, kind: string, resource: string) {
  return (await one<{apply_url: string}>(app.db, `select apply_url from credential_access where kind=? and resource=?
    and apply_at>? order by apply_at desc limit 1`, kind, resource, cutoff()))?.apply_url;
}
