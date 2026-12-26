import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { HttpError, newId, now } from "../../../../core/util.ts";
import { listVisibleProposals, readProposalDetail } from "../../../../kernel/proposals/service.ts";
import type { Level, Proposal, ProposalKind } from "../../../../kernel/proposals/types.ts";
import { sharedLine } from "../../members/people.ts";
import { isClosed, type Item } from "../../store.ts";
import { requirePlan } from "../plan/view.ts";
import { tiersOf } from "../tiers.ts";
import { applyTable } from "./apply.ts";
import { BREAKDOWN_KIND, breakdownInput, tableSchema, type BreakdownChange, type BreakdownInput, type Row } from "./schema.ts";
import { checkTable, readable, tableFrom } from "./table.ts";

/** 拆分表存成提议（docs/v2/loops/team-tracking.md 4.2）：线的主人和代理负责人改过再确认，确认就一次建好。 */
const changeOf = (p: Proposal) => p.change as BreakdownChange;
async function openLine(app: App, id: string): Promise<Item> {
  const line = await sharedLine(app, id);
  if (!line) throw new HttpError(409, "这已经不是一条共同的线了");
  if (isClosed(line.status)) throw new HttpError(409, `「${line.title}」已经结束`);
  return line;
}
const titleOf = (line: Item, rows: Row[]) => `拆「${line.title}」：新建 ${rows.filter(r => !r.item).length} 件`;

/** 一行说成一句，给看不了表格的地方。 */
async function rowLine(app: App, change: BreakdownChange, r: Row) {
  const tier = (await tiersOf(app, change.spaceId)).tiers.find(t => t.id === r.tier)?.label;
  return [r.owner ? await nameForOthers(app, r.owner) : "还没定谁做", tier, r.due && `计划 ${r.due}`, r.waits.length && `先等${r.waits.map(k => `「${change.rows.find(x => x.key === k)?.title}」`).join("")}`,
    r.milestone && `里程碑「${change.milestones.find(m => m.key === r.milestone)?.name}」`, r.basis.length && `依据 ${r.basis.map((b, i) => `[${i + 1}](${b})`).join(" ")}`].filter(Boolean).join("，");
}

export const lineBreakdownProposalKind: ProposalKind = {
  id: BREAKDOWN_KIND, label: "拆分表", store: "proposals", schema: breakdownInput,
  async create(app, raw, caller) {
    const input = raw as BreakdownInput, line = await openLine(app, (await requirePlan(app, input.line, caller.userId)).id);
    const table = await checkTable(app, line, await tableFrom(app, line, input), { building: false, refs: readable(app, line, caller.userId) }), level: Level = { level: "space", spaceId: line.spaceId };
    return {
      ref: { kind: BREAKDOWN_KIND, id: newId("p") }, from: level, to: level, title: titleOf(line, table.rows), change: { lineId: line.id, spaceId: line.spaceId, ...table } satisfies BreakdownChange,
      origin: { type: caller.runId ? "agent" : "human", ...caller }, evidence: { refs: [...new Set(table.rows.flatMap(r => r.basis))] },
      state: "pending", nativeState: "pending", version: "", decision: null, decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: now(),
    };
  },
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: BREAKDOWN_KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: BREAKDOWN_KIND, id }),
  // 表里有各件事项的标题，建好以后到线页上看，那里按各人看得到的给。
  visibleTo: (_app, _userId, list) => list.map(() => false),
  decision: (_app, p) => ({ action: "line.lead", itemId: changeOf(p).lineId }),
  async validate(app, p) { await openLine(app, changeOf(p).lineId); },
  async preview(app, p) {
    const c = changeOf(p);
    return seqMap(c.rows, async r => ({ label: `${r.item ? "已有：" : ""}${r.title}`, before: null, after: [await rowLine(app, c, r), r.detail].filter(Boolean).join("\n\n") }));
  },
  async revise(app, p, input) {
    const edited = tableSchema.safeParse(input), { lineId, spaceId } = changeOf(p), known = new Set(p.evidence.refs);
    if (!edited.success) throw new HttpError(400, `拆分表没有收下：${edited.error.issues.map(i => i.message).join("；")}`);
    const line = await openLine(app, lineId), table = await checkTable(app, line, edited.data, { building: true, refs: refs => refs.every(r => known.has(r)) });
    return { title: titleOf(line, table.rows), change: { lineId, spaceId, ...table } satisfies BreakdownChange };
  },
  async commit(app, p, caller, action) {
    if (action !== "adopt") return;
    const c = changeOf(p), line = await openLine(app, c.lineId), known = new Set(p.evidence.refs);
    const made = await applyTable(app, line, await checkTable(app, line, c, { building: true, refs: refs => refs.every(r => known.has(r)) }), caller.userId);
    return { resultRefs: made.map(id => `item:${id}`), undoUntil: null };
  },
  summary(p) {
    const { rows, lineId } = changeOf(p), fresh = rows.filter(r => !r.item);
    return { text: `新建 ${fresh.length} 件${rows.length > fresh.length ? `，另有 ${rows.length - fresh.length} 件已经有的` : ""}：${fresh.slice(0, 8).map(r => `「${r.title}」`).join("")}${fresh.length > 8 ? "等" : ""}。看过、改好再确认，确认了一次建好。`, link: `#/work/${lineId}` };
  },
};
