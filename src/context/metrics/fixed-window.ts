import { createHash } from "node:crypto";
import { z } from "zod";
import type { CallContext } from "../../../packages/plugin-sdk/server.ts";
import type { App } from "../../core/app.ts";
import { one, run, setKv, withinTx } from "../../core/db.ts";
import { canWrite } from "../../core/users.ts";
import { json, stableJson } from "../../core/util.ts";
import { apiBaseOf, loginProvider, offeredConnectors } from "../../kernel/identity/connections/providers.ts";
import { findConnection } from "../../kernel/identity/vault.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { nodeId } from "../../kernel/peers/peers.ts";
import { metricProviders } from "../../kernel/modules/plugins/hooks/process-hooks.ts";
import { projectWindow, type FixedWindowLease, type Projection } from "./window-policy.ts";
import type { Metric, MetricSchedule } from "./metrics.ts";

// One bounded local shadow receipt per metric. Not a metric_point, event, notification, or transferable cursor.
type Entry = NonNullable<ReturnType<typeof metricProviders.get>>;
export const PERIOD: Record<Exclude<MetricSchedule, "none">, number> = { hourly: 3600_000, daily: 86400_000, weekly: 7 * 86400_000 };
const RETRY_MS = 10 * 60_000;
const MAX_WINDOW = 2;
const MONDAY = 4 * 86400_000; // weekly windows are Monday 00:00 UTC, not Thursday's Unix epoch
type Window = { from: string; to: string };
type Status = "running" | "complete" | "partial" | "missing" | "stale" | "invalid" | "failed" | "blocked";
type BlockReason = "provider-unavailable" | "source-version" | "authorization" | "connection";
type Attempt = { at: string; window: Window; status: Status; revision?: number; reason?: BlockReason };
const dims = z.record(z.string().min(1).max(40), z.string().max(120)).refine(x => Object.keys(x).length <= 8);
const sample = z.strictObject({ value: z.number().finite(), dims: dims.optional(), sampleCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() });
const rev = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const resultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("complete"), revision: rev, coveredFrom: z.iso.datetime({ offset: true }), coveredThrough: z.iso.datetime({ offset: true }),
    dataAt: z.iso.datetime({ offset: true }), samples: z.array(sample).min(1).max(120) }),
  z.strictObject({ status: z.literal("partial"), revision: rev }),
  z.strictObject({ status: z.literal("missing"), revision: rev }),
]);
type Snapshot = Window & { revision: number; dataAt: string; samples: z.infer<typeof sample>[] };
type State = {
  binding: string;
  attempt?: Attempt;
  coveredFrom?: string;
  coveredThrough?: string;
  lastSuccessAt?: string;
  snapshots: Snapshot[];
  projection?: Projection;
};
const key = (id: string) => "metric-fixed-window:v1:" + id;
const receiptKey = (id: string, lease?: FixedWindowLease) => lease ? "metric-round-window:v1:" + lease.slot : key(id);
const iso = (at: number) => new Date(at).toISOString();
const configured = (m: Metric) => m.status === "active" && m.schedule !== "none";

