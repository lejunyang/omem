import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { seqFlatMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { one, run } from "../../../../core/db.ts";
import { HttpError, json, untilAbort } from "../../../../core/util.ts";
import { memberAccessProfile } from "../../../identity/capabilities.ts";
import { credentialMethod, credentialMethods, type CredentialMethod } from "../credential-registry.ts";
import { canStartLogin, credentialContext, credentialHold, credentialLoginPending, modelLoginLifetime, pendingBrowserAttempt, timed, usableCredential, type PreparedLogin } from "../credentials.ts";

// Reserved names cannot be ordinary, shared, borrowed or copied profile directories.
export const loginProfile = /^@[a-z][a-z0-9]{1,23}:[a-z][a-z0-9-]{0,31}$/;
const key = (id: string, kind: string) => "browser_login:" + JSON.stringify([id, kind]);
type Grant = { id: string; origin: string; subject: string; at: number; expiresAt?: number };
export type BrowserRequest = {
  id: string; target?: string; runId?: string; until: number; approving: boolean;
  preparing?: Promise<PreparedLogin | null | undefined>;
  shorten(until: number): void;
  signal: AbortSignal;
  joining?: ReturnType<typeof pendingBrowserAttempt>;
  finish(result: "allowed" | "denied" | "expired" | "failed" | "cancelled"): Promise<void>;
  result: Promise<boolean>;
};
const requests = new WeakMap<App, Map<string, BrowserRequest>>();
export function browserRequests(app: App) {
  let pending = requests.get(app);
  if (!pending) requests.set(app, pending = new Map());
  return pending;
}
export const requestKey = key;
export async function cancelBrowserRequest(app: App, id: string, kind: string) {
  await requests.get(app)?.get(key(id, kind))?.finish("cancelled");
}
export async function eligible(app: App, id: string, m: CredentialMethod) {
  if (!m.provides.browser || !loginProfile.test("@" + m.kind) || m.signal.aborted) return false;
  const access = await memberAccessProfile(app, id);
  return access.memberCredentials && access.preset !== "owner" && await canStartLogin(app, id, m);
}

const lifetimes = new WeakMap<App, Map<string, AbortController>>();
function lifetime(app: App, id: string, m: CredentialMethod) {
  let active = lifetimes.get(app);
  if (!active) lifetimes.set(app, active = new Map());
  const k = key(id, m.kind);
  const ctrl = active.get(k) ?? new AbortController();
  if (!active.has(k)) {
    active.set(k, ctrl);
    const recheck = async (member: string) => {
      if (member === id && !await eligible(app, id, m)) await forgetBrowserLogin(app, id, m.kind);
    };
    app.events.on("member-access", recheck);
    const signal = AbortSignal.any([ctrl.signal, m.signal, modelLoginLifetime(app, id, m.kind)]);
    signal.addEventListener("abort", () => {
      app.events.off("member-access", recheck);
      if (active.get(k) === ctrl) active.delete(k);
      ctrl.abort();
    }, { once: true });
  }
  return ctrl.signal;
}

export async function forgetBrowserLogin(app: App, id: string, kind: string) {
  const k = key(id, kind);
  lifetimes.get(app)?.get(k)?.abort();
  await run(app.db, "delete from kv where key=?", k);
}

async function grant(app: App, id: string, m: CredentialMethod) {
  const row = await one<{ value: string }>(app.db, "select value from kv where key=?", key(id, m.kind));
  const saved = json<Grant | null>(row?.value, null);
  if (!saved) return;
  if (saved.origin === m.provides.browser?.origin && saved.subject && saved.id &&
      (saved.expiresAt ?? Infinity) > Date.now() && !credentialLoginPending(app, id, m.kind) && await usableCredential(app, id, m.kind)) return saved;
  await forgetBrowserLogin(app, id, m.kind);
}

export async function browserLoginView(app: App, id: string, m: CredentialMethod) {
  if (!await eligible(app, id, m)) return;
  const pending = requests.get(app)?.get(key(id, m.kind));
  const enabled = !!await grant(app, id, m);
  return { profile: "@" + m.kind, origin: m.provides.browser!.origin, enabled,
    ...(pending && { request: { id: pending.id, target: pending.target, until: pending.until, approving: pending.approving } }) };
}
export async function browserProfilesFor(app: App, member: string) {
  return seqFlatMap(credentialMethods(), async m => {
    const view = await browserLoginView(app, member, m);
    return view ? [{ profile: view.profile, name: m.name, enabled: view.enabled }] : [];
  });
}

const expiry = z.number().int().positive().optional();
const sessionSchema = z.object({
  subject: z.string().trim().min(1).max(512), expiresAt: expiry,
  cookies: z.array(z.object({
    name: z.string().regex(/^[a-zA-Z0-9!#$%&'*+.^_\x60|~-]{1,256}$/),
    value: z.string().max(4096).regex(/^[\x21-\x7e]*$/).refine(v => !v.includes(";")),
    path: z.string().max(1024).regex(/^\/[^\x00-\x1f;]*$/).default("/"),
    sameSite: z.enum(["None", "Lax", "Strict"]).optional(), expiresAt: expiry,
  }).strict()).min(1).max(64),
}).strict();
const unavailable = () => new HttpError(409, "浏览器授权已失效，请重新申请");
export async function validatedSession(app: App, id: string, m: CredentialMethod, cancel: AbortSignal) {
  const provider = m.provides.browser;
  if (!provider || !await eligible(app, id, m) || cancel.aborted) throw unavailable();
  if (credentialLoginPending(app, id, m.kind) || !await usableCredential(app, id, m.kind)) return null;
  try {
    const data = await timed(m, 30_000, async timeout => {
      const signal = AbortSignal.any([cancel, timeout, modelLoginLifetime(app, id, m.kind)]);
      return untilAbort(signal, async () => provider.session(await credentialContext(app, id, m, signal, "check")));
    });
    if (data === null) return null;
    const { subject, cookies, expiresAt } = sessionSchema.parse(data);
    const current = cookies.filter(c => (c.expiresAt ?? Infinity) > Date.now());
    if (!current.length || (expiresAt ?? Infinity) <= Date.now()) return null;
    return { subject: createHash("sha256").update(subject).digest("hex"), cookies: current, expiresAt };
  } catch {
    // Plugin errors and schema diagnostics can contain login material.
    throw new HttpError(502, "没能验证浏览器登录，请稍后重试");
  }
}

export async function enableBrowserLogin(app: App, id: string, m: CredentialMethod,
    session: NonNullable<Awaited<ReturnType<typeof validatedSession>>>, signal: AbortSignal) {
  if (signal.aborted || !await eligible(app, id, m) || credentialLoginPending(app, id, m.kind) || !await usableCredential(app, id, m.kind)) throw unavailable();
  const origin = m.provides.browser!.origin;
  const saved: Grant = { id: randomUUID(), origin, subject: session.subject, at: Date.now(), expiresAt: session.expiresAt };
  await forgetBrowserLogin(app, id, m.kind);
  if (signal.aborted || m.signal.aborted) throw unavailable();
  await run(app.db, "insert into kv(key,value) values(?,?)", key(id, m.kind), JSON.stringify(saved));
  if (signal.aborted || m.signal.aborted) {
    await run(app.db, "delete from kv where key=? and value=?", key(id, m.kind), JSON.stringify(saved));
    throw unavailable();
  }
  lifetime(app, id, m);
}

export type BrowserLease = { signal: AbortSignal; valid(): Promise<boolean> };
export async function leaseBrowserLogin(app: App, id: string, profile: string, stop?: AbortSignal, opening = stop) {
  const m = credentialMethod(profile.slice(1));
  if (!m || !loginProfile.test(profile) || !await eligible(app, id, m)) throw unavailable();
  const saved = await grant(app, id, m);
  if (!saved) throw unavailable();
  const base = lifetime(app, id, m);
  const active = stop ? AbortSignal.any([base, stop]) : base;
  const session = await validatedSession(app, id, m, opening ? AbortSignal.any([active, opening]) : active);
  if (active.aborted || opening?.aborted || (await grant(app, id, m))?.id !== saved.id || !await eligible(app, id, m)) throw unavailable();
  if (!session || session.subject !== saved.subject) {
    await forgetBrowserLogin(app, id, m.kind);
    throw unavailable();
  }
  const until = Math.min(saved.expiresAt ?? Infinity, session.expiresAt ?? Infinity,
    (await credentialHold(app, id, m.kind)).expiresAt ?? Infinity, Date.now() + 24 * 3600_000);
  const signal = AbortSignal.any([active, AbortSignal.timeout(Math.max(0, until - Date.now()))]);
  const valid = async () => !signal.aborted && await eligible(app, id, m) && (await grant(app, id, m))?.id === saved.id && !signal.aborted;
  if (!await valid()) throw unavailable();
  return { lease: { signal, valid }, origin: saved.origin, cookies: session.cookies };
}
