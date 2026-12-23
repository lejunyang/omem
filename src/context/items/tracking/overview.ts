import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { nameForOthers } from "../../../core/users.ts";
import { json } from "../../../core/util.ts";
import { capabilityAccess } from "../../../kernel/identity/capabilities.ts";
import { pluginObjectKind } from "../../../kernel/modules/plugins/catalog/objects.ts";
import { itemProviders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import type { ExternalItem, PluginObjectFacts, PluginPerson, PluginWorkflow } from "../../../kernel/modules/plugins/types.ts";
import { itemAccess } from "../access.ts";
import { toItem, type ItemRow } from "../store.ts";
import { pluginOf } from "./login.ts";
import { peopleMatcher, personName, personOf, type Matcher } from "./people.ts";
import { OTHER, type Tracking } from "./schema.ts";
import { trackingOf } from "./settings.ts";
import { tierView, type Graded, type TierView } from "./classify.ts";
import { tiersOf } from "./tiers.ts";

/**
 * 一个空间的总览（docs/v2/loops/team-tracking.md 2.2、第 10 节）：每件挂着外部对象的事项一行，阶段照外部系统原样，
 * 按团队分的列归类。只摆事实，不判断正常不正常。刚结束的留一周，看得到上线了什么。
 */
const ENDED_MS = 7 * 86_400_000;

type Row = ItemRow & {
  o_id: string; o_kind: string; o_key: string; o_title: string; o_status: string; o_link: string; o_workflow: string; o_facts: string;
  o_read_at: string | null; o_unreadable_at: string | null; o_error: string | null; provider: string | null; external_key: string | null; snapshot: string | null;
} & Graded;
export type Person = { id: string; name: string; userId: string | null };
export type StageView = {
  id: string; label: string; group: string | null; since: string | null; due: string | null; owners: Person[];
  /** 归到哪一列：`columns` 里的 key，没归上的是 `other`。 */
  column: string;
};
export type ObjectLine = {
  id: string; kind: string; kindLabel: string; key: string; title: string; link: string;
  /** 这件事项就是由这张单子导入来的；别的是后来挂上的。 */
  own: boolean; status: string; statusLabel: string; final: boolean; workflow: { id: string; label: string } | null; stages: StageView[];
  people: (Person & { role: string })[]; dueAt: string | null; releaseAt: string | null;
  blockers: NonNullable<PluginObjectFacts["blockers"]>; chats: NonNullable<PluginObjectFacts["chats"]>;
  links: { kind: string; kindLabel: string; key: string; title: string; url: string | null }[];
  /** 数据截至几点；从没读到过是 null。 */
  readAt: string | null;
  unreadable: { since: string; error: string } | null;
};
export type OverviewRow = {
  item: { id: string; title: string; status: string; dueAt: string | null; parentId: string | null };
  owner: { id: string; name: string };
  /** 外部单子上的负责人，还没对应到成员时才有。 */
  unmatchedOwner: { id: string; name: string } | null;
  objects: ObjectLine[]; columns: string[]; readAt: string | null; unreadable: boolean;
  tier: TierView | null;
};
type Stage = { id: string; label: string; group: string | null };
/** 这个空间的单子会走到的阶段：归在哪一列，现在有几张在上面。 */
export type KnownStage = Stage & { kind: string; kindLabel: string; workflow: string | null; column: string; count: number };

const fullKind = (kind: string, of: string) => (of.includes(":") ? of : `${kind.split(":")[0]}:${of}`);
const kindLabel = (kind: string) => pluginObjectKind(kind)?.label ?? kind;

/** 一种对象在外部系统里有哪些阶段；没给流程时每个状态算一个。 */
function stagesOf(kind: string, workflow: PluginWorkflow | null): Stage[] {
  if (workflow) return workflow.stages.map(s => ({ id: s.id, label: s.label, group: s.group ?? null }));
  return Object.entries(pluginObjectKind(kind)?.statuses ?? {}).map(([id, label]) => ({ id, label, group: null }));
}
/** 阶段归哪一列。没配列时按插件给的分组，没有分组就各自一列。 */
function columnOf(columns: Tracking["columns"], s: Stage) {
  if (!columns.length) return s.group ?? s.label;
  return (columns.find(c => c.stages.includes(s.id)) ?? columns.find(c => !!s.group && c.stages.includes(s.group)))?.name ?? OTHER;
}

/** 这个对象就是事项导入来的那张单子。 */
const ownTicket = (r: Row) => !!r.provider && r.external_key === r.o_key && r.o_kind === `${pluginOf(r.provider)}:${itemProviders.get(r.provider)?.def.object}`;

function objectLine(r: Row, columns: Tracking["columns"], person: (p: PluginPerson) => Person): ObjectLine & { known: Stage[] } {
  const def = pluginObjectKind(r.o_kind), facts = json<PluginObjectFacts>(r.o_facts, {});
  const w = json<Partial<PluginWorkflow>>(r.o_workflow, {}), workflow = w.id ? w as PluginWorkflow : null;
  const known = r.o_status ? stagesOf(r.o_kind, workflow) : [], statusLabel = r.o_status ? def?.statuses[r.o_status] ?? r.o_status : "还没读到";
  const now = facts.stages?.length ? facts.stages : r.o_status ? [{ id: r.o_status }] : [];
  const stages = now.map((s: NonNullable<PluginObjectFacts["stages"]>[number]): StageView => {
    const stage = known.find(k => k.id === s.id) ?? { id: s.id, label: facts.stages?.length ? s.id : statusLabel, group: null };
    return { ...stage, since: s.since ?? null, due: s.due ?? null, owners: (s.owners ?? []).map(person), column: columnOf(columns, stage) };
  });
  return {
    id: r.o_id, kind: r.o_kind, kindLabel: kindLabel(r.o_kind), key: r.o_key, title: r.o_title, link: r.o_link, own: ownTicket(r),
    status: r.o_status, statusLabel, final: !!def?.final.includes(r.o_status), workflow: workflow && { id: workflow.id, label: workflow.label }, stages,
    people: (facts.people ?? []).map(p => ({ ...person(p), role: p.role })), dueAt: facts.dueAt ?? null, releaseAt: facts.releaseAt ?? null,
    blockers: facts.blockers ?? [], chats: facts.chats ?? [],
    links: (facts.links ?? []).map(l => { const kind = fullKind(r.o_kind, l.kind); return { kind, kindLabel: kindLabel(kind), key: l.key, title: l.title ?? l.key, url: l.url ?? null }; }),
    readAt: r.o_read_at, unreadable: r.o_unreadable_at ? { since: r.o_unreadable_at, error: r.o_error ?? "" } : null, known,
  };
}

/** 读者只看到他读得到的事项；列和阶段也只从这些事项里来。`reader` 为 null 是整个空间，只给设置页取阶段清单用。 */
export function trackingOverview(app: App, spaceId: string, reader: string | null, at = Date.now()) {
  const levels = tiersOf(app, spaceId);
  const { columns } = trackingOf(app, spaceId), access = reader === null ? null : capabilityAccess(app, reader);
  const rows = all<Row>(app.db, `select i.*, o.id o_id,o.kind o_kind,o.key o_key,o.title o_title,o.status o_status,o.link o_link,o.workflow o_workflow,o.facts o_facts,
      o.read_at o_read_at,o.unreadable_at o_unreadable_at,o.error o_error, l.provider, l.external_key, l.snapshot
    from items i join item_materials m on m.item_id=i.id and m.kind='object' join flow_objects o on o.id=m.ref
    left join external_item_links l on l.item_id=i.id
    where i.space_id=? and i.status not in ('candidate','cancelled','expired') and (i.status<>'done' or i.closed_at>?)
    order by i.created_at desc, i.id, m.id`, spaceId, new Date(at - ENDED_MS).toISOString())
    .filter(r => reader === null || itemAccess(app, reader, { userId: r.user_id, spaceId: r.space_id }, "read", access!));
  const matchers = new Map<string, Matcher>();
  const matcher = (plugin: string) => {
    if (!matchers.has(plugin)) matchers.set(plugin, peopleMatcher(app, spaceId, plugin));
    return matchers.get(plugin)!;
  };
  const lines = new Map<string, ReturnType<typeof objectLine>[]>(), first = new Map<string, Row>();
  for (const r of rows) {
    const match = matcher(r.o_kind.split(":")[0]);
    lines.set(r.id, [...(lines.get(r.id) ?? []), objectLine(r, columns, p => ({ id: p.id, name: personName(p), userId: match(p) }))]);
    if (!first.has(r.id)) first.set(r.id, r);
  }
  const stages = new Map<string, KnownStage>(), result: OverviewRow[] = [];
  for (const [id, found] of lines) {
    const r = first.get(id)!, item = toItem(r), p = r.snapshot ? personOf((JSON.parse(r.snapshot) as ExternalItem).assignee) : null;
    // 事项归哪几列看它自己的那张单子；不是导入来的，看还没结束的那些。
    const own = found.filter(o => o.own), open = found.filter(o => !o.final);
    const basis = own.length ? own : open.length ? open : found;
    // 流程里的阶段全列出来：外部系统新加了一个，还没有单子走到那里也看得到它没归列。
    for (const o of basis) for (const s of [...o.known, ...o.stages]) {
      const key = JSON.stringify([o.kind, o.workflow?.id, s.id]);
      if (!stages.has(key)) stages.set(key, { id: s.id, label: s.label, group: s.group, kind: o.kind, kindLabel: o.kindLabel, workflow: o.workflow?.label ?? null, column: columnOf(columns, s), count: 0 });
      if (o.stages.includes(s as StageView)) stages.get(key)!.count++;
    }
    const read = found.map(o => o.readAt);
    result.push({
      item: { id: item.id, title: item.title, status: item.status, dueAt: item.dueAt, parentId: item.parentId },
      owner: { id: item.userId, name: nameForOthers(app, item.userId) },
      unmatchedOwner: p && !matcher(pluginOf(r.provider!))(p) ? { id: p.id, name: personName(p) } : null,
      objects: found.map(({ known: _, ...o }) => o),
      columns: [...new Set(basis.flatMap(o => o.stages.map(s => s.column)))],
      readAt: read.includes(null) ? null : (read as string[]).reduce((a, b) => (a < b ? a : b)),
      unreadable: found.some(o => !!o.unreadable),
      tier: tierView(app, r, levels),
    });
  }
  const known = [...stages.values()], unassigned = known.filter(s => s.column === OTHER);
  const names = columns.length ? columns.map(c => c.name) : [...new Set(known.filter(s => result.some(r => r.columns.includes(s.column))).map(s => s.column))];
  return {
    /** 看板从左到右；没配列时按插件给的分组和先后。 */
    columns: [...names.map(key => ({ key, name: key })), ...(unassigned.some(s => s.count) ? [{ key: OTHER, name: "其他" }] : [])],
    rows: result, stages: known, unassigned,
    /** 现在用的几级，按级别筛用。 */
    tiers: levels.tiers.map(t => ({ id: t.id, label: t.label })),
  };
}
