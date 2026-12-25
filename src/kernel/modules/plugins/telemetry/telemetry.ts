import { dbLater, dbEvent } from "../../../../core/db.ts";
import { telemetryDestinations } from "./telemetry-destinations.ts";
import { nodeId } from "../../../peers/peers.ts";
import type { App } from "../../../../core/app.ts";
import { newId, now } from "../../../../core/util.ts";
import { OWNER } from "../../../../core/users.ts";
import { pluginSettings } from "../settings.ts";
import { pluginStore } from "../store.ts";
import type { PluginManifest } from "../registry.ts";
import { domainOf, effectiveTelemetry, levels, subscriptionSchema, telemetryGrant, type TelemetryDeclaration } from "./telemetry-schema.ts";
import { telemetryTypes, type TelemetryContent, type TelemetryContext, type TelemetryEventV1, type TelemetryLevel, type TelemetrySubscription, type TelemetryType } from "../../../../../packages/plugin-sdk/telemetry.ts";
import { telemetryRedactor } from "./telemetry-redact.ts";
import { storePluginEvent } from "../hooks/event-store.ts";

export type TelemetryFields = { metrics: Record<string, unknown>; meta?: Record<string, unknown>; content?: Record<string, unknown> };
export type TelemetryFact = {
  spaceId?: string | null; userId?: string | null; actorKind?: "guest";
  entity?: TelemetryEventV1["entity"]; trace?: TelemetryEventV1["trace"]; fields: TelemetryFields;
};
/** Queued fields have already been clipped and redacted. Keep groups to allow later grant reductions. */
export type TelemetryPacket = { telemetry: TelemetryEventV1; fields: TelemetryFields; userId: string | null };
type Counts = { delivered: number; failed: number; dropped: number };
type State = { app: App; queue: TelemetryPacket[]; dropped: number; since: string; timer?: NodeJS.Timeout; busy: boolean; closed: boolean;
  hours: Map<number, Counts> };
export type TelemetryEntry = { plugin: string; manifest: PluginManifest; declared: TelemetryDeclaration; def: TelemetrySubscription;
  types: Set<TelemetryType>; batch: { maxItems: number; maxWaitMs: number }; lifetime: AbortController; states: Map<App, State> };
export const telemetrySubscriptions = new Map<string, TelemetryEntry>();
const counters = new WeakMap<App, Map<string, Map<number, Counts>>>();
let subscribed = new Set<TelemetryType>();
const contentCategory: Partial<Record<TelemetryType, TelemetryContent>> = {
  "content.prompt": "session", "content.text": "session", "content.thought": "session", "content.tool": "tool-io", "content.message": "messages",
};
export const durableTelemetry = (type: TelemetryType) => /^(run\.(started|finished|failover)|error\.|health\.alert\.|audit\.|ask\.)/.test(type);
export const hasTelemetry = (type: TelemetryType) => subscribed.has(type);

