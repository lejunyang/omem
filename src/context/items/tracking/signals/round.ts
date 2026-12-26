import { seqFilter, seqFlatMap, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, tx, dbTurn } from "../../../../core/db.ts";
import { json, sameJson } from "../../../../core/util.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { pluginObjectKind } from "../../../../kernel/modules/plugins/catalog/objects.ts";
import type { PluginObjectSignal } from "../../../../kernel/modules/plugins/types.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { addItemEvent } from "../../store.ts";
import { peopleMatcher, personName, type Matcher } from "../people.ts";
import { trackingOf } from "../settings.ts";
import { spaceFacts, type Facts } from "./facts.ts";
import { askDue, askStandards, judge, whom } from "./judge.ts";
import type { Standards } from "./schema.ts";
import type { ObjectLine } from "../overview.ts";
import { endSignals, NOTHING, ruleOf, sameSignal, saveSignals, stillGiven, storedSignals, TEAM, type KeptSignal, type Signal, type Stored } from "./store.ts";

declare module "../../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /** 一件需求这一轮新出现的提醒，一轮每件最多说一次；还在的、消失的不说。推送从这里知道（docs/v2/loops/team-tracking.md 5.1）。 */
    signalsAppeared: (app: App, appeared: { spaceId: string; itemId: string; signals: Signal[] }) => unknown;
  }
}

/** 插件最近一次对一张单子给的，存在 `flow_objects.signals`；`item` 是当时凭哪件事项的事实给的，只算在那件上。写在 loops/flows/plugins/object-assess.ts。 */
export type Assessed = { item?: string; facts?: string; day?: string; list?: PluginObjectSignal[]; error?: string };
/** 一张单子跟到几件事项上时，凭每件的事实各给一份，除了第一份都在 `others` 里。 */
export function assessedIn(signals: string): Assessed[] {
  const { others = [], ...first } = json<Assessed & { others?: Assessed[] }>(signals, {});
  return [first, ...others];
}

/** 这一轮算出来的，还没说从什么时候起。 */
type Found = Omit<KeptSignal, "since" | "seen"> & { since?: string };

/** 插件给这件需求的提醒，去掉团队关掉的和插件已经不再给的。 */
async function fromPlugins(app: App, f: Facts, off: string[], assessed: Map<string, Assessed[]>, names: Map<string, string>, matcher: (plugin: string) => Matcher | Promise<Matcher>): Promise<Found[]> {
  return seqFlatMap(f.row.objects, async o => {
    const def = pluginObjectKind(o.kind), got = assessed.get(o.id)?.find(a => a.item === f.row.item.id);
    if (!def?.assess || !got) return [];
    return seqMap((got.list ?? []).filter(s => !off.includes(`${def.plugin}:${s.id}`)), async s => ({
      key: `${def.plugin}:${s.id}`, object: o.id, name: def.signals![s.id], label: s.label ?? def.signals![s.id], detail: s.detail ?? null, tone: s.tone ?? "warn", source: names.get(def.plugin) ?? def.plugin,
      people: s.people?.length ? await seqMap(s.people, async p => ({ id: p.id, name: personName(p), userId: (await matcher(def.plugin))(p) })) : whom(f, { who: "stage" }, o.stages),
      evidence: s.evidence ?? [], ...(s.since ? { since: s.since } : {}),
    }));
  });
}
/**
 * 需求单和跟着它来的开发单说的是同一种，就是一件事：只留开发单说的那条，写得更细。原来是另一张先说的，还算那一条（`object` 不变），
 * 不当成新出现的再提醒一遍。
 */
function once(found: Found[], rows: ObjectLine[], old: KeptSignal[]): Found[] {
  const via = new Map(rows.map(o => [o.id, o.follows?.id]));
  const above = (up: string | null, down: string | null) => { for (let o = via.get(down ?? ""); o; o = via.get(o)) if (o === up) return true; return false; };
  const kept = found.filter(s => !found.some(x => x.key === s.key && above(s.object, x.object)));
  const others = old.filter(o => !kept.some(s => sameSignal(o, s)));
  return kept.map(s => {
    const was = old.some(o => sameSignal(o, s)) ? undefined : others.find(o => o.key === s.key && (above(o.object, s.object) || above(s.object, o.object)));
    if (was) others.splice(others.indexOf(was), 1);
    return was ? { ...s, object: was.object } : s;
  });
}
/** 团队标准给的。单子现在读不到时不给新的，原来的留着；都结束了就没有。 */
function fromTeam(app: App, f: Facts, { own }: Standards, old: Stored): Found[] {
  if (f.basis.every(o => o.final)) return [];
  const held = f.basis.some(o => !!o.unreadable || !o.readAt);
  return own.flatMap(s => {
    const key = TEAM + s.id, before = old.signals.filter(x => x.key === key).map(({ since: _, seen: _seen, ...x }) => ({ ...x, name: s.name, label: s.name, tone: s.tone }));
    const hit = held ? undefined : judge(app, f, s, old.judged);
    return hit === undefined ? before : hit ? [{ key, object: null, name: s.name, label: s.name, tone: s.tone, source: "团队标准", rule: ruleOf(s), ...hit }] : [];
  });
}

