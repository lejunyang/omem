import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { json, sameJson } from "../../../core/util.ts";
import type { FlowUse } from "../../../context/items/tracking/effects/view.ts";
import { FEW, LOOK_BACK_MS } from "../../../context/items/tracking/effects/limits.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { privatelyHeld } from "../../../kernel/identity/visibility/private.ts";
import { workdaysSince } from "../../../kernel/runs/work-hours.ts";
import { describeStage, listFlows, type FlowDefinition, type FlowStage } from "../definitions.ts";
import { personLabel } from "../people.ts";
import type { FlowReview } from "../review.ts";
import { itemStages } from "../store.ts";
import { differences, type FlowChanges } from "./stages.ts";
import { begunStages } from "./steps.ts";

/**
 * 流程的复盘（docs/v2/loops/team-tracking.md 第 14 节）：各件事项把步骤改在哪几处，从 `item_flows.changes` 数；每段花了多久，从走完时
 * 存下的回顾（`item_flow_reviews`）数。都是已有的记录，不过模型。提议改模板在 template-proposal.ts。
 */
/** 和模板不同的一处。`stage` 是模板里的哪一段，加一段时是加在哪一段后面；`added` 是加的那一段，`to` 是换成的承担人或关卡。 */
export type StepEdit = { op: "add" | "remove" | "by" | "gate"; stage: string; name: string; text: string; to?: FlowStage["by"] | FlowStage["gate"]; added?: FlowStage };
/** 用过这份流程的一件。`begun` 是开始过的阶段。 */
export type Went = { itemId: string; spaceId: string; startedAt: string; endedAt: string | null; definition: FlowDefinition; edits: StepEdit[]; begun: ReadonlySet<string> };

async function editsOf(app: App, spaceId: string, changes: FlowChanges | null): Promise<StepEdit[]> {
  if (!changes) return [];
  const { stages, removed } = differences(changes.edits), label = personLabel(app, false, spaceId), adds = new Map(changes.edits.flatMap(e => (e.op === "add" ? [[e.stage, e] as const] : [])));
  const said = (s: FlowStage) => describeStage(s, label, "事项主人");
  // 加在自己加的一段后面的，算加在模板的那一段后面。
  const templateStage = (id: string): string => (adds.has(id) ? templateStage(adds.get(id)!.after!) : id);
  const nameOf = (id: string) => changes.stages.find(s => s.id === id)?.name ?? changes.edits.find(e => e.stage === id)!.name;
  return [
    ...removed.map((e): StepEdit => ({ op: "remove", stage: e.stage, name: e.name, text: `去掉「${e.name}」` })),
    ...await seqFlatMap(changes.stages, async (s): Promise<StepEdit[]> => {
      const d = stages.get(s.id);
      if (d?.added) {
        const after = templateStage(s.id);
        return [{ op: "add", stage: after, name: s.name, added: s, text: `在「${nameOf(after)}」后面加一段「${s.name}」` }];
      }
      return [
        ...(d?.by ? [{ op: "by" as const, stage: s.id, name: s.name, to: s.by, text: `「${s.name}」换成${(await said(s)).carrier}` }] : []),
        ...(d?.gate ? [{ op: "gate" as const, stage: s.id, name: s.name, to: s.gate, text: `「${s.name}」的关卡改成“${(await said(s)).gate}”` }] : []),
      ];
    }),
  ];
}

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]+|\p{L}/gu));
/** 两个名字算不算说的同一段：短的那个的字（英文按词）长的里面全有，先后不论。差一个字的（前端测试、后端测试）算两段。 */
export function alike(a: string, b: string) {
  const [few, many] = [words(a), words(b)].sort((x, y) => x.size - y.size);
  return [...few].every(w => many.has(w)) && (few.size > 1 || few.size === many.size);
}
/** 同一处、改成一样的。 */
export const same = (a: StepEdit, b: StepEdit) => a.op === b.op && a.stage === b.stage && (a.op === "add" ? alike(a.name, b.name) : sameJson(a.to, b.to));