export function registerTelemetry(manifest: PluginManifest, def: TelemetrySubscription, undo: (() => void)[]) {
  const parsed = subscriptionSchema.parse(def);
  const declared = manifest.permissions.telemetry;
  const types = telemetryTypes.filter(t => parsed.events.some(p => p === t || p === `${domainOf(t)}.*`));
  const missing = [...new Set(types.map(domainOf))].filter(d => !declared?.events.includes(d));
  if (!declared || missing.length) throw new Error(`上报订阅未在 permissions.telemetry.events 声明：${missing.join("、") || "telemetry"}`);
  if (typeof def.handle !== "function") throw new Error("上报订阅缺少 handle");
  const key = `${manifest.id}:telemetry:${def.id}`;
  if (telemetrySubscriptions.has(key)) throw new Error(`重复注册 ${key}`);
  const entry: TelemetryEntry = { plugin: manifest.id, manifest, declared, def, types: new Set(types), batch: parsed.batch,
    lifetime: new AbortController(), states: new Map() };
  telemetrySubscriptions.set(key, entry);
  subscribed = new Set([...subscribed, ...types]);
  undo.push(() => {
    entry.lifetime.abort();
    for (const state of entry.states.values()) { clearTimeout(state.timer); state.queue.length = 0; state.closed = true; }
    entry.states.clear(); telemetrySubscriptions.delete(key);
    subscribed = new Set([...telemetrySubscriptions.values()].flatMap(e => [...e.types]));
  });
}
function stateFor(app: App, entry: TelemetryEntry) {
  let state = entry.states.get(app);
  if (!state) {
    let bySubscription = counters.get(app);
    if (!bySubscription) counters.set(app, bySubscription = new Map());
    const key = `${entry.plugin}:telemetry:${entry.def.id}`;
    let hours = bySubscription.get(key);
    if (!hours) bySubscription.set(key, hours = new Map());
    state = { app, queue: [], dropped: 0, since: "", busy: false, closed: false, hours };
    entry.states.set(app, state);
    const captured = state;
    app.events.once("close", () => { captured.closed = true; clearTimeout(captured.timer); captured.queue.length = 0; entry.states.delete(app); });
  }
  return state;
}
function count(state: State, kind: keyof Counts, n: number) {
  const hour = Math.floor(Date.now() / 3600_000);
  const counts = state.hours.get(hour) ?? { delivered: 0, failed: 0, dropped: 0 };
  counts[kind] += n; state.hours.set(hour, counts);
  for (const old of state.hours.keys()) if (old <= hour - 24) state.hours.delete(old);
}
export function telemetryStats(app: App, plugin: string): Counts {
  const result = { delivered: 0, failed: 0, dropped: 0 };
  for (const [key, hours] of counters.get(app) ?? []) if (key.startsWith(`${plugin}:telemetry:`)) {
    for (const [hour, c] of hours) if (hour > Math.floor(Date.now() / 3600_000) - 24)
      for (const k of ["delivered", "failed", "dropped"] as const) result[k] += c[k];
  }
  return result;
}
function allowed(app: App, entry: TelemetryEntry, type: TelemetryType, spaceId: string | null, userId: string | null) {
  const grant = app.config.plugins.telemetry[entry.plugin];
  if (!grant?.enabled || !entry.types.has(type) || app.config.plugins.disabled.includes(entry.plugin)) return null;
  if (spaceId ? !grant.spaces.includes(spaceId) : !grant.service) return null;
  if (userId && userId !== OWNER && !(grant.members && entry.declared.members)) return null;
  const effective = effectiveTelemetry(entry.declared, grant);
  const category = contentCategory[type];
  if (category && !effective.content.includes(category)) return null;
  return effective;
}
function project(packet: TelemetryPacket, level: TelemetryLevel): TelemetryEventV1 {
  const data = { ...packet.fields.metrics, ...(level !== "metrics" ? packet.fields.meta : {}), ...(level === "content" ? packet.fields.content : {}) };
  const actor = packet.telemetry.actor;
  return { ...packet.telemetry, level, actor: actor ? { kind: actor.kind, ...(level !== "metrics" && actor.id ? { id: actor.id } : {}) } : undefined, data };
}
export function telemetryPacketEvent(app: App, entry: TelemetryEntry, packet: TelemetryPacket) {
  const grant = allowed(app, entry, packet.telemetry.type as TelemetryType, packet.telemetry.spaceId, packet.userId);
  if (!grant) return null;
  return project(packet, levels[Math.min(levels.indexOf(grant.level), levels.indexOf(packet.telemetry.level))]);
}

/** A lazy fact lets the hot path return after a single in-memory set lookup. Nobody waits for the rest of it. */
export function emitTelemetry(app: App, type: TelemetryType, make: TelemetryFact | (() => TelemetryFact | Promise<TelemetryFact>)) {
  if (subscribed.has(type)) dbLater(() => report(app, type, make));
}
async function report(app: App, type: TelemetryType, make: TelemetryFact | (() => TelemetryFact | Promise<TelemetryFact>)) {
  try {
    const fact = typeof make === "function" ? await make() : make;
    const targets = [...telemetrySubscriptions.entries()].map(([key, entry]) => ({ key, entry,
      grant: allowed(app, entry, type, fact.spaceId ?? null, fact.userId ?? null) })).filter(t => t.grant);
    if (!targets.length) return;
    const clean = await telemetryRedactor(app), at = now(), id = newId("te");
    const envelope: TelemetryEventV1 = { v: 1, id, at, type, node: String(clean(nodeId(app))), spaceId: fact.spaceId ?? null,
      trace: fact.trace, entity: fact.entity, level: "metrics", data: {},
      actor: { kind: fact.actorKind ?? (!fact.userId ? "system" : fact.userId === OWNER ? "owner" : "member"), ...(fact.userId ? { id: fact.userId } : {}) } };
    for (const { key, entry, grant } of targets) {
      const level = grant!.level;
      const fields: TelemetryFields = { metrics: clean(fact.fields.metrics, false, true) as Record<string, unknown>,
        ...(level !== "metrics" ? { meta: clean(fact.fields.meta ?? {}, true) as Record<string, unknown> } : {}),
        ...(level === "content" && contentCategory[type] ? { content: clean(fact.fields.content ?? {}) as Record<string, unknown> } : {}) };
      const packet: TelemetryPacket = { telemetry: { ...envelope, id: `${id}:${key}`, level }, fields, userId: fact.userId ?? null };
      if (durableTelemetry(type)) await storePluginEvent(app, packet.telemetry, fact.userId ?? OWNER, [key], packet);
      else {
        const state = stateFor(app, entry);
        if (state.queue.length >= 5000) {
          const lost = state.queue.shift()!;
          if (!state.dropped) state.since = lost.telemetry.at;
          state.dropped++; count(state, "dropped", 1);
        }
        state.queue.push(packet); schedule(entry, state);
      }
    }
  } catch (error) { console.error("[omem] 上报事件失败", error); }
}
function schedule(entry: TelemetryEntry, state: State) {
  if (state.closed || state.busy || !state.queue.length) return;
  if (state.timer) {
    if (state.queue.length < entry.batch.maxItems) return;
    clearTimeout(state.timer);
  }
  state.timer = setTimeout(() => { state.timer = undefined; dbEvent(() => flushTelemetry(state.app, entry)); },
    state.queue.length >= entry.batch.maxItems ? 0 : entry.batch.maxWaitMs).unref();
}
export function telemetryBusy(app: App, entry: TelemetryEntry) { return stateFor(app, entry).busy; }

