import { seqFlatMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { nameForOthers } from "../../../core/users.ts";
import { HttpError, truncate, zonedParts, zoneMidnight } from "../../../core/util.ts";
import type { Item } from "../../../context/items/store.ts";
import { accountOf } from "../../../context/items/tracking/people.ts";
import { remoteAddress } from "../../../kernel/agent/git/git-host.ts";
import type { UiField } from "../../../kernel/asks/ui-blocks.ts";
import type { PluginCreateField } from "../../../kernel/modules/plugins/types.ts";
import { latestCodeWork } from "../objects.ts";
import type { Creatable } from "../plugins/object-create.ts";
import { objectsOfKind } from "../plugins/objects.ts";

/** 一件需求说清楚了的几样，和照它起草的单子（docs/v2/loops/team-tracking.md 3.2）。 */
export type Facts = { title: string; detail: string; done: string; due: string | null; ownerId: string; requesterId: string | null; spaceId: string };
export type Values = Record<string, string | number>;
/** `own`：他在卡上自己填的几个字段，需求后来变了也照他填的。 */
export type Ticket = { kind: string; values: Values; own: string[] };

const DONE = "\n\n怎么算做完：";
export const composeDetail = (f: Pick<Facts, "detail" | "done">) => `${f.detail}${DONE}${f.done}`;
export const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** 截止写到那一天结束；读回来是哪一天。 */
export const dueAtOf = (app: App, day: string | null) => day && new Date(zoneMidnight(day, app.config.timezone).getTime() + 86_340_000).toISOString();
const dueDay = (app: App, dueAt: string | null) => !dueAt || DAY.test(dueAt) ? dueAt : zonedParts(dueAt, app.config.timezone).date;
/** 受理时记在时间线上的那一条，`actor` 是谁提的；不是受理来的没有。 */
export const requesterOf = async (app: App, itemId: string) => (await one<{ actor: string }>(app.db, "select actor from item_events where item_id=? and kind='request' order by id limit 1", itemId))?.actor ?? null;
export async function factsOf(app: App, item: Item): Promise<Facts> {
  const at = item.detail.lastIndexOf(DONE);
  return { title: item.title, detail: at < 0 ? item.detail : item.detail.slice(0, at), done: at < 0 ? "" : item.detail.slice(at + DONE.length), due: dueDay(app, item.dueAt), ownerId: item.userId, requesterId: await requesterOf(app, item.id), spaceId: item.spaceId };
}

/** 事项走到那一步才有的：编码交办的分支和仓库、挂着的另一种单子。 */
const late = (f: PluginCreateField) => f.from === "branch" || f.from === "repo" || !!f.from?.startsWith("object:");
async function lateValue(app: App, def: Creatable, f: PluginCreateField, item: Item): Promise<string | undefined> {
  if (f.from!.startsWith("object:")) {
    const { rows, together } = await objectsOfKind(app, item.id, `${def.plugin}:${f.from!.slice("object:".length)}`);
    // 自动跟上来好几张的，不替人挑填哪一张。
    return together && rows.length > 1 ? undefined : rows.at(-1)?.key;
  }
  const repo = (await latestCodeWork(app, item))?.repos.find((r) => r.branch);
  if (!repo) return undefined;
  const root = f.from === "repo" ? (await findSpace(app, repo.space))?.rootPath : null;
  return f.from === "branch" ? repo.branch! : root ? remoteAddress(root, "origin", false) ?? undefined : undefined;
}
async function plain(app: App, def: Creatable, f: PluginCreateField, facts: Facts): Promise<string | undefined> {
  switch (f.from) {
    case "title": case "detail": case "done": return facts[f.from] || undefined;
    case "due": return facts.due ?? undefined;
    case "owner": return await accountOf(app, facts.spaceId, def.plugin, facts.ownerId) ?? undefined;
    case "requester": return (facts.requesterId && await accountOf(app, facts.spaceId, def.plugin, facts.requesterId)) || undefined;
  }
}

export type Draft = Ticket & {
  /** 还要等的几样，等齐了才建。 */
  waits: PluginCreateField[];
  /** 必填、又没有来处的，要人填。 */
  missing: PluginCreateField[];
};
/** `item` 为空是还没建事项：要等的都先等着。`agreed`：上次同意的，他自己填的几个字段沿用。 */
export async function draftTicket(app: App, def: Creatable, facts: Facts, item: Item | null, agreed?: Ticket): Promise<Draft> {
  const draft: Draft = { kind: def.kind, values: {}, own: agreed?.own ?? [], waits: [], missing: [] };
  for (const f of def.create.fields) {
    const later = late(f), value = draft.own.includes(f.id) ? agreed!.values[f.id] : (later ? item && await lateValue(app, def, f, item) : await plain(app, def, f, facts)) ?? f.default;
    if (value !== undefined && value !== null && (f.type !== "choice" || f.options!.some((o) => o.value === value))) draft.values[f.id] = f.type === "number" ? Number(value) : value;
    else if (f.required) (later ? draft.waits : draft.missing).push(f);
  }
  return draft;
}
/** 现在要填的和他同意过的不一样的字段；等来的那几样在卡上写明了怎么来，不算。 */
export const changedFields = (def: Creatable, draft: Draft, agreed: Ticket) => def.create.fields.filter((f) => !late(f) && draft.values[f.id] !== agreed.values[f.id]);

const WAIT_FOR: Record<string, string> = { branch: "等有了分支", repo: "等定了仓库" };
const waitText = (f: PluginCreateField) => `${WAIT_FOR[f.from ?? ""] ?? "等前面的单子建好"}再填`;
export const waitsText = (fields: PluginCreateField[]) => [...new Set(fields.map((f) => WAIT_FOR[f.from ?? ""] ?? "等前面的单子建好"))].join("、");
async function shown(app: App, f: PluginCreateField, value: string | number, facts: Facts) {
  const who = f.from === "owner" ? facts.ownerId : f.from === "requester" ? facts.requesterId : null;
  const text = f.type === "choice" ? f.options!.find((o) => o.value === value)?.label ?? value : truncate(String(value).replace(/\s+/g, " "), 200);
  return who ? `${await nameForOthers(app, who)}（${text}）` : text;
}
/** 卡上写明这张单子的每个字段。 */
export const ticketLines = (app: App, def: Creatable, draft: Draft, facts: Facts) => seqFlatMap(def.create.fields, async (f) => {
  const value = draft.values[f.id];
  if (value !== undefined) return [`- ${f.label}：${await shown(app, f, value, facts)}`];
  return late(f) ? [`- ${f.label}：${waitText(f)}`] : [`- ${f.label}：${f.required ? "要你填" : "空着"}`];
});

// ------------------------------------------------------------------ 卡片上的字段

/** 让人改的字段：`all` 是除了要等的都能改，否则只有不跟着需求走的那几个（自己的、有默认值的、没有来处的）。 */
export function ticketFields(def: Creatable, draft: Draft, prefix: string, all: boolean): UiField[] {
  return def.create.fields.filter((f) => !late(f) && (all || !f.from || draft.missing.includes(f) || draft.own.includes(f.id))).map((f): UiField => {
    const value = draft.values[f.id], base = { id: `${prefix}${f.id}`, label: `${def.label}的${f.label}`, required: !!f.required };
    switch (f.type) {
      case "number": return { ...base, type: "number", ...(value === undefined ? {} : { default: Number(value) }) };
      case "choice": return { ...base, type: "choice", options: f.options!.map((o) => o.label), ...(value === undefined ? {} : { default: f.options!.find((o) => o.value === value)!.label }) };
      case "date": return value === undefined ? { ...base, type: "date" } : { ...base, type: "text", default: String(value), help: "写成 2026-12-30 这样" };
      default: return { ...base, type: f.type, ...(value === undefined ? {} : { default: String(value) }) };
    }
  });
}
/** 他在卡上填的：和起草的不一样的记成他自己填的。 */
export function readTicket(def: Creatable, draft: Draft, prefix: string, filled: Record<string, unknown>, all: boolean): Ticket {
  const values = { ...draft.values }, own = new Set(draft.own);
  for (const ui of ticketFields(def, draft, prefix, all)) {
    const f = def.create.fields.find((x) => `${prefix}${x.id}` === ui.id)!, raw = filled[ui.id] as string | number | undefined;
    const value = f.type === "choice" ? f.options!.find((o) => o.label === raw)?.value : raw;
    if (f.type === "date" && value !== undefined && !DAY.test(String(value))) throw new HttpError(400, `「${ui.label}」写成 2026-12-30 这样`);
    if (value === draft.values[f.id]) continue;
    if (value === undefined) delete values[f.id]; else values[f.id] = value;
    own.add(f.id);
  }
  return { kind: def.kind, values, own: [...own] };
}
