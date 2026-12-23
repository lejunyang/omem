import { sameJson } from "../../../core/util.ts";
import type { FlowDefinition, FlowStage } from "../definitions.ts";

/**
 * 一件事自己的步骤（docs/v2/loops/flows.md 3.3）。`item_flows.definition` 只留这件事现在有的阶段，读它的地方都不用管
 * 级别；和模板不同的地方在 `item_flows.changes`：`stages` 是整份步骤，这一级没有的也在里面，`edits` 是逐条改动。
 */
export type FlowEdit = {
  at: string; by: string; runId?: string;
  op: "add" | "remove" | "by" | "gate"; stage: string; name: string;
  /** 加的那一段放在哪一段后面。 */
  after?: string;
  /** 换承担人、改关卡：原来的和换成的。 */
  from?: FlowStage["by"] | FlowStage["gate"]; to?: FlowStage["by"] | FlowStage["gate"];
};
export type FlowChanges = { stages: FlowStage[]; edits: FlowEdit[] };
/** 这件事的整份流程：插件执行动作的批准按它核对，换了级别不用再批一次。 */
export const wholeFlow = (f: { definition: FlowDefinition; changes: FlowChanges | null }): FlowDefinition => f.changes ? { ...f.definition, stages: f.changes.stages } : f.definition;

/** 去掉的阶段由它自己的前提顶上，和跳过一段的算法一样。 */
function skipping(stages: readonly FlowStage[], here: ReadonlySet<string>) {
  const through = (id: string): string[] => here.has(id) ? [id] : (stages.find((s) => s.id === id)?.needs ?? []).flatMap(through);
  return (needs: readonly string[]) => [...new Set(needs.flatMap(through))];
}

/**
 * 这一级有的阶段：没写 `tiers` 的都有，写了的看级别在不在里面，没定级（null）就没有。`begun` 是已经开始过的，换了级别也留着，
 * 前提照 `now`（现在那份）的，不会因为前面补了一段就算开早了。
 */
export function stagesFor(stages: readonly FlowStage[], tier: string | null, begun: ReadonlySet<string> = new Set(), now: readonly FlowStage[] = []): FlowStage[] {
  const kept = stages.filter((s) => !s.tiers || begun.has(s.id) || !!tier && s.tiers.includes(tier));
  const needs = skipping(stages, new Set(kept.map((s) => s.id)));
  return kept.map(({ tiers: _, ...s }) => ({ ...s, needs: needs((begun.has(s.id) && now.find((x) => x.id === s.id) || s).needs) }));
}

/** 去掉一段。 */
export function withoutStage(stages: readonly FlowStage[], id: string): FlowStage[] {
  const rest = stages.filter((s) => s.id !== id), needs = skipping(stages, new Set(rest.map((s) => s.id)));
  return rest.map((s) => ({ ...s, needs: needs(s.needs) }));
}

/** 在 `after` 后面插一段：原来等 `after`、还没开始的，改成等新的这一段。 */
export function withStage(stages: readonly FlowStage[], added: FlowStage, after: string, begun: ReadonlySet<string>): FlowStage[] {
  return stages.flatMap((s) => s.id === after ? [s, { ...added, needs: [after] }]
    : [begun.has(s.id) ? s : { ...s, needs: s.needs.map((n) => n === after ? added.id : n) }]);
}

export type StageDifference = { added?: true; by?: { from: FlowStage["by"] }; gate?: { from: FlowStage["gate"] } };
/** 改动合起来，现在每一段和模板差在哪；加了又去掉的、改了又改回来的都不算。 */
export function differences(edits: readonly FlowEdit[]) {
  const stages = new Map<string, StageDifference>(), removed = new Map<string, FlowEdit>();
  const at = (id: string) => stages.get(id) ?? stages.set(id, {}).get(id)!;
  for (const e of edits) {
    if (e.op === "add") at(e.stage).added = true;
    else if (e.op === "remove") { if (!stages.get(e.stage)?.added) removed.set(e.stage, e); stages.delete(e.stage); }
    else {
      const d = at(e.stage), from = d[e.op]?.from ?? e.from!;
      if (sameJson(from, e.to)) delete d[e.op];
      else Object.assign(d, { [e.op]: { from } });
    }
  }
  return { stages, removed: [...removed.values()] };
}
