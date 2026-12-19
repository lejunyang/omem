// A private, opt-in shadow on the host's actual follow-up instance. Text, AI and scheduled
// plans cannot grant a lease. No outbound action, model call, or background task is created here.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run, setKv, withinTx } from "../../core/db.ts";
import { canWrite } from "../../core/users.ts";
import { HttpError, json, newId, stableJson } from "../../core/util.ts";
import { collectFixedWindow, fixedConnectionBinding, roundWindowStatus } from "../../context/metrics/fixed-window.ts";
import { getMetric, type Metric } from "../../context/metrics/metrics.ts";
import { windowPolicy, type FixedWindowLease, type Episode } from "../../context/metrics/window-policy.ts";
import { nodeId } from "../../kernel/peers/peers.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { metricProviders } from "../../kernel/modules/plugins/hooks/process-hooks.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { findSituation } from "./settings.ts";
import { requireInstance, type SituationInstance } from "./instances.ts";
import { situationAccepts } from "./state.ts";

export const observationInput = z.strictObject({ metricId: z.string().trim().min(1).max(160), policy: windowPolicy });
type Input = z.output<typeof observationInput>;
type Grant = Input & { user: string; space: string; source: string; metricVersion: string; contextVersion: string;
  round: string; started: string; audience: string | null; until: number; since: number; generation: string; carry?: Episode };
const key = (c: string) => "situation-metric-observation:v1:" + c;
const saved = (app: App, c: string) => json<Grant | null>(one<{ value: string }>(app.db, "select value from kv where key=?", key(c))?.value, null);

function liveRound(app: App, i: SituationInstance) {
  const at = Date.now();
  if (!moduleEnabled("situations") || !moduleEnabled("metrics") || !contextActive("metrics") ||
    i.status !== "active" || i.endedAt || i.closingRun || !situationAccepts(app, Date.parse(i.startedAt)) ||
    !(Date.parse(i.startedAt) <= at && at < Date.parse(i.windowUntil)) || (i.quietUntil && !(at < Date.parse(i.quietUntil)))) return;
  const c = findSituation(app, i.userId, i.contextId);
  if (!c || (c.spaceId ?? "personal") !== i.spaceId ||
    c.status !== "active" || (c.expiresAt && !(at < Date.parse(c.expiresAt)))) return;
  // A newer occurrence retires this slot, even if that occurrence subsequently ends.
  const [latest, next] = all<{ id: string; started_at: string }>(app.db, "select id,started_at from situation_instances where user_id=? and context_id=? order by started_at desc limit 2", i.userId, c.id);
  return latest?.id === i.id && latest.started_at !== next?.started_at ? c : undefined;
}
function source(app: App, i: SituationInstance, metricId: string) {
  const m = getMetric(app, metricId);
  const entry = m?.providerId && metricProviders.get(m.providerId);
  return m?.id === metricId && m.schedule === "none" && m.status === "active" && m.spaceId === i.spaceId &&
    m.providerUserId === i.userId && entry && entry.def.fixedWindow?.sourceVersion && entry.def.fixedWindow.sourceVersion === m.fixedWindowVersion &&
    (!entry.spaces.length || entry.spaces.includes(i.spaceId)) && canWrite(app, i.userId, i.spaceId) && can(app, i.userId, "metrics.view", i.spaceId) ? { m, entry } : null;
}
const metricStamp = (app: App, m: Metric, connectorStamp?: string) => createHash("sha256").update(stableJson([nodeId(app), app.home,
  m.updatedAt, m.spaceId, m.providerUserId, m.providerId, m.providerQuery, m.source, m.fixedWindowVersion, m.unit, ...(connectorStamp ? [connectorStamp] : [])])).digest("hex");
