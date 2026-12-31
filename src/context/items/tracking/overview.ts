import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { nameForOthers } from "../../../core/users.ts";
import { json } from "../../../core/util.ts";
import { capabilityAccess } from "../../../kernel/identity/capabilities.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { fullKind, pluginObjectKind } from "../../../kernel/modules/plugins/catalog/objects.ts";
import { itemProviders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import type { ExternalItem, PluginObjectFacts, PluginPerson, PluginWorkflow } from "../../../kernel/modules/plugins/types.ts";
import { itemAccess } from "../access.ts";
import { toItem, type ItemRow } from "../store.ts";
import { workdaysFrom } from "./days.ts";
import { includeRequests, RECENT, type RequestSummary } from "./local.ts";
import { leftOut } from "./linked.ts";
import { pluginOf } from "./login.ts";
import { peopleMatcher, personName, personOf, type Matcher } from "./people.ts";
import { OTHER, type Tracking } from "./schema.ts";
import { trackingOf } from "./settings.ts";
import { tierView, type Graded, type TierView } from "./classify.ts";
import { tiersOf } from "./tiers.ts";
import { signalViewer, type SignalView } from "./signals/store.ts";

/**
 * 一个空间的总览（docs/v2/loops/team-tracking.md 2.2、第 10 节）：已受理的本地事项、挂有外部对象的事项各一行，阶段照外部系统原样，
 * 按团队分的列归类。只摆事实，不判断正常不正常；提醒是插件和团队给的，这里照样带上。刚结束的留一周，看得到上线了什么。
 *
 * 谁看得到什么都在这里定：团队订阅带来的单子，进得去空间的人都看得到外部单子本身（登录就是为团队借的）；
 * 事项里的东西（事项页、挂上的别的对象）和不是团队订阅来的事项，要对它有“看别人的事项”。
 */


type Row = ItemRow & {
  o_id: string; o_kind: string; o_key: string; o_title: string; o_status: string; o_link: string; o_workflow: string; o_facts: string;
  o_via: string | null; o_read_at: string | null; o_unreadable_at: string | null; o_error: string | null; team: number; provider: string | null; external_key: string | null; snapshot: string | null;
} & Graded;
export type Person = { id: string; name: string; userId: string | null };
export type StageView = {
  id: string; label: string; group: string | null; since: string | null; due: string | null; owners: Person[];
  /** 停了几个工作日；外部系统没说什么时候到这一段的，算不出来。 */
  stayedDays: number | null;
  /** 归到哪一列：`columns` 里的 key，没归上的是 `other`。 */
  column: string;
};
export type ObjectLine = {
  id: string; kind: string; kindLabel: string; key: string; title: string; link: string;
  /** 这件事项就是由这张单子导入来的；别的是后来挂上的。 */
  own: boolean;
  /** 跟着哪张单子自动挂上的（linked.ts）；有人挂的为 null。 */
  follows: { id: string; kindLabel: string; title: string } | null;
  status: string; statusLabel: string; final: boolean; workflow: { id: string; label: string } | null; stages: StageView[];
  people: (Person & { role: string })[]; dueAt: string | null; releaseAt: string | null;
  blockers: NonNullable<PluginObjectFacts["blockers"]>; chats: NonNullable<PluginObjectFacts["chats"]>;
  /** 外部系统里和它有关系的单子；`status` 是这件事项也挂着它时读到的，没挂过为 null。 */
  links: { kind: string; kindLabel: string; key: string; title: string; url: string | null; status: { label: string; final: boolean } | null; /** 要等它结束。 */ waits?: true }[];
  /** 它关联的单子里，到了上限还没跟的有几张。 */
  leftOut: number;
  /** 数据截至几点；从没读到过是 null。 */
  readAt: string | null;
  unreadable: { since: string; error: string } | null;
};
export type OverviewRow = {
  /** `canOpen` 为假：读者没有“看别人的事项”，标题用外部单子的，事项自己的几样都空着，也不能链到事项页。 */
  item: { id: string; title: string; canOpen: boolean; canEdit: boolean; status: string | null; dueAt: string | null; parentId: string | null };
  /** 团队订阅来的是单子上的负责人对应到的成员，没写或没对应上为 null；别的事项是事项归谁。 */
  owner: { id: string; name: string } | null;
  /** 外部单子上的负责人，还没对应到成员时才有。 */
  unmatchedOwner: { id: string; name: string } | null;
  /** 现在在哪几个阶段、归哪几列：看它自己的那张单子；不是导入来的事项，看挂着的还没结束的对象。 */
  stages: StageView[]; columns: string[]; objects: ObjectLine[]; readAt: string | null; unreadable: boolean;
  tier: TierView | null;
  request?: RequestSummary;
  /** 插件和团队标准现在给的提醒（signals/）；谁都没给就是空的，不写正常不正常。读不到时是最后读到那时候的。 */
  signals: SignalView[];
};
type Stage = { id: string; label: string; group: string | null };
/** 这个空间的单子会走到的阶段：归在哪一列，现在有几张在上面。 */
export type KnownStage = Stage & { kind: string; kindLabel: string; workflow: string | null; column: string; count: number };

const kindLabel = (kind: string) => pluginObjectKind(kind)?.label ?? kind;
const statusOf = (r: Row) => {
  const def = pluginObjectKind(r.o_kind);
  return { label: r.o_status ? def?.statuses[r.o_status] ?? r.o_status : "还没读到", final: !!def?.final.includes(r.o_status) };
};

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

/** 事项归哪几列、有没有提醒，看它自己的那张单子；不是导入来的，看有人挂上的里还没结束的那些。自动跟上来的不算。 */
export function basisOf<T extends Pick<ObjectLine, "own" | "final" | "follows">>(objects: T[]) {
  const own = objects.filter(o => o.own), placed = objects.filter(o => !o.follows), open = placed.filter(o => !o.final);
  return own.length ? own : open.length ? open : placed;
}

/** `attached`：同一件事项挂着的全部对象，关联的单子从这里知道现在的状态。 */
async function objectLine(r: Row, columns: Tracking["columns"], person: (p: PluginPerson) => Person, stayed: (since: string) => number | Promise<number>, attached: Row[], out: Map<string, number>): Promise<ObjectLine & { known: Stage[] }> {
  const facts = json<PluginObjectFacts>(r.o_facts, {}), from = attached.find(o => o.o_id === r.o_via), { label: statusLabel, final } = statusOf(r);
  const w = json<Partial<PluginWorkflow>>(r.o_workflow, {}), workflow = w.id ? w as PluginWorkflow : null;
  const known = r.o_status ? stagesOf(r.o_kind, workflow) : [];
  const now = facts.stages?.length ? facts.stages : r.o_status ? [{ id: r.o_status }] : [];
  const stages = await seqMap(now, async (s: NonNullable<PluginObjectFacts["stages"]>[number]): Promise<StageView> => {
    const stage = known.find(k => k.id === s.id) ?? { id: s.id, label: facts.stages?.length ? s.id : statusLabel, group: null };
    return { ...stage, since: s.since ?? null, due: s.due ?? null, owners: (s.owners ?? []).map(person), column: columnOf(columns, stage), stayedDays: s.since ? await stayed(s.since) : null };
  });
  return {
    id: r.o_id, kind: r.o_kind, kindLabel: kindLabel(r.o_kind), key: r.o_key, title: r.o_title, link: r.o_link, own: ownTicket(r),
    follows: from ? { id: from.o_id, kindLabel: kindLabel(from.o_kind), title: from.o_title } : null, leftOut: out.get(r.o_id) ?? 0,
    status: r.o_status, statusLabel, final, workflow: workflow && { id: workflow.id, label: workflow.label }, stages,
    people: (facts.people ?? []).map(p => ({ ...person(p), role: p.role })), dueAt: facts.dueAt ?? null, releaseAt: facts.releaseAt ?? null,
    blockers: facts.blockers ?? [], chats: facts.chats ?? [],
    links: (facts.links ?? []).map(l => {
      const kind = fullKind(r.o_kind, l.kind), row = attached.find(o => o.o_kind === kind && o.o_key === l.key);
      return { kind, kindLabel: pluginObjectKind(kind)?.label ?? l.label ?? "关联", key: l.key, title: l.title ?? l.key, url: l.url ?? null, status: row ? statusOf(row) : null, ...(l.waits ? { waits: true as const } : {}) };
    }),
    readAt: r.o_read_at, unreadable: r.o_unreadable_at ? { since: r.o_unreadable_at, error: r.o_error ?? "" } : null, known,
  };
}

/** 列和阶段也只从读者看得到的行里来。`reader` 为 null 只查外部单据，供配置、推送和统计使用。 */
export async function trackingOverview(app: App, spaceId: string, reader: string | null, at = Date.now()) {
  const levels = await tiersOf(app, spaceId);
  const { columns } = await trackingOf(app, spaceId), access = reader === null ? null : await capabilityAccess(app, reader);
  const inside = reader === null || await can(app, reader, "space.read", spaceId);
  const items = new Map<string, Row[]>();
  for (const r of await all<Row>(app.db, `select i.*, o.id o_id,o.kind o_kind,o.key o_key,o.title o_title,o.status o_status,o.link o_link,o.workflow o_workflow,o.facts o_facts,m.via o_via,
      o.read_at o_read_at,o.unreadable_at o_unreadable_at,o.error o_error, l.provider, l.external_key, l.snapshot,
      case when t.scope='space' and t.space_id=i.space_id then 1 else 0 end team
    from items i join item_materials m on m.item_id=i.id and m.kind='object' join flow_objects o on o.id=m.ref
    left join external_item_links l on l.item_id=i.id left join item_provider_targets t on t.id=l.target_id
    where i.space_id=? and i.status not in ('candidate','cancelled','expired') and (i.status<>'done' or i.closed_at>?)
    order by i.created_at desc, i.id, case when m.via is null then 0 else 1 end, m.id`, spaceId, new Date(at - RECENT).toISOString())) items.set(r.id, [...(items.get(r.id) ?? []), r]);
  const matchers = new Map<string, Matcher>();
  const matcher = async (plugin: string) => {
    if (!matchers.has(plugin)) matchers.set(plugin, await peopleMatcher(app, spaceId, plugin));
    return matchers.get(plugin)!;
  };
  const stages = new Map<string, KnownStage>(), result: OverviewRow[] = [], signals = await signalViewer(app, spaceId, reader);
  for (const attached of items.values()) {
    const r = attached[0], canOpen = reader === null || !closedClassOf("items", r) && await itemAccess(app, reader, toItem(r), "read", access!);
    const shown = canOpen ? attached : inside && r.team ? attached.filter(ownTicket) : [];
    if (!shown.length) continue;
    const out = await leftOut(app, r.id, attached.map(o => ({ id: o.o_id, kind: o.o_kind, title: o.o_title, via: o.o_via, links: json<PluginObjectFacts>(o.o_facts, {}).links ?? [] })));
    const found = await seqMap(shown, async o => {
      const match = await matcher(o.o_kind.split(":")[0]);
      return objectLine(o, columns, p => ({ id: p.id, name: personName(p), userId: match(p) }), since => workdaysFrom(app, since, new Date(at)), attached, out);
    });
    const item = toItem(r), p = r.snapshot ? personOf((JSON.parse(r.snapshot) as ExternalItem).assignee) : null;
    const member = p && (await matcher(pluginOf(r.provider!)))(p), owner = r.team ? member : item.userId;
    const basis = basisOf(found);
    // 流程里的阶段全列出来：外部系统新加了一个，还没有单子走到那里也看得到它没归列。
    for (const o of basis) for (const s of [...o.known, ...o.stages]) {
      const key = JSON.stringify([o.kind, o.workflow?.id, s.id]);
      if (!stages.has(key)) stages.set(key, { id: s.id, label: s.label, group: s.group, kind: o.kind, kindLabel: o.kindLabel, workflow: o.workflow?.label ?? null, column: columnOf(columns, s), count: 0 });
      if (o.stages.includes(s as StageView)) stages.get(key)!.count++;
    }
    // 读没读到看人挂上的；自动跟上的有一张读不到，标在它自己那一行，不算整件读不到。
    const placed = found.filter(o => !o.follows), read = placed.map(o => o.readAt), now = basis.flatMap(o => o.stages);
    result.push({
      item: canOpen ? { id: item.id, title: item.title, canOpen, canEdit: reader === null || await itemAccess(app, reader, item, "write", access!), status: item.status, dueAt: item.dueAt, parentId: item.parentId }
        : { id: item.id, title: found[0].title, canOpen, canEdit: false, status: null, dueAt: null, parentId: null },
      owner: owner ? { id: owner, name: await nameForOthers(app, owner) } : null,
      unmatchedOwner: p && !member ? { id: p.id, name: personName(p) } : null,
      // 单子绑了哪几个群，只给打得开事项的人。
      objects: found.map(({ known: _, ...o }) => (canOpen ? o : { ...o, chats: [] })),
      stages: now, columns: [...new Set(now.map(s => s.column))],
      readAt: read.includes(null) ? null : (read as string[]).reduce((a, b) => (a < b ? a : b)),
      unreadable: placed.some(o => !!o.unreadable),
      tier: await tierView(app, r, levels),
      signals: signals(item.id, canOpen),
    });
  }
  const known = [...stages.values()], unassigned = known.filter(s => s.column === OTHER);
  const names = columns.length ? columns.map(c => c.name) : [...new Set(known.filter(s => result.some(r => r.columns.includes(s.column))).map(s => s.column))];
  let localColumn = "@local";
  while (names.includes(localColumn)) localColumn += "_";
  const local = reader && inside ? await includeRequests(app, spaceId, reader, result, levels, at, localColumn) : 0;
  return {
    /** 看板从左到右；没配列时按插件给的分组和先后。 */
    columns: [...(local ? [{ key: localColumn, name: "本地需求" }] : []), ...names.map(key => ({ key, name: key })), ...(unassigned.some(s => s.count) ? [{ key: OTHER, name: "其他" }] : [])],
    rows: result, stages: known, unassigned,
    /** 现在用的几级，按级别筛用。 */
    tiers: levels.tiers.map(t => ({ id: t.id, label: t.label })),
  };
}
