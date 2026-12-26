import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { decisionReady } from "../../../../kernel/asks/decision.ts";
import { pluginObjectKind, pluginObjectKinds } from "../../../../kernel/modules/plugins/catalog/objects.ts";
import type { KnownStage, OverviewRow } from "../overview.ts";
import { OTHER } from "../schema.ts";
import { trackingOf } from "../settings.ts";
import { CODING } from "./facts.ts";
import { TASK } from "./judge.ts";
import { FIELDS, partsOf, type Condition, type Field, type Part, type Standard } from "./schema.ts";
import { assessedIn } from "./round.ts";

/** 设置“标准”那一块要用的（docs/v2/loops/team-tracking.md 第 7 节）：插件给哪几种提醒，写固定条件时能选什么，条件怎么说成一句话。 */
const LABELS: Record<Field, string> = {
  stage: "现在的阶段", column: "现在在哪一列", stayedDays: "在这个阶段停了几个工作日", stageDueIn: "离这个阶段的计划日期还有几天", dueIn: "离截止还有几天", quietDays: "几个工作日没有新进展",
  linked: "关联的单子", linkedStatus: "关联单子的状态", blocked: "没解除的卡点", waiting: "在等的人", coding: "交给 AI 的编码",
};
const CODINGS = { none: "没有交办", ...CODING };
/** 选得出来的几样：阶段、列、单子和它的状态、编码到哪一步。 */
export function choicesOf(stages: KnownStage[]) {
  const kinds = pluginObjectKinds();
  return {
    stage: [...new Set(stages.map(s => s.id))].map(id => ({ id, label: [...new Set(stages.filter(s => s.id === id).map(s => s.label))].join(" / ") })),
    column: [...new Set(stages.map(s => s.column))].map(id => ({ id, label: id === OTHER ? "其他" : id })),
    linked: kinds.map(k => ({ id: k.kind, label: k.label })),
    linkedStatus: kinds.flatMap(k => Object.entries(k.statuses).map(([id, label]) => ({ id: `${k.kind}/${id}`, label: `${k.label}：${label}` }))),
    coding: Object.entries(CODINGS).map(([id, label]) => ({ id, label })),
  };
}
export type Choices = ReturnType<typeof choicesOf>;

export async function standardOptions(app: App, spaceId: string, { stages, rows }: { stages: KnownStage[]; rows: OverviewRow[] }) {
  const { findPlugin } = await import("../../../../kernel/modules/plugins/registry.ts");
  const nameOf = (plugin: string) => findPlugin(plugin)?.manifest.name ?? plugin;
  const choices = choicesOf(stages), used = new Set(rows.flatMap(r => r.objects.map(o => o.kind.split(":")[0])));
  const failed = new Map<string, { source: string; object: string; error: string; count: number }>();
  for (const o of await all<{ kind: string; signals: string }>(app.db, `select distinct o.id,o.kind,o.signals from flow_objects o join item_materials m on m.ref=o.id and m.kind='object' join items i on i.id=m.item_id where i.space_id=? and o.signals<>'{}'`, spaceId)) {
    const error = assessedIn(o.signals).find(a => a.error)?.error, def = pluginObjectKind(o.kind);
    if (error && def) failed.set(`${o.kind} ${error}`, { source: nameOf(def.plugin), object: def.label, error, count: (failed.get(`${o.kind} ${error}`)?.count ?? 0) + 1 });
  }
  return {
    /** 这个空间的单子会有的插件提醒，每种能单独关。 */
    given: [...new Map(pluginObjectKinds().filter(k => used.has(k.plugin)).flatMap(k => Object.entries(k.signals ?? {}).map(([id, label]) => [`${k.plugin}:${id}`, { key: `${k.plugin}:${id}`, label, source: nameOf(k.plugin), object: k.label }] as const)).reverse()).values()].reverse(),
    problems: [...failed.values()],
    /** 一句话的标准现在判不判得了。 */
    canAsk: await decisionReady(app, TASK),
    fields: (Object.keys(FIELDS) as Field[]).map(id => ({ id, label: LABELS[id], kind: FIELDS[id] })),
    choices,
    /** 团队自己的每一条是什么意思，按编号。 */
    texts: Object.fromEntries((await trackingOf(app, spaceId)).standards.own.map(s => [s.id, standardText(s, choices)])),
    roles: [...new Set(rows.flatMap(r => r.objects.flatMap(o => o.people.map(p => p.role))))],
  };
}

/** 天数说成话：离日期还有几天写成负数就是过了几天。 */
const upTo = (what: string, op: string, days: number) => (days < 0 ? `${what}过了${op === "gte" ? "最多" : "至少"} ${-days} 天` : `离${what}${op === "gte" ? "至少" : "最多"} ${days} 天`);
/** 一条标准说成一句话，选的那几样用页面上的名字。 */
export const standardText = (s: Standard, choices: Choices) => s.ask ?? conditionText(s.when!, choices);
/** 固定条件说成一句话；里程碑的条件也用它（../plan/）。 */
export function conditionText(when: Condition, choices: Choices) {
  const names = (p: Part) => { const { field, value } = "not" in p ? p.not : p; return (value as string[]).map(v => choices[field as keyof Choices].find(c => c.id === v)?.label ?? v).join("、"); };
  const say = (p: Part): string => {
    const not = "not" in p, { field, op, value } = not ? p.not : p, more = `${op === "gte" ? "至少" : "最多"} ${value} 个工作日`;
    switch (field) {
      case "stage": return `${not ? "不在" : "在"}“${names(p)}”阶段`;
      case "column": return `${not ? "不在" : "在"}“${names(p)}”列`;
      case "stayedDays": return `在一个阶段停了${more}`;
      case "quietDays": return `${more}没有新进展`;
      case "stageDueIn": return upTo("阶段的计划日期", op, Number(value));
      case "dueIn": return upTo("截止", op, Number(value));
      case "linked": return `${not ? "没有关联" : "关联了"}${names(p)}`;
      case "linkedStatus": return `关联的单子里${not ? "没有" : "有"}“${names(p)}”`;
      case "coding": return `交给 AI 的编码${not ? "不是" : "是"}“${names(p)}”`;
      case "blocked": return value ? "有没解除的卡点" : "没有卡点";
      case "waiting": return value ? "在等人" : "没有在等谁";
    }
  };
  return partsOf(when).map(say).join("all" in when ? "，并且" : "，或者");
}