/** Local connection metadata only. Do not decrypt the token or return this fingerprint to an API caller. */
export function fixedConnectionBinding(app: App, user: string | undefined, connector: string | undefined) {
  if (!connector) return undefined; // older providers do not declare one
  if (!user || !can(app, user, "connector.use") || !offeredConnectors(app).includes(connector)) return null;
  const p = loginProvider(connector), c = findConnection(app, user, connector);
  const base = p && apiBaseOf(app, p);
  if (!base || c?.status !== "active" || (p?.credentialBinding && !p.credentialBinding(app, c.accountId))) return null;
  return createHash("sha256").update(stableJson([connector, base, c.id, c.accountId, c.updatedAt])).digest("hex");
}
function binding(app: App, m: Metric, entry: Entry) {
  return createHash("sha256").update(stableJson([
    nodeId(app), app.home, m.id, m.providerId, m.spaceId, m.providerUserId, m.providerQuery, m.schedule,
    m.unit, m.source, m.fixedWindowVersion, entry.def.fixedWindow?.sourceVersion,
    ...(entry.def.fixedWindow?.connection ? [fixedConnectionBinding(app, m.providerUserId, entry.def.fixedWindow.connection)] : []),
  ])).digest("hex");
}
function stored(app: App, id: string, lease?: FixedWindowLease) {
  return one<{ value: string }>(app.db, "select value from kv where key=?", receiptKey(id, lease))?.value ?? null;
}
function stateOf(raw: string | null, bind: string): State {
  const s = json<State | null>(raw, null);
  return s?.binding === bind ? s : { binding: bind, snapshots: [] };
}
function replace(app: App, id: string, expected: string | null, state: State, metricVersion?: string, lease?: FixedWindowLease) {
  const encoded = JSON.stringify(state), k = receiptKey(id, lease);
  if (expected === null) return setKv(app.db, k, encoded, false) ? encoded : null;
  const result = metricVersion === undefined
    ? run(app.db, "update kv set value=? where key=? and value=?", encoded, k, expected)
    : run(app.db, "update kv set value=? where key=? and value=? and exists(select 1 from metrics where id=? and updated_at=?)",
      encoded, k, expected, id, metricVersion);
  return result.changes === 1 ? encoded : null;
}
function target(m: Metric, state: State, at: number, lease?: FixedWindowLease, maxLagWindows?: number): Window | null {
  const width = lease ? lease.policy.minutes * 60_000 : m.schedule === "none" ? 0 : PERIOD[m.schedule];
  if (!width) return null;
  const origin = m.schedule === "weekly" ? MONDAY : 0;
  const seal = Math.floor((at - origin) / width) * width + origin;
  // Only a fully observed, contiguous window moves the coverage watermark. A later ordinary
  // invocation uses exactly the same window while the previous one is missing or being retried.
  let from = state.coveredThrough ? Date.parse(state.coveredThrough)
    : state.attempt ? Date.parse(state.attempt.window.from) : lease ? Math.ceil(lease.since / width) * width : seal - width;
  // Live scrape sources cannot repair an old permanent hole. Resume at today's closed window
  // without marking over the gap; coverage restarts only on a completely observed later window.
  if (maxLagWindows !== undefined && seal - (from + width) >= maxLagWindows * width) from = seal - width;
  return from + width <= seal ? { from: iso(from), to: iso(from + width) } : null;
}
function allowed(app: App, m: Metric, entry: Entry) {
  return !!m.providerUserId && (!entry.spaces.length || entry.spaces.includes(m.spaceId)) && canWrite(app, m.providerUserId, m.spaceId);
}

export function fixedWindowStatus(app: App, m: Metric, viewerUserId: string | undefined) {
  // A shared metric can be backed by a private connection. Space visibility (including Owner)
  // does not share its samples or diagnostics, and an internal query has no implicit viewer.
  if (!m.providerId || !viewerUserId || viewerUserId !== m.providerUserId || !can(app, viewerUserId, "metrics.view", m.spaceId)) return;
  const entry = metricProviders.get(m.providerId);
  if (!entry?.def.fixedWindow) return m.fixedWindowVersion ? { status: "blocked" as const, reason: "provider-unavailable" as const } : undefined;
  if (entry.def.fixedWindow.sourceVersion !== m.fixedWindowVersion) return { status: "blocked" as const, reason: "source-version" as const };
  if (fixedConnectionBinding(app, viewerUserId, entry.def.fixedWindow.connection) === null) return { status: "blocked" as const, reason: "connection" as const };
  const s = stateOf(stored(app, m.id), binding(app, m, entry));
  // Never read retained samples through a disabled/rebound connector or a revoked run subject.
  if (!allowed(app, m, entry)) return { status: "blocked" as const, reason: "authorization" as const };
  const last = s.attempt?.status === "blocked" ? undefined : s.snapshots.at(-1);
  return {
    status: !configured(m) ? "paused"
      : s.attempt?.status === "running" && Date.now() - Date.parse(s.attempt.at) > 15_000 ? "interrupted"
      : s.attempt?.status ?? "waiting",
    lastAttemptAt: s.attempt?.at ?? null, lastSuccessAt: s.lastSuccessAt ?? null,
    coveredFrom: s.coveredFrom ?? null, coveredThrough: s.coveredThrough ?? null, dataAt: last?.dataAt ?? null,
    window: s.attempt?.window ?? null, dueWindow: configured(m) ? target(m, s, Date.now(), undefined, entry.def.fixedWindow.maxLagWindows) : null,
    ...(s.attempt?.reason ? { reason: s.attempt.reason } : {}),
    // Keep previous successful evidence separate; never treat it as the active unknown window.
    latestComplete: last ?? null,
  };
}

