import { seqEvery, seqFilter, seqFind, seqFindIndex, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { recordIncident } from "../../base/diagnostics/incidents.ts";
import type { App } from "../../../core/app.ts";
import { Cron } from "croner";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { backendAvailable } from "./availability.ts";
import { excessiveLoad, loadAvoid, loadOf, quotaAvoid, quotaOf, quotaPressure } from "../accounts/quota.ts";
import { NetworkUnavailableError, networkReason } from "../egress/network-policy.ts";
import { accountOf } from "../sandbox/sandbox.ts";
import { probeFor } from "../../../loops/improve/probe.ts";
import { resolveModelChoice } from "./models.ts";
import { aiLine } from "../ai/model-names.ts";
import { modelRestriction, sourceOf } from "./model-restriction.ts";
export { sourceOf } from "./model-restriction.ts";

/**
 * How many runs each model takes at a time. A provider's quota is per account (the source: an ACP
 * agent and its CLI fallback are one account) and per model, so slots are counted by source and
 * model, not by omem's own queue. Role runs take a slot before they start (and wait, or move to a
 * free alternative, when it is full); conversation turns are counted but never wait.
 * A member's own login of a backend (agents/accounts.ts) is another account at the provider, with
 * its own concurrency and queue: its slots are counted apart (`slotKeyOf`), each login up to the
 * same limits, so one person's runs never fill the slots of another's login.
 */

/** `trying`: the pauses that had run out when this one started, while its model has not answered yet (`firstTry`). */
type Slot = { key: string; runId: string | null; waiting: boolean; trying?: string[] };
type State = { slots: Set<Slot>; wake: Set<() => void> };
const states = new WeakMap<App, State>();
function state(app: App) {
  let s = states.get(app);
  if (!s) { s = { slots: new Set(), wake: new Set() }; states.set(app, s); }
  return s;
}

// model-id-ok: 计数用的键，不显示
const modelKey = (source: string, model: string) => source + "|" + model;
const keyOf = (p: AgentProfile) => modelKey(sourceOf(p), p.model ?? "");
/** A user's own account (agents/sandbox.ts) is kept apart from the owner's: `acct:<user>/` before the key. */
const accountScope = (p: AgentProfile) => {
  const a = accountOf(p);
  return a ? `acct:${a.userId}/` : "";
};
/** What a slot is counted under: the login it runs with, then the source and model. */
const slotKeyOf = (p: AgentProfile) => accountScope(p) + keyOf(p);

/** Resolve a configured name against cached choices, before a session confirms the model ID. */
export async function queueProfileOf(app: App, p: AgentProfile, userId?: string): Promise<AgentProfile> {
  if (!p.model) return p;
  const known = await probeFor(app, p, userId);
  if (!known || known.error) return p;
  const names = new Map(Object.entries(known.modelNames ?? {}).map(([id, name]) => [name, id]));
  const chosen = resolveModelChoice(p.model, known.models, names);
  return chosen.matched ? { ...p, model: chosen.value } : p;
}

export type QueuePolicy = { maxWaitSeconds?: number; maxPosition?: number; dailyAfter?: number };
function queueRulesOf(app: App, p: AgentProfile): QueuePolicy {
  const rules = app.config.agents.queue.filter(r => r.profile === p.id || r.profile === sourceOf(p));
  const { profile: _p, model: _m, ...merged }: Partial<(typeof rules)[number]> = Object.assign({}, ...rules.filter(r => !r.model), ...rules.filter(r => r.model === p.model));
  return { ...merged, maxPosition: merged.maxPosition ?? app.config.agents.queueMaxPosition };
}
/** Model rules override backend rules field by field; omitted fields keep the backend's, then the general limit on the position. */
export function queuePolicyOf(app: App, p: AgentProfile) {
  return queueRulesOf(app, p);
}

const QUEUE_KEY = "agent_queue_abandoned";
const QUEUE_DAILY_MESSAGE = "今天排队太多，明天 0 点再用";
type QueueTiming = { completed: number; waitMs: number; abandonedMs: number; samples: number; positions: number; measuredMs: number };
type QueueCount = { source: string; model: string; day: string; abandonedToday: number; timing?: QueueTiming };
type QueueSample = { started: number; first?: { position: number; at: number } };
async function queueCounts(app: App): Promise<Record<string, QueueCount>> {
  try { return JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", QUEUE_KEY))?.value ?? "{}"); } catch { return {}; }
}
async function saveQueueCounts(app: App, counts: Record<string, QueueCount>) {
  await run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", QUEUE_KEY, JSON.stringify(counts));
}
const localDay = (app: App, now: number) => new Intl.DateTimeFormat("en-CA", { timeZone: app.config.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

/** One record on leaving the queue; what the agent sends next does not wait for it. A timeout is not evidence of how long a successful wait takes. */
async function recordQueue(app: App, p: AgentProfile, sample: QueueSample | undefined, abandoned: boolean, now = Date.now()) {
  const day = localDay(app, now);
  const quotas = await quotaState(app);
  const counts = Object.fromEntries(Object.entries(await queueCounts(app)).filter(([k, c]) => c.day === day || Date.parse(quotas[k]?.until) > now));
  const key = slotKeyOf(p);
  const entry: QueueCount = counts[key]?.day === day ? counts[key] : { source: sourceOf(p), model: p.model ?? "", day, abandonedToday: 0 };
  if (abandoned) entry.abandonedToday++;
  if (sample) {
    const t = entry.timing ??= { completed: 0, waitMs: 0, abandonedMs: 0, samples: 0, positions: 0, measuredMs: 0 };
    const elapsed = Math.max(0, Math.min(now - sample.started, msSinceMidnight(app.config.timezone, now)));
    if (abandoned) t.abandonedMs += elapsed;
    else {
      t.completed++;
      t.waitMs += elapsed;
      // The first numbered update may arrive well after the initial "queued" event.
      const first = sample.first;
      if (first && now - first.at >= 1000 && localDay(app, first.at) === day) {
        t.samples++;
        t.positions += first.position;
        t.measuredMs += now - first.at;
      }
    }
  }
  counts[key] = entry;
  await saveQueueCounts(app, counts);
  if (!abandoned) return;
  const threshold = queueRulesOf(app, p).dailyAfter;
  if (threshold !== undefined && entry.abandonedToday >= threshold) {
    const midnight = new Cron("0 0 * * *", { paused: true, timezone: app.config.timezone }).nextRun(new Date(now))!;
    const model = p.model?.toLowerCase();
    const reset = model && (await quotaOf(app, p))?.windows.find(w => w.windowMinutes === 1440 && w.resetsAt && Date.parse(w.resetsAt) > now &&
      (w.models ? w.models.includes(model) : w.model === model))?.resetsAt;
    const until = reset ? new Date(reset) : midnight;
    const message = reset ? `今天排队太多，${until.toLocaleString("zh-CN", { timeZone: app.config.timezone, hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })} 再用` : QUEUE_DAILY_MESSAGE;
    await markOutOfQuota(app, p, message, new Date(now), until, true, "queue");
  }
}

export function noteQueueAbandoned(app: App, p: AgentProfile, now = Date.now()) {
  return recordQueue(app, p, undefined, true, now);
}

/** Only estimate after a real queue event. A slow history alone never disqualifies a model. */
export function trackQueue(app: App, p: AgentProfile, started: number) {
  const sample: QueueSample = { started };
  const today = localDay(app, started);
  let timing: QueueTiming | undefined;
  const known = (async () => { const old = (await queueCounts(app))[slotKeyOf(p)]; if (old?.day === today) timing = old.timing; })();
  return {
    /** Today's waits are read: until then there is only this one to go by. */
    known,
    finish: (abandoned: boolean) => recordQueue(app, p, sample, abandoned),
    update(position: number, budgetMs?: number, now = Date.now()) {
      if (!(position > 0)) return;
      const first = sample.first ??= { position, at: now };
      const observed = now - first.at;
      const live = observed >= 1000 ? Math.max(0, first.position - position) / observed : 0;
      const past = timing && timing.samples >= 2 && today === localDay(app, now) ? timing.positions / timing.measuredMs : 0;
      // Give a short queue time to clear. Prefer the faster estimate, and allow a safety margin.
      const speed = Math.max(live, past);
      if (!speed) return;
      const eta = position / speed;
      const remaining = (budgetMs ?? 0) - (now - started);
      const tooSlow = !!past && observed >= 15_000 && remaining > 0 && eta > 1.25 * remaining;
      const text = `预计还需 ${Math.ceil(eta / 1000)} 秒` +
        (past ? `，今天平均每分钟前进 ${Math.round(past * 60_000)} 位` : "") +
        (observed >= 1000 ? `，本次每分钟前进 ${Math.round(live * 60_000)} 位` : "");
      return { text, tooSlow };
    },
  };
}

/** Counters for this account only; other members' accounts never appear in settings or tools. */
export async function queueReport(app: App, p?: AgentProfile, now = Date.now()) {
  const day = localDay(app, now), scope = p ? accountScope(p) : "";
  const quotas = await quotaState(app);
  return Object.entries(await queueCounts(app)).filter(([key, c]) => {
    const active = quotas[key]?.reason === "queue" && Date.parse(quotas[key].until) > now;
    const own = scope ? key.startsWith(scope) : !key.startsWith("acct:");
    return (c.day === day || active) && own && (!p || (c.source === sourceOf(p) && (!p.model || c.model === p.model)));
  }).map(([key, c]) => {
    const q = quotas[key];
    const { timing, ...count } = c;
    const stats = timing && c.day === day ? {
      completedToday: timing.completed, waitedMs: timing.waitMs, abandonedMs: timing.abandonedMs,
      ...(timing.measuredMs ? { positionsPerMinute: Math.round(timing.positions * 60_000 / timing.measuredMs), speedSamples: timing.samples } : {}),
    } : {};
    return { ...count, ...stats, day, abandonedToday: c.day === day ? c.abandonedToday : 0, ...(q?.reason === "queue" && Date.parse(q.until) > now ? { until: q.until, message: q.message } : {}) };
  });
}

const limitsFor = (app: App, p: AgentProfile) => {
  const src = sourceOf(p);
  return app.config.agents.capacity.limits.filter((l) => l.profile === p.id || l.profile === src);
};
/** One model's limit: its own `limits` entry, else `perModel`. */
export function limitOf(app: App, p: AgentProfile) {
  const own = limitsFor(app, p).find((l) => l.model && l.model === p.model);
  return Math.min(own ? own.max : app.config.agents.capacity.perModel, backendLimitOf(app, p) ?? Infinity);
}
/** How many Wiki pages one account writes at a time on this AI: one fewer than it takes, so that a page's check or the next batch's plan still finds a place. */
export const pagesAtOnce = (app: App, p: AgentProfile) => Math.max(1, limitOf(app, p) - 1);
/** The backend's cap across all its models, when one is set. */
export function backendLimitOf(app: App, p: AgentProfile): number | undefined {
  return limitsFor(app, p).find((l) => !l.model)?.max;
}

export function usedOf(app: App, p: AgentProfile) {
  const k = slotKeyOf(p);
  return [...state(app).slots].filter((s) => s.key === k && !s.waiting).length;
}
export function backendUsedOf(app: App, p: AgentProfile) {
  const src = `${accountScope(p)}${sourceOf(p)}|`;
  return [...state(app).slots].filter((s) => s.key.startsWith(src) && !s.waiting).length;
}

/**
 * An account whose spent quota should be back: the first run to start on it goes alone, and the others
 * start once its model answered (`pauseOver`) or it ended.
 */
const firstTry = async (app: App, p: AgentProfile) => {
  const keys = [...state(app).slots].some(s => s.trying?.length) ? await pauseKeys(app, p) : [];
  return beingTried(app, keys);
};
const beingTried = (app: App, keys: string[]) => keys.length > 0 && [...state(app).slots].some(s => s.trying?.some(k => keys.includes(k)));
const placeLeft = (app: App, p: AgentProfile) => usedOf(app, p) < limitOf(app, p) && backendUsedOf(app, p) < (backendLimitOf(app, p) ?? Infinity);
export const hasRoom = async (app: App, p: AgentProfile) => !await firstTry(app, p) && placeLeft(app, p);

function take(app: App, p: AgentProfile, runId: string | null, trying?: string[]) {
  const s = state(app);
  const slot: Slot = { key: slotKeyOf(p), runId, waiting: false, trying };
  s.slots.add(slot);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    s.slots.delete(slot);
    for (const w of [...s.wake]) w();
  };
}

/** Count a run that must not wait (a reply to the owner); released when the run ends. */
export function holdForRun(app: App, p: AgentProfile, runId: string) {
  const release = take(app, p, runId);
  runHolds.set(runId, [...(runHolds.get(runId) ?? []), release]);
}
const runHolds = new Map<string, (() => void)[]>();
export function releaseRun(runId: string) {
  for (const r of runHolds.get(runId) ?? []) r();
  runHolds.delete(runId);
}

/**
 * A limit of 0 (the owner does not want this model or backend used automatically), an account (or
 * one of its models) whose usage quota ran out and has not reset yet, or a model that reached the
 * owner's daily cap for it.
 */
/**
 * The owner turned this backend off (`agents.disabled`, keyed by its account): why, or null. A
 * member's own login of it is theirs and stays usable; an `until` in the past has run out.
 */
export function disabledReason(app: App, p: AgentProfile, now = Date.now()): string | null {
  if (accountOf(p)) return null;
  const e = app.config.agents.disabled?.[sourceOf(p)];
  if (!e || (e.until && Date.parse(e.until) <= now)) return null;
  const until = e.until ? `，${new Date(e.until).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })} 恢复` : "";
  return `本人停用了 ${sourceOf(p)}${until}${e.note ? `（${e.note}）` : ""}`;
}

export const excluded = async (app: App, p: AgentProfile) => !!disabledReason(app, p) || !!await modelRestriction(app, await queueProfileOf(app, p)) || !!await networkReason(app, p) || limitOf(app, p) <= 0 || await outOfQuotaUntil(app, p) !== null || !!await dailyCapReached(app, p) || !!await excessiveLoad(app, p);

/** Why the option is left out of automatic choices, in words, or null. */
export async function excludedReason(app: App, p: AgentProfile): Promise<string | null> {
  const off = disabledReason(app, p);
  if (off) return off;
  const restricted = await modelRestriction(app, await queueProfileOf(app, p));
  if (restricted) return restricted.message;
  // A spent quota first: it says when it is back, and an egress result that went stale meanwhile (nothing ran) is not why.
  const quota = await outOfQuotaEntry(app, p);
  if (quota) return quota.reason === "queue" ? quota.message : `额度用完，${new Date(quota.until).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })} 恢复`;
  const network = await networkReason(app, p);
  if (network) return network;
  if (limitOf(app, p) <= 0) return "并行上限设成了 0";
  return await dailyCapReached(app, p) ?? await excessiveLoad(app, p);
}

/**
 * The owner's cap on runs per day for one model (`limits[].perDay`): a provider that limits some
 * models per day without saying how much is left (in its model list or its errors) is kept under it
 * by omem's own count — runs that started on that backend and model since midnight in the owner's
 * time zone. Counted again at most every 30 seconds.
 */
export function perDayOf(app: App, p: AgentProfile): number | undefined {
  return limitsFor(app, p).find((l) => l.model && l.model === p.model && l.perDay !== undefined)?.perDay;
}
const dayCounts = new WeakMap<App, Map<string, { at: number; n: number }>>();
export async function usedToday(app: App, p: AgentProfile, now = Date.now()): Promise<number> {
  let m = dayCounts.get(app);
  if (!m) { m = new Map(); dayCounts.set(app, m); }
  const k = keyOf(p);
  const hit = m.get(k);
  if (hit && now - hit.at < 30_000) return hit.n;
  const since = new Date(now - msSinceMidnight(app.config.timezone, now)).toISOString();
  const ids = [...new Set([p.id, sourceOf(p), ...allProfiles(app.config).filter((q) => sourceOf(q) === sourceOf(p)).map((q) => q.id)])];
  const n = (await one<{ n: number }>(
    app.db,
    "select count(*) n from runs where coalesce(started_at, created_at) >= ? and json_extract(ai, '$.profile') in (select value from json_each(?)) and lower(coalesce(json_extract(ai, '$.model'), '')) = lower(?)",
    since,
    JSON.stringify(ids),
    p.model ?? "",
  ))?.n ?? 0;
  m.set(k, { at: now, n });
  return n;
}
export async function dailyCapReached(app: App, p: AgentProfile, now = Date.now()): Promise<string | null> {
  const cap = perDayOf(app, p);
  if (cap === undefined || !app.db) return null;
  const used = await usedToday(app, p, now);
  return used >= cap ? `今天已用 ${used} 次，达到本人设的每天 ${cap} 次` : null;
}

/** How long since midnight in a time zone (the owner's day for daily caps and daily quotas). */
export function msSinceMidnight(timeZone: string, now = Date.now()): number {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" }).formatToParts(new Date(now)).map((x) => [x.type, x.value]));
    return ((Number(parts.hour) % 24) * 3600 + Number(parts.minute) * 60 + Number(parts.second)) * 1000 + (now % 1000);
  } catch {
    const d = new Date(now);
    return now - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }
}

/**
 * A backend that just broke down (its process died, the connection dropped, it went silent past the
 * idle watchdog), or one of its models that keeps failing upstream or queued past the owner's limit:
 * runs try it after the others for a while, so each of them does not wait out the same hang. A crash
 * sets the whole backend aside; an upstream stream error (twice within the window) or a queue
 * timeout only that model. Kept in memory: a restart gives every backend a fresh start.
 */
const DOWN_MS = 15 * 60_000;
type Down = { at: number; until: number; why: string };
// Queue cooldowns have their own map: a source may contain any category-like prefix.
const downs = new WeakMap<App, { shared: Map<string, Down>; queue: Map<string, Down> }>();
const strikes = new WeakMap<App, Map<string, number[]>>();
const downMap = (app: App) => {
  let m = downs.get(app);
  if (!m) { m = { shared: new Map(), queue: new Map() }; downs.set(app, m); }
  return m;
};
const queueDownKey = (p: AgentProfile) => accountScope(p) + keyOf(p);
export function markDown(app: App, p: AgentProfile, why: string, now = Date.now(), scope: "backend" | "model" | "queue" = "backend", ms = DOWN_MS) {
  const m = downMap(app);
  const store = scope === "queue" ? m.queue : m.shared;
  store.set(scope === "queue" ? queueDownKey(p) : scope === "model" ? keyOf(p) : sourceOf(p), { at: now, until: now + ms, why: why.slice(0, 200) });
}
/**
 * One failure of a kind that says the backend is not usable right now. `crash` and `queue` set it
 * aside at once; `transient` (the upstream stream broke) only on the second within the window, since
 * one broken stream says little. Returns what was set aside, in words, or null.
 */
export async function noteFailure(app: App, p: AgentProfile, kind: "crash" | "transient" | "queue", why: string, now = Date.now()): Promise<string | null> {
  await recordIncident(app, { area: "backend", code: kind, severity: "error", message: why, userId: accountOf(p)?.userId, detail: { backend: p.id, model: p.model } });
  const label = await aiLine({ profile: p.id, model: p.model });
  if (kind === "crash") {
    markDown(app, p, why, now);
    return `${p.id} 刚出故障，15 分钟内排在其他后端之后`;
  }
  if (kind === "queue") {
    markDown(app, p, why, now, "queue");
    return `${label} 排队太久，15 分钟内排在其他模型之后`;
  }
  let m = strikes.get(app);
  if (!m) { m = new Map(); strikes.set(app, m); }
  const k = keyOf(p);
  const recent = [...(m.get(k) ?? []).filter((t) => now - t < DOWN_MS), now];
  m.set(k, recent);
  if (recent.length < 2) return null;
  markDown(app, p, why, now, "model");
  return `${label} ${Math.round(DOWN_MS / 60_000)} 分钟内上游出错 ${recent.length} 次，暂时排在其他模型之后`;
}
/** Why this backend or model is set aside for now (it broke down a few minutes ago), or null. */
export async function downReason(app: App, p: AgentProfile, now = Date.now()): Promise<string | null> {
  const m = downs.get(app);
  // Only a reading newer than the queue timeout overrides it. Crashes and daily queue bans are separate.
  for (const q of [p, await queueProfileOf(app, p)]) {
    const key = queueDownKey(q);
    const e = m?.queue.get(key);
    const load = e && await loadOf(app, q, now);
    if (e && load?.loadPercent !== undefined && Date.parse(load.readAt) > e.at) {
      if (!await loadAvoid(app, q, now)) { if (m!.queue.get(key) === e) m!.queue.delete(key); }
      else e.until = Math.max(e.until, Date.parse(load.readAt) + DOWN_MS);
    }
  }
  for (const e of [m?.shared.get(sourceOf(p)), m?.shared.get(keyOf(p)), m?.queue.get(queueDownKey(p)), m?.queue.get(queueDownKey(await queueProfileOf(app, p)))]) {
    if (e && e.until > now) return e.why;
  }
  return null;
}
function clearSharedDown(app: App, p: AgentProfile) {
  downs.get(app)?.shared.delete(sourceOf(p));
  downs.get(app)?.shared.delete(keyOf(p));
  strikes.get(app)?.delete(keyOf(p));
}
export async function clearDown(app: App, p: AgentProfile, queueModel = p.model) {
  await modelAnswered(app, p);
  clearSharedDown(app, p);
  downs.get(app)?.queue.delete(queueDownKey({ ...p, model: queueModel }));
}

/**
 * Usage quota per account (source): Codex says "You've hit your usage limit … try again at 2:36 PM"
 * when the plan's quota is spent, and every model of the account fails until then. The account is
 * left out of automatic choices until that time (an hour when the message gives none), so runs go to
 * the fallbacks right away instead of failing one by one. Kept in kv: a restart does not forget it.
 */
const QUOTA_KEY = "agent_quota_exhausted";
type KeyPauseReason = "daily" | "quota" | "auth";
async function quotaState(app: App): Promise<Record<string, { until: string; message: string; reason?: "queue" | KeyPauseReason; markedAt?: number }>> {
  try { return JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", QUOTA_KEY))?.value ?? "{}"); } catch { return {}; }
}
/** Settings show the key alone. Direct requests also check their own model. */
export async function keyPaused(app: App, provider: string, model?: string) {
  const st = await quotaState(app);
  const source = "key:" + provider;
  for (const k of model === undefined ? [source] : [source, modelKey(source, model)]) {
    const q = st[k];
    if (q && Date.parse(q.until) > Date.now()) return { until: q.until, message: q.message, reason: q.reason };
  }
  return null;
}

export const resumeAt = (app: App, kind: KeyPauseReason, at: number) =>
  kind === "daily" ? quotaResetAt("daily limit", new Date(at), app.config.timezone) : new Date(at + 86_400_000);

/** A direct API call can receive the key or request text back in an error. Store only the cause. */
export async function markKeyPaused(app: App, provider: string, model: string, reason: KeyPauseReason) {
  const at = new Date();
  const message = { daily: "今天的用量到上限了", quota: "额度用完或欠费", auth: "API key 被提供方拒绝" }[reason];
  const source = "key:" + provider;
  await saveQuotaPause(app, reason === "quota" ? source : modelKey(source, model), message, at, resumeAt(app, reason, at.getTime()), reason);
}
/**
 * Kept per account (`source`), or per model of an account (`source|model`) when the provider said a
 * limit of one model was reached (a model's own daily limit): the account's other models stay usable.
 */
export async function outOfQuotaUntil(app: App, p: AgentProfile, at = new Date()): Promise<string | null> {
  return (await outOfQuotaEntry(app, p, at))?.until ?? null;
}
/** A daily queue hold or excessive load is binding even with no other candidate. */
export async function queueUnavailableReason(app: App, p: AgentProfile): Promise<string | null> {
  const restricted = await modelRestriction(app, p);
  if (restricted) return restricted.message;
  const overload = await excessiveLoad(app, p);
  if (overload) return overload;
  const e = (await quotaState(app))[accountScope(p) + keyOf(p)];
  if (!e || e.reason !== "queue" || Date.parse(e.until) <= Date.now()) return null;
  const until = new Date(e.until).toLocaleString("zh-CN", { timeZone: app.config.timezone, hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  return `${await label(p)}：${e.message}（${until} 恢复）`;
}
export class ModelUnavailableError extends Error {
  constructor(reasons: string[]) {
    super(`当前没有可用模型：${reasons.join("；")}`);
    this.name = "ModelUnavailableError";
  }
  static async of(app: App, profiles: AgentProfile[]) { return new ModelUnavailableError((await seqMap(profiles, async p => queueUnavailableReason(app, await queueProfileOf(app, p)))).filter(r => r != null)); }
}
/** Where a pause of this profile is kept. The owner's account being spent says nothing about a user's own, nor the other way round. */
const pauseKeys = async (app: App, p: AgentProfile) => [sourceOf(p), keyOf(p), keyOf(await queueProfileOf(app, p))].map(k => accountScope(p) + k);
/** Pauses that ran out and that no answer has ended yet. A daily queue hold is omem's own rule, not a refusal to try again. */
async function endedPauses(app: App, keys: string[]) {
  const st = await quotaState(app), at = Date.now();
  return keys.filter(k => st[k] && st[k].reason !== "queue" && Date.parse(st[k].until) <= at);
}
export const endedKeyPauses = (app: App, provider: string, model: string) => endedPauses(app, ["key:" + provider, modelKey("key:" + provider, model)]);
/** The provider answered: these pauses are done with, and what waited behind the first one starts. */
export async function pauseOver(app: App, keys: string[]) {
  const ended = await endedPauses(app, keys);
  if (!ended.length) return;
  await savePauses(app, Object.fromEntries(Object.entries(await quotaState(app)).filter(([k]) => !ended.includes(k))));
  const s = state(app);
  for (const slot of s.slots) slot.trying = slot.trying?.filter(k => !ended.includes(k));
  for (const w of [...s.wake]) w();
}
/** This backend's model answered (agent-send.ts, and every turn that ended well through clearDown). */
export const modelAnswered = async (app: App, p: AgentProfile) => pauseOver(app, await pauseKeys(app, p));
async function outOfQuotaEntry(app: App, p: AgentProfile, at = new Date()) {
  const st = await quotaState(app);
  for (const k of await pauseKeys(app, p)) {
    const e = st[k];
    if (e && Date.parse(e.until) > at.getTime()) return e;
  }
  return null;
}
/** `until`: when the provider's own words do not say (an API key's relay knows the kind of limit, not the time). */
export async function markOutOfQuota(app: App, p: AgentProfile, message: string, at = new Date(), until = quotaResetAt(message, at, app.config.timezone), perModel = !!p.model && isModelQuotaMessage(message, p.model), reason?: "queue") {
  await recordIncident(app, { area: "backend", code: "quota-exhausted", severity: "warn", message, userId: accountOf(p)?.userId, detail: { backend: p.id, model: p.model, until: until.toISOString() } });
  await saveQuotaPause(app, accountScope(p) + (perModel ? keyOf(p) : sourceOf(p)), message, at, until, reason);
  return until;
}
/** A pause that ran out stays on record until an answer ends it (`pauseOver`), or a week of nobody using that account. */
const KEEP_ENDED_MS = 7 * 86_400_000;
async function saveQuotaPause(app: App, source: string, message: string, at: Date, until: Date, reason?: "queue" | KeyPauseReason) {
  const st = Object.fromEntries(Object.entries(await quotaState(app)).filter(([, e]) => Date.parse(e.until) > at.getTime() - (e.reason === "queue" ? 0 : KEEP_ENDED_MS)));
  st[source] = { markedAt: at.getTime(), until: until.toISOString(), message: message.slice(0, 300), ...(reason ? { reason } : {}) };
  await savePauses(app, st);
}
async function savePauses(app: App, st: Awaited<ReturnType<typeof quotaState>>) {
  await run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", QUOTA_KEY, JSON.stringify(st));
}
/** Only lift the account hold. A concurrent refusal, a model limit or a queue hold still stands. */
export async function reconcileAccountQuota(app: App, p: AgentProfile, started: number, windows: import("../accounts/quota.ts").QuotaWindow[]) {
  const general = windows.filter(w => !w.model && !w.models);
  if (!general.length || !general.every(w => w.usedPercent >= 0 && w.usedPercent < 100 && Date.parse(w.resetsAt ?? "") > Date.now())) return;
  const key = accountScope(p) + sourceOf(p);
  await withinTx(app.db, async () => {
    const st = await quotaState(app), entry = st[key];
    if (!entry || entry.reason || (entry.markedAt ?? 0) >= started) return;
    delete st[key];
    await run(app.db, "update kv set value = ? where key = ?", JSON.stringify(st), QUOTA_KEY);
  });
}
/** Owner's "it has more credits now": use the account (or the one model) again. */
export async function clearOutOfQuota(app: App, source: string, answeredModel?: string) {
  const st = await quotaState(app);
  delete st[source];
  if (answeredModel !== undefined) delete st[modelKey(source, answeredModel)];
  else if (source.startsWith("key:") && !source.includes("|")) {
    for (const k of Object.keys(st)) if (k.startsWith(source + "|")) delete st[k];
  }
  await savePauses(app, st);
  const counts = await queueCounts(app);
  delete counts[source];
  await saveQueueCounts(app, counts);
  downs.get(app)?.queue.delete(source);
  const [account, model] = source.split("|");
  clearSharedDown(app, { id: account, source: account, model } as AgentProfile);
}
/** The owner's accounts that are spent (users' own accounts are theirs, not listed here). */
export async function outOfQuotaList(app: App) {
  return Object.entries(await quotaState(app)).filter(([k, e]) => !k.startsWith("acct:") && Date.parse(e.until) > Date.now()).map(([key, { markedAt: _at, ...e }]) => {
    const [source, model] = key.split("|");
    return { source: key, ...(model ? { account: source, model } : {}), ...e };
  });
}

/** Wording of a limit counted per day ("daily limit", "今日额度"). */
const DAILY = /\bdaily\b|per[ -]day|\btoday\b|今日|今天|每日|每天|单日|当日/i;

/**
 * Whether an error says a usage quota is spent (not a short rate limit): the account's plan, or one
 * model's own limit ("daily limit reached for this model", "该模型今日额度已用完").
 */
export const isQuotaMessage = (text: string) =>  /usage limit|(weekly|5-hour|session) limit|limit reached\s*[∙·•]\s*resets|usageLimitExceeded|quota_exhausted|insufficient_quota|exceeded your current quota|individual quota reached|out of credits|额度(已)?(用(完|尽)|耗尽)|(daily|per[ -]day) (usage |request |token )?(limit|quota)|(limit|quota) (has been |was )?(reached|exceeded|exhausted) for (this |the )?model|(今日|今天|每日|每天|单日|当日)[^。\n]{0,12}(上限|限额|额度|次数)[^。\n]{0,8}(已|用|达|超)/i.test(text);

/** The spent limit is one model's (it is named, or the limit is per day): only that model is left out. */
export function isModelQuotaMessage(text: string, model: string) {
  return DAILY.test(text) || (model.length > 2 && text.toLowerCase().includes(model.toLowerCase()));
}

/**
 * When the quota resets, from the provider's message: "try again at 2:36 PM" (the machine's local
 * time, the next such time), "at Nov 6th, 2026 2:36 PM", or "in 3 hours 5 minutes". A limit worded
 * per day without a time resets at the owner's next midnight; anything else in an hour.
 */
export function quotaResetAt(message: string, at = new Date(), timeZone?: string): Date {
  const fallback = DAILY.test(message) && timeZone ? new Date(at.getTime() + 86_400_000 - msSinceMidnight(timeZone, at.getTime())) : null;
  const ok = (d: Date) => d.getTime() > at.getTime() && d.getTime() - at.getTime() < 8 * 86_400_000;
  const tail = /try again (at|in) ([^.\n]+)/i.exec(message);
  const resets = /resets in ((?:\d+[dhms]\s*)+)(?=[.\s]|$)/i.exec(message);
  // Claude: “You've hit your weekly limit · resets 9pm (Asia/Shanghai)”, “5-hour limit reached ∙ resets 2:30am”: the next such hour in that zone.
  const clock = !tail && !resets ? /resets (\d{1,2})(?::(\d{2}))?\s*([ap]m)(?:\s*\(([^)]+)\))?/i.exec(message) : null;
  let d: Date | null = null;
  if (clock) {
    const hour = (Number(clock[1]) % 12) + (clock[3].toLowerCase() === "pm" ? 12 : 0);
    const zone = clock[4] ?? timeZone;
    const midnight = zone ? at.getTime() - msSinceMidnight(zone, at.getTime()) : new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
    const next = midnight + (hour * 60 + Number(clock[2] ?? 0)) * 60_000;
    d = new Date(next > at.getTime() ? next : next + 86_400_000);
  } else if (tail?.[1].toLowerCase() === "in" || (!tail && resets)) {
    const unit: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
    let ms = 0;
    const parts = tail ? tail[2].matchAll(/(\d+)\s*(day|hour|hr|minute|min)/gi) : resets![1].matchAll(/(\d+)([dhms])/gi);
    for (const part of parts) ms += Number(part[1]) * unit[part[2][0].toLowerCase()];
    if (ms) d = new Date(at.getTime() + ms);
  } else if (tail) {
    const text = tail[2].replace(/(\d)(st|nd|rd|th)\b/g, "$1").trim();
    const time = /^(\d{1,2}):(\d{2})\s*([AP]M)?$/i.exec(text);
    if (time) {
      d = new Date(at);
      const h = Number(time[1]);
      d.setHours(time[3] ? (h % 12) + (time[3].toUpperCase() === "PM" ? 12 : 0) : h, Number(time[2]), 0, 0);
      if (d.getTime() <= at.getTime()) d.setDate(d.getDate() + 1);
    } else d = new Date(Date.parse(text));
  }
  return d && ok(d) ? d : fallback ?? new Date(at.getTime() + 3_600_000);
}

/** Healthy, quota pressure, heavy load, then recent failures. */
export async function pressureRank(app: App, p: AgentProfile) {
  return await downReason(app, p) ? 3 : await loadAvoid(app, p) ? 2 : await quotaAvoid(app, p) ? 1 : 0;
}

/**
 * Take a slot on the first option with room (options in order of preference: the run's own choice
 * first, then its alternatives). With none free, wait until one frees up. An account whose plan limit
 * is nearly used (quota.ts quotaAvoid) goes after the others, and a backend that just broke down (markDown) after those. Excluded options (limit 0) are skipped; when every option is excluded — the run was pinned to one by the owner — the first
 * runs anyway, uncounted against anything else. Daily queue avoidance still applies to this fallback.
 */
export async function acquire(app: App, options: AgentProfile[], opts: { runId: string | null; signal?: AbortSignal; onWait?: (text: string) => void; waitUntil?: number; noWait?: boolean }) {
  const allowed = await seqFilter(options, async (p) => !await excluded(app, p) && (!opts.noWait || (!(await quotaPressure(app, p)).reason && !await downReason(app, p))));
  const usable = await seqFlatMap([0, 1, 2, 3], (r) => seqFilter(allowed, async (p) => await pressureRank(app, p) === r));
  if (!usable.length) {
    const index = await seqFindIndex(options, async p => !await queueUnavailableReason(app, await queueProfileOf(app, p)));
    if (index < 0 || opts.noWait) throw await ModelUnavailableError.of(app, options);
    const reason = await networkReason(app, options[index]);
    if (reason) throw new NetworkUnavailableError(reason);
    return { index, release: take(app, options[index], opts.runId) };
  }
  const s = state(app);
  const marker: Slot = { key: slotKeyOf(usable[0]), runId: opts.runId, waiting: true };
  let told = false;
  // A place given back while this looks: it looks again instead of sleeping.
  let freed = false;
  const noticed = () => { freed = true; };
  s.wake.add(noticed);
  try {
    for (;;) {
      if (opts.signal?.aborted) throw new Error("CANCELLED");
      freed = false;
      const candidates = await seqFilter(usable, async p => !await queueUnavailableReason(app, await queueProfileOf(app, p)));
      if (!candidates.length) throw await ModelUnavailableError.of(app, usable);
      // One of them may have run out of quota while this run waited: the others first.
      const open = await seqFilter(candidates, async p => !await outOfQuotaUntil(app, p));
      const free = await seqFind(open.length ? open : candidates, (p) => hasRoom(app, p));
      if (free) {
        const keys = await pauseKeys(app, free), trying = await endedPauses(app, keys);
        // Another run may have taken the last place, or gone first, while this one read that.
        if (placeLeft(app, free) && !beingTried(app, keys)) return { index: options.indexOf(free), release: take(app, free, opts.runId, trying) };
        continue;
      }
      if (opts.noWait) throw new Error("模型没有空位，跳过本次运行");
      if (opts.waitUntil !== undefined && Date.now() >= opts.waitUntil) throw new Error("等待模型空位超时（排队）");
      if (!told) {
        s.slots.add(marker);
        opts.onWait?.(await seqEvery(usable, p => firstTry(app, p)) ? "额度应该已经恢复，先让一个任务试，通了再开始" : `等模型空位：${(await seqMap(usable, async (p) => `${await label(p)} ${usedOf(app, p)}/${limitOf(app, p)}${backendLimitOf(app, p) !== undefined ? `（${p.id} 共 ${backendUsedOf(app, p)}/${backendLimitOf(app, p)}）` : ""}`)).join("，")}`);
        told = true;
      }
      if (freed || opts.signal?.aborted) continue;
      await new Promise<void>((resolve) => {
        const wake = () => { s.wake.delete(wake); clearTimeout(timer); opts.signal?.removeEventListener("abort", wake); resolve(); };
        // A periodic look as well: limits change in settings without any release.
        const timer = setTimeout(wake, opts.waitUntil === undefined ? 30_000 : Math.min(30_000, Math.max(0, opts.waitUntil - Date.now())));
        s.wake.add(wake);
        opts.signal?.addEventListener("abort", wake, { once: true });
      });
    }
  } finally {
    s.wake.delete(noticed);
    s.slots.delete(marker);
  }
}

const label = (p: { id: string; model?: string }) => aiLine({ profile: p.id, model: p.model });

/**
 * Profiles worth offering as a choice: installed, and not a CLI fallback whose ACP agent of the
 * same source is installed (the two share one account; ACP has sessions and tools).
 */
export async function choosableProfiles(app: App, userId: string) {
  const installed = await seqFilter(allProfiles(app.config), (p) => backendAvailable(p, app.home, app, userId));
  const acpSources = new Set(installed.filter((p) => p.transport === "acp").map(sourceOf));
  return installed.filter((p) => p.transport === "acp" || p.transport === "doubao" || !acpSources.has(sourceOf(p)));
}

/**
 * Models in use or waiting now. The machine's own logins for everyone; a member's own login only
 * for that member (`own`), never another member's.
 */
export function loadReport(app: App, userId?: string) {
  const s = state(app);
  const mine = userId ? `acct:${userId}/` : null;
  const byKey = new Map<string, { source: string; model: string; used: number; waiting: number; own?: true }>();
  for (const slot of s.slots) {
    const own = slot.key.startsWith("acct:");
    if (own && !(mine && slot.key.startsWith(mine))) continue;
    const [source, model] = (own ? slot.key.slice(mine!.length) : slot.key).split("|");
    const e = byKey.get(slot.key) ?? { source, model, used: 0, waiting: 0, ...(own ? { own: true as const } : {}) };
    if (slot.waiting) e.waiting++; else e.used++;
    byKey.set(slot.key, e);
  }
  return [...byKey.values()];
}

export type ModelStats = { profile: string; model: string; done: number; failed: number; medianMinutes: number | null };
/** Finished runs per backend and model over the last 7 days: how often they fail and how long they take. */
export async function recentStats(app: App): Promise<ModelStats[]> {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const rows = await all<{ profile: string | null; model: string | null; status: string; started_at: string | null; finished_at: string | null }>(
    app.db,
    `select json_extract(ai, '$.profile') profile, json_extract(ai, '$.model') model, status, started_at, finished_at
       from runs where ai is not null and finished_at >= ? and status in ('done', 'failed')`,
    since,
  );
  const groups = new Map<string, { profile: string; model: string; done: number; failed: number; minutes: number[] }>();
  for (const r of rows) {
    if (!r.profile) continue;
    // model-id-ok: 计数用的键，不显示
  const k = `${r.profile}|${r.model ?? ""}`;
    const g = groups.get(k) ?? { profile: r.profile, model: r.model ?? "", done: 0, failed: 0, minutes: [] };
    if (r.status === "done") g.done++; else g.failed++;
    if (r.started_at && r.finished_at) g.minutes.push((Date.parse(r.finished_at) - Date.parse(r.started_at)) / 60_000);
    groups.set(k, g);
  }
  return [...groups.values()].map((g) => {
    const m = g.minutes.sort((a, b) => a - b);
    return { profile: g.profile, model: g.model, done: g.done, failed: g.failed, medianMinutes: m.length ? Math.round(m[Math.floor(m.length / 2)] * 10) / 10 : null };
  });
}