function current(app: App, i: SituationInstance, g: Grant) {
  const c = liveRound(app, i);
  if (!c || c.updatedAt !== g.contextVersion || i.id !== g.round || i.spaceId !== g.space || i.userId !== g.user ||
    i.startedAt !== g.started || i.chatId !== g.audience || !(g.since <= Date.now() && Date.now() < g.until)) return null;
  const s = source(app, i, g.metricId);
  if (!s) return null;
  const connector = fixedConnectionBinding(app, i.userId, s.entry.def.fixedWindow?.connection);
  return connector !== null && metricStamp(app, s.m, connector) === g.metricVersion && s.m.providerId === g.source ? s : null;
}

/** Authenticated resource-owner control. The body cannot provide start times, identity, round status or destination. */
export function confirmObservation(app: App, user: string, round: string, input: Input) {
  return withinTx(app.db, () => {
    const i = requireInstance(app, user, round);
    const c = liveRound(app, i), s = c && source(app, i, input.metricId);
    if (!c || !s) throw new HttpError(409, "需要当前已开始的跟进轮次和同空间、本人已授权、无独立定时的固定窗口径");
    const fixed = s.entry.def.fixedWindow!;
    const connector = fixedConnectionBinding(app, i.userId, fixed.connection);
    if (connector === null) throw new HttpError(409, "先连接并确认本人的工作指标数据源");
    if (fixed.maxMinutes !== undefined && input.policy.minutes > fixed.maxMinutes) throw new HttpError(409, "采样窗口超出数据源的支持范围");
    const prev = saved(app, c.id);
    if (prev?.round === i.id && (prev.started !== i.startedAt || prev.audience !== i.chatId || prev.user !== user || prev.space !== i.spaceId))
      throw new HttpError(409, "轮次受众或身份已变，请在新轮次确认");
    // An HTTP retry of this confirmation does not start another episode or re-play the last window.
    if (!prev || !current(app, i, prev) || prev.metricId !== input.metricId || stableJson(prev.policy) !== stableJson(input.policy)) {
      // Edits to the same evidence series keep an open episode, but cannot replay the previous window.
      const old = prev && prev.metricId === input.metricId && stableJson(prev.policy.dims) === stableJson(input.policy.dims) ? observationReceipt(app, i) : null;
      const grant: Grant = { ...input, user, space: i.spaceId, source: s.m.providerId!, metricVersion: metricStamp(app, s.m, connector),
        ...(old ? { carry: { episodeOpen: old.episodeOpen, marks: old.marks, lastMark: old.lastMark } } : {}),
        contextVersion: c.updatedAt, round: i.id, started: i.startedAt, audience: i.chatId, since: Date.now(),
        until: Math.min(Date.parse(i.windowUntil), i.quietUntil ? Date.parse(i.quietUntil) : Infinity), generation: newId("obs") };
      setKv(app.db, key(c.id), JSON.stringify(grant));
    }
    return { shadow: true, round: i.id };
  });
}
export function stopObservation(app: App, user: string, id: string) {
  return withinTx(app.db, () => {
    const i = requireInstance(app, user, id), grant = saved(app, i.contextId);
    // A stale control request for yesterday's round cannot stop today's.
    if (grant?.round === i.id && grant.user === user) run(app.db, "delete from kv where key=?", key(i.contextId));
    return { shadow: false, round: i.id };
  });
}
function resolve(app: App, i: SituationInstance) {
  const g = saved(app, i.contextId);
  if (!g || g.round !== i.id) return null;
  const s = current(app, i, g);
  if (!s) return null;
  const lease: FixedWindowLease = { slot: i.contextId, since: g.since, policy: g.policy, carry: g.carry, generation: g.generation, live() {
    // This guard also runs after each asynchronous source read, before committing the receipt.
    if (saved(app, i.contextId)?.generation !== g.generation) return false;
    try { return !!current(app, requireInstance(app, i.userId, i.id), g); } catch { return false; }
  } };
  return { ...s, lease };
}
export async function observeRound(app: App, i: SituationInstance) {
  const r = resolve(app, i);
  if (r) await collectFixedWindow(app, r.m, r.entry, Date.now(), id => getMetric(app, id), r.lease);
}
export function observationReceipt(app: App, i: SituationInstance) {
  const r = resolve(app, i);
  return r ? roundWindowStatus(app, r.m, r.lease) : null;
}