/** The lock lasts until the callback actually returns, even if it ignores its aborted signal. */
export async function callTelemetry(app: App, entry: TelemetryEntry, events: TelemetryEventV1[]) {
  const state = stateFor(app, entry);
  state.busy = true;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, entry.lifetime.signal]);
  const store = pluginStore(app, entry.plugin, OWNER, "personal");
  const ctx: TelemetryContext = { signal, settings: await pluginSettings(app, entry.plugin, entry.manifest.settings, OWNER),
    store: { get: async (collection, key) => { signal.throwIfAborted(); return store.get(collection, key); },
      put: async (collection, key, data) => { signal.throwIfAborted(); return store.put(collection, key, data); },
      delete: async (collection, key) => { signal.throwIfAborted(); return store.delete(collection, key); } } };
  let timer: NodeJS.Timeout | undefined;
  const callback = Promise.resolve().then(() => entry.def.handle(ctx, events));
  const release = () => { state.busy = false; schedule(entry, state); };
  void callback.then(release, release);
  try {
    await Promise.race([callback, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("上报回调超过 15 秒")); }, 15_000);
    })]);
    count(state, "delivered", events.length);
  } catch (error) { count(state, "failed", events.length); throw error; }
  finally { clearTimeout(timer); controller.abort(); }
}
export async function flushTelemetry(app: App, entry?: TelemetryEntry) {
  if (!entry) { await Promise.all([...telemetrySubscriptions.values()].map(e => flushTelemetry(app, e))); return; }
  const state = stateFor(app, entry);
  if (state.busy || state.closed) return;
  clearTimeout(state.timer); state.timer = undefined;
  const packets = state.queue.splice(0, Math.max(1, entry.batch.maxItems - (state.dropped ? 1 : 0)));
  const events = packets.map(p => telemetryPacketEvent(app, entry, p)).filter(e => e !== null);
  if (!events.length) { schedule(entry, state); return; }
  const pendingDropped = state.dropped, pendingSince = state.since;
  if (state.dropped) {
    const first = events[0];
    if (entry.batch.maxItems === 1) { state.queue.unshift(...packets); events.length = 0; }
    events.unshift({ ...first, id: newId("te"), type: "telemetry.dropped", at: now(), trace: undefined, entity: undefined,
      data: { count: state.dropped, since: state.since } });
    state.dropped = 0; state.since = "";
  }
  try { await callTelemetry(app, entry, events); }
  catch {
    const lost = events.filter(e => e.type !== "telemetry.dropped");
    if (!state.dropped) state.since = pendingSince || lost[0].at;
    state.dropped += pendingDropped + lost.length;
    count(state, "dropped", lost.length);
  }
  finally { schedule(entry, state); }
}
export async function describeTelemetry(app: App, manifest: PluginManifest) {
  const declared = manifest.permissions.telemetry;
  if (!declared) return null;
  const grant = app.config.plugins.telemetry[manifest.id] ?? telemetryGrant.parse({});
  // 订阅的全名，本人照它查失败的事件：omem plugin failed-events <全名>
  const subscriptions = [...telemetrySubscriptions.entries()].filter(([, e]) => e.plugin === manifest.id).map(([key]) => key);
  const view = { ...declared, sendsToDeclared: declared.sendsTo, sendsTo: telemetryDestinations(declared, await pluginSettings(app, manifest.id, manifest.settings, OWNER)) };
  return { declared: view, grant, effective: effectiveTelemetry(declared, grant), stats: telemetryStats(app, manifest.id), subscriptions };
}
