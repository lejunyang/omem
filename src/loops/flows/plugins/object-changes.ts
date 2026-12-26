import type { App } from "../../../core/app.ts";
import { localStamp } from "../../../core/util.ts";
import { recordChange, type ChangeType } from "../../../context/items/changes/changes.ts";
import type { RegisteredObject } from "../../../kernel/modules/plugins/catalog/objects.ts";
import type { PluginObjectFacts, PluginWorkflow } from "../../../kernel/modules/plugins/types.ts";

/** 一次读到的样子里，和上次比要告诉人的几样：状态、所在的阶段、负责人、截止。 */
export type Seen = { status: string; facts: PluginObjectFacts; workflow: PluginWorkflow | null };
export type ObjectDiff = { text: string; type: ChangeType };

const stages = (s: Seen) => new Map((s.facts.stages ?? []).map(x => [x.id, s.workflow?.stages.find(w => w.id === x.id)?.label ?? x.id]));
/** 各阶段上写的负责人；都没写时看单子上的人。 */
function owners(s: Seen) {
  const on = (s.facts.stages ?? []).flatMap(x => x.owners ?? []);
  return new Map((on.length ? on : s.facts.people ?? []).map(p => [p.id, p.name ?? p.id]));
}
const due = (app: App, s: Seen) => s.facts.dueAt && (s.facts.dueAt.length > 10 ? localStamp(s.facts.dueAt, app.config.timezone) : s.facts.dueAt);
const names = (m: Map<string, string>) => [...m.values()].join("、") || "无";
const moved = (a: Map<string, string>, b: Map<string, string>) => a.size !== b.size || [...a.keys()].some(k => !b.has(k));

/** 和上次读到的比。上次还没有事实（插件刚开始给）时只比状态。 */
export function diffObject(app: App, def: RegisteredObject, old: Seen, next: Seen): ObjectDiff | null {
  const parts: string[] = [];
  let type: ChangeType | null = null;
  if (old.status !== next.status) {
    parts.push(`${def.statuses[old.status] ?? old.status} → ${def.statuses[next.status]}`);
    type = "stage";
  }
  if (Object.keys(old.facts).length) {
    if (moved(stages(old), stages(next))) { parts.push(`阶段：${names(stages(old))} → ${names(stages(next))}`); type = "stage"; }
    if (moved(owners(old), owners(next))) { parts.push(`负责人：${names(owners(old))} → ${names(owners(next))}`); type ??= "owner"; }
    if (old.facts.dueAt !== next.facts.dueAt) { parts.push(`截止：${due(app, old) ?? "无"} → ${due(app, next) ?? "无"}`); type ??= "deadline"; }
  }
  return type && { text: parts.join("；"), type };
}

/** 记进每件关联事项的变化：上级线的时间线、线上的人收到的变化和“要不要重看这条线”都从这里取。 */
export async function recordObjectChange(app: App, id: string, itemIds: string[], at: string, summary: string, type: ChangeType) {
  for (const itemId of itemIds) await recordChange(app, { itemId, type, summary, origin: "object", source: `object:${id}@${at}` });
}