/** A private evaluation only, not raw measurements or authority to deliver a notice. */
export function roundWindowStatus(app: App, m: Metric, lease: FixedWindowLease) {
  const entry = m.providerId && metricProviders.get(m.providerId);
  if (!entry || !lease.live() || !allowed(app, m, entry)) return null;
  const state = stateOf(stored(app, m.id, lease), binding(app, m, entry) + ":" + lease.generation);
  const p = state.projection;
  const episode = p ?? lease.carry;
  const latest = state.attempt?.status === "complete" ? state.snapshots.at(-1) : undefined;
  const evidence = latest?.samples.find(s => stableJson(s.dims ?? {}) === stableJson(lease.policy.dims));
  return { result: !state.attempt || state.attempt.status === "running" ? "unknown" : p?.result ?? "unknown",
    reason: state.attempt?.status === "running" ? "running" : p?.reason ?? (!state.attempt ? "waiting" : null),
    ...(latest && evidence ? { measurement: { dataAt: latest.dataAt, sampleCount: evidence.sampleCount ?? null,
      ...(p?.result !== "unknown" ? { value: evidence.value } : {}) } } : {}),
    window: state.attempt?.window ?? null, episodeOpen: episode?.episodeOpen ?? false, marks: episode?.marks ?? 0, lastMark: episode?.lastMark ?? null };
}

const connectionStamp = (c: { account: string; scopes: string[]; features?: string[]; base: string | null }) =>
  stableJson([c.account, [...c.scopes].sort(), [...(c.features ?? [])].sort(), c.base]);