/** 走过一份流程的事项，最近开始的在前。别人个人空间里的、设成仅私下的不算。 */
export async function went(app: App, flowId: string, since: string, spaceId: string | null = null): Promise<Went[]> {
  const rows = await all<{ item_id: string; space_id: string; started_at: string; ended_at: string | null; definition: string; changes: string | null }>(app.db, `select f.item_id,i.space_id,f.started_at,f.ended_at,f.definition,f.changes
    from item_flows f join items i on i.id=f.item_id join spaces s on s.id=i.space_id
    where f.flow_id=? and f.started_at>=? and (? is null or i.space_id=?) and (s.kind<>'personal' or i.user_id=?) order by f.started_at desc, f.item_id`, flowId, since, spaceId, spaceId, (await hostAccount(app)).userId);
  const held = await privatelyHeld(app, "item", rows.map(r => r.item_id));
  return seqMap(rows.filter(r => !held.has(r.item_id)), async r => ({
    itemId: r.item_id, spaceId: r.space_id, startedAt: r.started_at, endedAt: r.ended_at, definition: json(r.definition, {} as FlowDefinition),
    edits: await editsOf(app, r.space_id, json<FlowChanges | null>(r.changes, null)), begun: begunStages(await itemStages(app, r.item_id)),
  }));
}

/** 这一件有没有这样改：`null` 是还看不出来（没走到那一段），或者它本来就没有那一段。 */
function did(w: Went, e: StepEdit): boolean | null {
  if (w.edits.some(x => same(x, e))) return true;
  if (!w.definition.stages.some(s => s.id === e.stage)) return null;
  const past = e.op === "add" ? w.definition.stages.some(s => s.needs.includes(e.stage) && w.begun.has(s.id)) : w.begun.has(e.stage) || w.edits.some(x => x.op === e.op && x.stage === e.stage);
  return w.endedAt || past ? false : null;
}
/** 改过的每一处，和从最近的往回数连着这样改的那几件；还看不出来的跳过，不打断。`list` 要新的在前。 */
export function habits(list: Went[]) {
  const edits: StepEdit[] = [];
  for (const w of list) for (const e of w.edits) if (!edits.some(x => same(x, e))) edits.push(e);
  return edits.map(edit => {
    const row: Went[] = [];
    for (const w of list) {
      const hit = did(w, edit);
      if (hit === false) break;
      if (hit) row.push(w);
    }
    return { edit, inARow: row, all: list.filter(w => w.edits.some(x => same(x, edit))) };
  });
}

/** “效果”页签上的流程一栏：这个空间的事项从 `since` 起走过哪几份。 */
export async function flowsUsed(app: App, spaceId: string, since: string): Promise<FlowUse[]> {
  const names = new Map(listFlows(app).map(f => [f.id, f.definition?.name ?? f.id]));
  return (await seqMap((await all<{ flow_id: string }>(app.db, "select distinct f.flow_id from item_flows f join items i on i.id=f.item_id where i.space_id=? and f.started_at>=?", spaceId, since)).filter(r => names.has(r.flow_id)), async ({ flow_id: id }) => {
    const list = await went(app, id, since, spaceId), at = (w: Went) => ({ itemId: w.itemId, at: w.startedAt });
    return { id, name: names.get(id)!, items: list.map(w => ({ ...at(w), changed: w.edits.length > 0 })), places: habits(list).map(h => ({ text: h.edit.text, items: h.all.map(at), inARow: h.inARow.length })).sort((a, b) => b.items.length - a.items.length) };
  })).filter(f => f.items.length).sort((a, b) => b.items.length - a.items.length);
}

/** 一份流程每段一般花几个工作日、停住过几件，近半年走完的算；做完不到 `FEW` 件的一段不给天数。 */
export async function stageTimes(app: App, f: FlowDefinition, at = new Date()) {
  const reviews = await all<{ item_id: string; review: string }>(app.db, `select r.item_id,r.review from item_flow_reviews r join items i on i.id=r.item_id join spaces s on s.id=i.space_id
    where r.flow_id=? and r.ended_at>=? and (s.kind<>'personal' or i.user_id=?)`, f.id, new Date(at.getTime() - LOOK_BACK_MS).toISOString(), (await hostAccount(app)).userId);
  const held = await privatelyHeld(app, "item", reviews.map(r => r.item_id)), found = reviews.filter(r => !held.has(r.item_id)).map(r => JSON.parse(r.review) as FlowReview);
  const stages = await seqMap(f.stages, async s => {
    const here = found.flatMap(r => r.stages.filter(x => x.id === s.id && x.enteredAt && !x.skipped && !x.recorded));
    const days = (await seqMap(here.filter(x => x.state === "done"), x => workdaysSince(app, x.enteredAt!, x.doneAt!))).sort((a, b) => a - b);
    return { id: s.id, name: s.name, done: days.length, days: days.length < FEW ? null : days[Math.floor((days.length - 1) / 2)], stuck: here.filter(x => x.blocks.length).length };
  });
  return { flows: found.length, few: FEW, stages };
}