const quoted = (list: Pick<Signal, "label">[]) => list.map(s => `「${s.label}」`).join("");
/** 把一件需求现在的提醒存下来。新出现和没有了的合成时间线上的一条；只是说明变了不写。 */
async function settle(app: App, spaceId: string, itemId: string, next: Found[], old: Stored, at: string, given: (s: KeptSignal) => boolean) {
  const signals = next.map((s): KeptSignal => { const was = old.signals.find(o => sameSignal(o, s)); return { ...s, since: was?.since ?? s.since ?? at, seen: was?.seen ?? at }; });
  if (sameJson(signals, old.signals)) return;
  const fresh = signals.filter(s => !old.signals.some(o => sameSignal(o, s))), gone = old.signals.filter(o => !signals.some(s => sameSignal(o, s)));
  await tx(app.db, async () => {
    await saveSignals(app, itemId, { ...old, signals, past: endSignals(old.past, gone, at, given) }, at);
    if (fresh.length || gone.length) await addItemEvent(app, itemId, "updated", [fresh.length && `有提醒${quoted(fresh)}`, gone.length && `提醒${quoted(gone)}没有了`].filter(Boolean).join("；"), "host");
  });
  if (fresh.length || gone.length) await app.emit({ type: "changed", entity: "item", id: itemId, spaceId });
  if (fresh.length) for (const told of extensions("signalsAppeared")) await told(app, { spaceId, itemId, signals: fresh });
}

const ASKING = 4;
/**
 * 算一遍一个空间里各件需求现在的提醒。`ask`：一句话的标准到了该问的就问模型；不问时用上次的回答。
 * 问模型要一会儿，设置可能改过，问完按现在的设置算。
 */
export async function refreshSignals(app: App, spaceId: string, { ask = true, now = new Date() } = {}) {
  const facts = await spaceFacts(app, spaceId, now);
  if (ask) {
    const { own } = (await trackingOf(app, spaceId)).standards, old = await storedSignals(app, spaceId);
    const due = await seqFilter(facts, async f => f.basis.some(o => !o.final) && f.basis.every(o => o.readAt && !o.unreadable) && await askDue(app, f, own, (old.get(f.row.item.id) ?? NOTHING).judged, now));
    await Promise.all(Array.from({ length: ASKING }, async () => dbTurn(async () => {
      for (let f = due.shift(); f; f = due.shift()) {
        const id = f.row.item.id, judged = await askStandards(app, f, own, (old.get(id) ?? NOTHING).judged, now);
        await saveSignals(app, id, { ...((await storedSignals(app, spaceId)).get(id) ?? NOTHING), judged }, now.toISOString());
      }
    })));
  }
  const { findPlugin } = await import("../../../../kernel/modules/plugins/registry.ts");
  const { standards } = await trackingOf(app, spaceId), stored = await storedSignals(app, spaceId), at = now.toISOString();
  const names = new Map<string, string>(), matchers = new Map<string, Matcher>();
  for (const f of facts) for (const o of f.row.objects) { const plugin = o.kind.split(":")[0]; names.set(plugin, findPlugin(plugin)?.manifest.name ?? plugin); }
  const matcher = async (plugin: string) => matchers.get(plugin) ?? matchers.set(plugin, await peopleMatcher(app, spaceId, plugin)).get(plugin)!;
  const assessed = new Map((await all<{ id: string; signals: string }>(app.db, `select distinct o.id,o.signals from flow_objects o join item_materials m on m.ref=o.id and m.kind='object' join items i on i.id=m.item_id
    where i.space_id=? and o.signals<>'{}'`, spaceId)).map(o => [o.id, assessedIn(o.signals)]));
  const given = stillGiven(standards);
  for (const f of facts) {
    const id = f.row.item.id, old = stored.get(id) ?? NOTHING;
    await settle(app, spaceId, id, [...once(await fromPlugins(app, f, standards.off, assessed, names, matcher), f.row.objects, old.signals), ...fromTeam(app, f, standards, old)], old, at, given);
  }
  // 结束了的、不再挂着单子的需求没有提醒，也不用再说一声。
  for (const [id, old] of stored) if (old.signals.length && !facts.some(f => f.row.item.id === id)) await saveSignals(app, id, { ...old, signals: [], past: endSignals(old.past, old.signals, at, given) }, at);
}

const active = new WeakMap<App, Promise<void>>();
/** 定时 object-poll 读完单子以后（loops/flows/module.ts）：有提醒可算的空间各算一遍。 */
export function signalRound(app: App, now = new Date()): Promise<void> {
  if (!moduleEnabled("tracking")) return Promise.resolve();
  const running = active.get(app);
  if (running) return running;
  const p = dbTurn(async () => {
    const spaces = await all<{ id: string; ready: number }>(app.db, `select i.space_id id, max(case when o.signals<>'{}' or s.item_id is not null then 1 else 0 end) ready
      from items i join item_materials m on m.item_id=i.id and m.kind='object' join flow_objects o on o.id=m.ref left join item_signals s on s.item_id=i.id group by i.space_id`);
    for (const s of spaces) if (s.ready || (await trackingOf(app, s.id)).standards.own.length) await refreshSignals(app, s.id, { now });
  }).finally(() => { if (active.get(app) === p) active.delete(app); });
  active.set(app, p);
  return p;
}