export async function collectFixedWindow(app: App, m: Metric, entry: Entry, at: number, get: (id: string) => Metric | null, lease?: FixedWindowLease) {
  const def = entry.def;
  const eligible = (metric: Metric) => lease ? metric.status === "active" && metric.schedule === "none" && lease.live() : configured(metric);
  if (!def.fixedWindow || m.fixedWindowVersion !== def.fixedWindow.sourceVersion || !eligible(m) ||
    fixedConnectionBinding(app, m.providerUserId, def.fixedWindow.connection) === null) return;
  const salt = lease ? ":" + lease.generation : "";
  const bind = binding(app, m, entry) + salt, raw = stored(app, m.id, lease), state = stateOf(raw, bind);
  if (state.attempt && at - Date.parse(state.attempt.at) < Math.min(RETRY_MS, lease ? lease.policy.minutes * 60_000 : RETRY_MS)) return;
  const window = target(m, state, at, lease, def.fixedWindow.maxLagWindows);
  if (!window || (def.fixedWindow.maxMinutes !== undefined && Date.parse(window.to) - Date.parse(window.from) > def.fixedWindow.maxMinutes * 60_000)) return;
  const attemptedAt = iso(at);
  const previous = state.attempt;
  const attempt: Attempt = { at: attemptedAt, window, status: "running",
    ...(previous?.window.to === window.to && previous.revision !== undefined ? { revision: previous.revision } : {}) };
  const claim = replace(app, m.id, raw, { ...state, attempt }, undefined, lease);
  if (claim === null) return; // another process claimed or changed the same metric/window
  const current = () => {
    const current = get(m.id);
    return moduleEnabled("metrics") && contextActive("metrics") && current && eligible(current)
      && current.updatedAt === m.updatedAt && binding(app, current, entry) + salt === bind;
  };
  const permitted = () => current() && metricProviders.get(m.providerId!) === entry && allowed(app, m, entry);
  const stop = (status: Status, revision = attempt.revision, s = state, reason?: BlockReason) => {
    const save = () => current() && replace(app, m.id, claim, { ...s, attempt: { ...attempt, revision, status, reason },
      ...(lease ? { projection: projectWindow(lease.policy, state.projection ?? lease.carry, status, window, revision, s.snapshots.at(-1)?.samples) } : {}) }, m.updatedAt, lease);
    if (lease) withinTx(app.db, save); else save();
  };
  const blocked = (reason: BlockReason = metricProviders.get(m.providerId!) !== entry ? "provider-unavailable" : "authorization") =>
    stop("blocked", attempt.revision, state, reason);
  if (!permitted()) { blocked(); return; }

  const signal = AbortSignal.timeout(15_000);
  try {
    const ctx = entry.context(app, m.providerUserId!, m.spaceId, signal);
    const granted = new Map<string, string>();
    let changedConnection = false;
    const readContext: CallContext = { userId: ctx.userId, spaceId: ctx.spaceId, signal: ctx.signal, async connection(id: string) {
      ctx.signal.throwIfAborted();
      if (lease && !lease.live()) throw new Error("轮次已失效");
      const c = await ctx.connection(id);
      if (!c) { changedConnection = true; return null; }
      const stamp = connectionStamp(c);
      if (granted.has(id) && granted.get(id) !== stamp) { changedConnection = true; return null; }
      granted.set(id, stamp);
      return {
        account: c.account, scopes: [...c.scopes], features: c.features ? [...c.features] : undefined, base: c.base,
        async fetch(path: string, init?: RequestInit) {
          const method = (init?.method ?? "GET").toUpperCase(), headers = new Headers(init?.headers);
          if (!["GET", "HEAD"].includes(method) || init?.body != null ||
            ["x-http-method-override", "x-http-method", "x-method-override"].some(key => headers.has(key)))
            throw new Error("固定取数只允许通过连接 GET / HEAD");
          ctx.signal.throwIfAborted();
          if (lease && !lease.live()) throw new Error("轮次已失效");
          const response = await c.fetch(path, { ...init, method, headers, redirect: "manual" });
          // The connection adapter does not follow a redirect to another endpoint.
          if (response.status >= 300 && response.status < 400) throw new Error("固定取数不跟随连接重定向");
          return response;
        },
      };
    } };
    const metrics = [{ id: m.id, query: def.querySchema.parse(m.providerQuery) }];
    const read = async (w: Window) => {
      ctx.signal.throwIfAborted();
      const value = await Promise.race([
        def.collect(readContext, { metrics, ...w }),
        new Promise<never>((_, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true })),
      ]);
      const parsed = resultSchema.safeParse(value);
      if (!parsed.success) return null;
      if (parsed.data.status !== "complete") return parsed.data;
      const { coveredFrom, coveredThrough, dataAt } = parsed.data;
      if (Date.parse(coveredFrom) !== Date.parse(w.from) || Date.parse(coveredThrough) !== Date.parse(w.to)
        || Date.parse(dataAt) < Date.parse(w.from) || Date.parse(dataAt) > Date.parse(w.to)) return null;
      const samples = new Map<string, z.infer<typeof sample>>();
      for (const p of parsed.data.samples) {
        const dim = stableJson(p.dims ?? {});
        if (samples.has(dim) && (samples.get(dim)!.value !== p.value || samples.get(dim)!.sampleCount !== p.sampleCount)) return null;
        samples.set(dim, { ...p, dims: JSON.parse(dim) as Record<string, string> });
      }
      return { ...parsed.data, dataAt: iso(Date.parse(dataAt)), samples: [...samples.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, p]) => p) };
    };

    // One-window overlap, only on a new next window (not every failed retry). Late revisions are
    // accepted only if the source still proves complete coverage, and never replace more recent data.
    const snapshots = [...state.snapshots], last = snapshots.at(-1);
    if (last && previous?.window.to !== window.to && last.to === window.from) {
      const redo = await read({ from: last.from, to: last.to }).catch(() => null);
      if (redo?.status === "complete" && redo.revision > last.revision) {
        snapshots[snapshots.length - 1] = { from: last.from, to: last.to, revision: redo.revision, dataAt: redo.dataAt, samples: redo.samples };
      }
    }
    ctx.signal.throwIfAborted();
    if (!permitted()) { blocked(); return; }
    const data = await read(window);
    if (changedConnection) { blocked("connection"); return; }
    for (const [id, stamp] of granted) {
      const current = await ctx.connection(id);
      if (!current || connectionStamp(current) !== stamp) { blocked("connection"); return; }
    }
    ctx.signal.throwIfAborted();
    if (!permitted()) { blocked(); return; }
    const corrected = { ...state, snapshots, ...(last && snapshots.at(-1) !== last ? { lastSuccessAt: attemptedAt } : {}) };
    if (!data) { stop("invalid", attempt.revision, corrected); return; }
    if (data.revision < (attempt.revision ?? -1)) { stop("stale", attempt.revision, corrected); return; }
    if (data.status !== "complete") { stop(data.status, data.revision, corrected); return; }
    snapshots.push({ ...window, revision: data.revision, dataAt: data.dataAt, samples: data.samples });
    stop("complete", data.revision, { ...state, coveredFrom: state.coveredThrough === window.from ? state.coveredFrom ?? window.from : window.from, coveredThrough: window.to, lastSuccessAt: attemptedAt, snapshots: snapshots.slice(-MAX_WINDOW) });
  } catch {
    if (permitted()) stop("failed"); // no upstream token, message, query, or URL in diagnostics
    else blocked();
  }
}
