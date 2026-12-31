// The sections about work and knowledge: 编码交付, 流程, 研究, 知识用上了没有, 留下了什么, 发了多少次模型请求, 花了多少时间.
import { seqFilter, seqMap } from "../../core/seq.ts";
import { all, iterate, one } from "../../core/db.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { json, now, truncate } from "../../core/util.ts";
import { modelSendRows } from "../../kernel/agent/ai/model-sends.ts";
import { IDLE_MEMORY_DAYS } from "../../kernel/agent/run/idle-memories.ts";
import { DECISION_SCENES, decisionModelStats } from "../../kernel/asks/decision-log.ts";
import { injectionObservability } from "../../kernel/base/diagnostics/injection-observability.ts";
import { injectionUses } from "../../kernel/base/diagnostics/injection-uses.ts";
import { contextDeclarations } from "../../kernel/modules/context-registry.ts";
import { findProposalKind } from "../../kernel/proposals/registry.ts";
import { proposalFromRow, type ProposalRow } from "../../kernel/proposals/repository.ts";
import { proposalVisible } from "../../kernel/proposals/service.ts";
import type { Direction, Trial, Finding } from "../studies/store.ts";
import { fixVerified } from "../studies/fix.ts";
import { flowLog, reviewStages, type ReviewStageDef } from "../flows/review.ts";
import { UNOPENED_PAGE_DAYS, UNOPENED_PAGE_MIN_SHOWS, unopenedWikiPages } from "../../context/search/search-log.ts";
import { unsettledDefinitions } from "../../context/metrics/definitions.ts";
import { tokenUsage } from "./tokens.ts";
import { queueStates } from "../../context/wiki/distill/queue.ts";
import { distillStats, KIND_LABELS } from "../../context/wiki/distill.ts";
import { pageSources } from "../../context/wiki/distill/page-sources.ts";
import { waitingForUse } from "../../context/wiki/upkeep.ts";
import { memoryOrigin } from "../../context/wiki/origin.ts";
import { isWikiMerge } from "../../context/wiki/proposals/merge.ts";
import { idleReport } from "./idle-report.ts";
import { searchFunnel, searchMissSummary } from "./search-funnel.ts";
import { runFiltered } from "./filters.ts";
import { sceneOf } from "./scenes.ts";
import { section } from "./meta.ts";
import type { RunRow } from "./slots.ts";
import type { RecordRef, Section } from "./types.ts";
import { aiOf, dayAdd, grouped, matchesFilters, median, metric, modelKey, ratio, refRun, refs, round, RUN_COLUMNS, UNKNOWN, usageRuns, type Ctx } from "./counting.ts";
import { replayRefs, replayRows } from "./sections.ts";

async function distillRuns(c: Ctx, s: Section) {
  const batches = c.runs.filter(r => r.kind === "distill");
  const pages = c.runs.filter(r => r.kind === "wiki-write" || r.kind === "wiki-resolve");
  if (!batches.length && !pages.length) return;
  const children = new Set(pages.length ? (await all<{ id: string }>(c.app.db,
    `select r.id from runs r join runs b on b.id = r.parent_id where b.kind = 'distill' and r.kind in ('wiki-write','wiki-resolve')
     and r.created_at >= ? and r.created_at < ?`, c.f.start, c.f.end)).map(r => r.id) : []);
  const runs = [...batches, ...pages.filter(r => children.has(r.id))];
  if (!runs.length) return;
  const finished = runs.filter(r => r.status === "done" || r.status === "failed");
  const failed = finished.filter(r => r.status === "failed");
  const used = await tokenUsage(c);
  const reported = runs.flatMap(r => {
    const u = used.get(r.id);
    return u ? [{ ...refRun(r), value: u.input + u.output }] : [];
  });
  const note = `按期间内发起的沉淀批次和直属写页运行统计。共 ${runs.length} 次`;
  s.metrics.push(metric(c, "distill:failureRate", "写作运行失败率", ratio(failed.length, finished.length), refs(failed),
    "%", `${note}，有结果的 ${finished.length} 次里失败 ${failed.length} 次。取消和未结束不计。`),
    metric(c, "distill:tokens", "写作用量", reported.length ? reported.reduce((sum, r) => sum + r.value, 0) : null,
      reported, "token", `${note}，其中 ${reported.length} 次报告了输入和输出用量。`));
}

export async function deliverySection(c: Ctx): Promise<Section> {
  const s = section("delivery");
  const roots = c.runs.filter(r => r.kind === "code" && !r.root);
  if (!roots.length) return { ...s, empty: "这段时间还没有编码交办。" };
  const ids = new Set(roots.map(r => r.id));
  // Later rounds may be outside the selected period. They still belong to this start cohort.
  const rounds = (await all<RunRow>(c.app.db, `select ${RUN_COLUMNS} from runs indexed by runs_insights where created_at >= ? and kind = 'code' and ${c.runFilter.sql}`, c.f.start, ...c.runFilter.params)).filter(r => ids.has(r.root ?? r.id));
  const rootRounds = new Map<string, RunRow[]>();
  for (const r of rounds) { const root = r.root ?? r.id; const rows = rootRounds.get(root) ?? []; rows.push(r); rootRounds.set(root, rows); }
  const byRoot = (r: RunRow) => rootRounds.get(r.id) ?? [];
  const applied = roots.filter(r => byRoot(r).some(x => x.applied)), discarded = roots.filter(r => byRoot(r).some(x => x.discarded));
  const approved = roots.filter(r => byRoot(r).some(x => x.verdict === "approved"));
  const durations = applied.map(r => (Date.parse(byRoot(r).find(x => x.applied)!.applied!) - Date.parse(r.created_at)) / 3600_000).filter(n => Number.isFinite(n) && n >= 0);
  s.metrics = [metric(c, "delivery:started", "发起的交办", roots.length, refs(roots)), metric(c, "delivery:approved", "评审通过", approved.length, refs(approved)), metric(c, "delivery:applied", "已经用上", applied.length, refs(applied)), metric(c, "delivery:discarded", "丢弃了", discarded.length, refs(discarded)), metric(c, "delivery:rounds", "一般要几轮（中位数）", median(roots.map(r => byRoot(r).length)), refs(rounds)), metric(c, "delivery:time", "从发起到用上（中位数）", median(durations), refs(applied), "小时")];
  s.charts.push({ title: "这些交办现在到哪了", kind: "hbar", labels: s.metrics.slice(0, 4).map(m => m.label), series: [{ name: "交办", values: s.metrics.slice(0, 4).map(m => m.value!) }], points: s.metrics.slice(0, 4) });
  s.notes.push("通过是指有一轮评审给了通过；用上是指改动已经应用到你的目录。只推送了分支、没有在 omem 里应用的不算用上。这些状态之后还会变。");
  return s;
}
type FlowRow = { item_id: string; flow_id: string; definition: string; started_at: string; ended_at: string | null; title: string; space_id: string; user_id: string };
const hours = (minutes: number) => round(minutes / 60);
export async function flowsSection(c: Ctx): Promise<Section> {
  const s = section("flows");
  const allowed = await accessibleSpaces(c.app, c.viewer);
  // One row per item that runs a flow (a handful to a few hundred), each stage log read through its item index.
  const flows = (await all<FlowRow>(c.app.db, `select f.item_id,f.flow_id,f.definition,f.started_at,f.ended_at,i.title,i.space_id,i.user_id from item_flows f join items i on i.id=f.item_id
    where i.visibility <> 'private' and f.started_at < ? and (f.ended_at is null or f.ended_at >= ?)`, c.f.end, c.f.start))
    .filter(f => (!c.f.space || f.space_id === c.f.space) && (allowed === null || allowed.includes(f.space_id)) && (c.owner || f.user_id === c.viewer));
  if (!flows.length) return { ...s, empty: "这段时间没有走流程的事项。" };
  if (runFiltered(c.f)) {
    s.notes.push("阶段的记录不归到某一次运行，按人、模型、场景、会话等筛选时不统计流程。");
    return { ...s, empty: "按运行的条件筛选时不统计流程。" };
  }
  const until = new Date(Math.min(Date.now(), Date.parse(c.f.end))).toISOString();
  const itemRef = (f: FlowRow, label: string, value?: number): RecordRef => ({ id: f.item_id, label: `${f.title} · ${label}`, at: f.started_at, link: `#/items/${f.item_id}`, ...(value !== undefined ? { value } : {}) });
  type Touch = { f: FlowRow; doing: number; owner: number; blocked: number; reworks: number };
  const byFlow = new Map<string, { name: string; stages: { id: string; name: string }[]; items: FlowRow[]; touched: Map<string, Touch[]> }>();
  for (const f of flows) {
    const def = (() => { try { return JSON.parse(f.definition) as { name?: string; stages?: ReviewStageDef[] }; } catch { return {}; } })();
    const stages = def.stages ?? [];
    const g = byFlow.get(f.flow_id) ?? { name: def.name ?? f.flow_id, stages: [] as { id: string; name: string }[], items: [] as FlowRow[], touched: new Map<string, Touch[]>() };
    for (const d of stages) if (!g.stages.some(x => x.id === d.id)) g.stages.push({ id: d.id, name: d.name });
    const log = await flowLog(c.app, f.item_id, f.started_at);
    const end = f.ended_at && f.ended_at < until ? f.ended_at : until;
    // Minutes: every row, clipped to the period. Counts: only what happened in the period.
    const spans = reviewStages({ stages, log, from: c.f.start, until: end });
    const counts = reviewStages({ stages, log: log.filter(r => r.at >= c.f.start && r.at < c.f.end), until: end });
    let active = false;
    spans.forEach((x, i) => {
      const reworks = counts[i].reworks, busy = x.doingMinutes + x.gatedMinutes + x.blockedMinutes;
      if (!busy && !reworks) return;
      active = true;
      const list = g.touched.get(x.id) ?? [];
      list.push({ f, doing: x.doingMinutes, owner: x.ownerMinutes, blocked: x.blockedMinutes, reworks });
      g.touched.set(x.id, list);
    });
    if (active) g.items.push(f);
    byFlow.set(f.flow_id, g);
  }
  const items = [...byFlow.values()].flatMap(g => g.items);
  if (!items.length) return { ...s, empty: "这段时间没有走流程的事项。" };
  const reviews = await all<{ item_id: string; how: string; ended_at: string; flow_id: string }>(c.app.db, "select r.item_id,r.how,r.ended_at,r.flow_id from item_flow_reviews r where r.ended_at >= ? and r.ended_at < ?", c.f.start, c.f.end);
  const titles = new Map(flows.map(f => [f.item_id, f]));
  const ended = (how: string[]) => seqFilter(reviews, async r => how.includes(r.how) && (titles.has(r.item_id) || await readableItem(c, r.item_id)));
  const endedRef = (r: { item_id: string; how: string; ended_at: string }) => ({ id: r.item_id, label: `${titles.get(r.item_id)?.title ?? r.item_id} · ${({ completed: "走完了", stopped: "本人停止", closed: "事项关闭时结束" } as Record<string, string>)[r.how] ?? r.how}`, at: r.ended_at, link: `#/items/${r.item_id}` });
  const done = await ended(["completed"]), cut = await ended(["stopped", "closed"]);
  const allTouches = [...byFlow.values()].flatMap(g => [...g.touched.values()].flat());
  s.metrics.push(metric(c, "flows:items", "走流程的事项", items.length, items.map(f => itemRef(f, f.ended_at ? "已结束" : "进行中"))),
    metric(c, "flows:completed", "走完的", done.length, done.map(endedRef)),
    metric(c, "flows:cut", "中途停下或随事项关闭的", cut.length, cut.map(endedRef)),
    metric(c, "flows:owner", "等你的时间合计", hours(allTouches.reduce((n, t) => n + t.owner, 0)), allTouches.filter(t => t.owner).map(t => itemRef(t.f, `等你 ${hours(t.owner)} 小时`, hours(t.owner))), "小时", "关卡等你点头、轮到你做的一段、做完等你确认的时间；运行或交办在做的时间不算。"),
    metric(c, "flows:reworks", "你要求返工", allTouches.reduce((n, t) => n + t.reworks, 0), allTouches.filter(t => t.reworks).map(t => itemRef(t.f, `返工 ${t.reworks} 次`, t.reworks)), "次"));
  for (const [flowId, g] of byFlow) {
    if (!g.items.length) continue;
    const table = `流程「${g.name}」各段（平均每件）`;
    for (const st of g.stages) {
      const ts = g.touched.get(st.id);
      if (!ts?.length) continue;
      const avg = (pick: (t: Touch) => number) => hours(ts.reduce((n, t) => n + pick(t), 0) / ts.length);
      const cells: [string, string, number, RecordRef[], string?][] = [
        ["doing", "在做", avg(t => t.doing), ts.map(t => itemRef(t.f, `${st.name} 在做 ${hours(t.doing)} 小时`, hours(t.doing)))],
        ["owner", "等你", avg(t => t.owner), ts.map(t => itemRef(t.f, `${st.name} 等你 ${hours(t.owner)} 小时`, hours(t.owner)))],
        ["blocked", "卡住", avg(t => t.blocked), ts.map(t => itemRef(t.f, `${st.name} 卡住 ${hours(t.blocked)} 小时`, hours(t.blocked)))],
      ];
      for (const [key, col, value, records] of cells)
        s.metrics.push(metric(c, `flows:${flowId}:${st.id}:${key}`, `${g.name} · ${st.name} · ${col}`, value, records, "小时", undefined, { table, row: st.name, col }));
      const rw = ts.filter(t => t.reworks);
      s.metrics.push(metric(c, `flows:${flowId}:${st.id}:reworks`, `${g.name} · ${st.name} · 返工`, rw.reduce((n, t) => n + t.reworks, 0), rw.map(t => itemRef(t.f, `${st.name} 返工 ${t.reworks} 次`, t.reworks)), "次", undefined, { table, row: st.name, col: "返工" }));
    }
  }
  s.notes.push("每段的平均只算这段时间里在这一段上花过时间或返工过的事项。“等你”是“在做”和“卡住”里等你的部分，加上关卡等你点头的时间，所以三列加起来会比实际多。返工只算你重开和说“还不行”的次数，上游重开带来的复核和换模型重做不算。事项重新开始过流程的，只算最近那一次；走完、停下按流程结束时存下的回顾数。");
  return s;
}
async function readableItem(c: Ctx, itemId: string) {
  const i = await one<{ space_id: string; user_id: string }>(c.app.db, "select space_id,user_id from items where id=?", itemId);
  const allowed = await accessibleSpaces(c.app, c.viewer);
  return !!i && (!c.f.space || i.space_id === c.f.space) && (allowed === null || allowed.includes(i.space_id)) && (c.owner || i.user_id === c.viewer);
}
export async function studySection(c: Ctx): Promise<Section> {
  const s = section("study");
  const allowed = await accessibleSpaces(c.app, c.viewer);
  // Only items that have a ledger: a handful, found through the directions' item index.
  const items = (await all<{ id: string; title: string; space_id: string }>(c.app.db, "select id,title,space_id from items where visibility <> 'private' and id in (select distinct item_id from study_directions)"))
    .filter(i => (!c.f.space || i.space_id === c.f.space) && (allowed === null || allowed.includes(i.space_id)));
  const specific = runFiltered(c.f);
  const titles = new Map(items.map(i => [i.id, i.title]));
  const trialRows: Trial[] = [], findingRows: Finding[] = [], directionRows: Direction[] = [];
  const trialRefs = new Map<string, RecordRef>();
  const itemRef = (r: { id: string; item_id: string }, label: string, at: string): RecordRef => ({ id: r.id, label, at, link: `#/items/${r.item_id}` });
  // Per readable study item, so all three ledger queries use their item indexes.
  for (const i of items) {
    const ts = await all<Trial>(c.app.db, "select * from study_trials where item_id=? and result is not null and updated_at>=? and updated_at<?", i.id, c.f.start, c.f.end);
    for (const t of ts) {
      const r = t.run_id ? await one<RunRow>(c.app.db, `select ${RUN_COLUMNS} from runs where id=? and ${c.runFilter.sql}`, t.run_id, ...c.runFilter.params) : undefined;
      if (specific && (!r || !matchesFilters(c.f, r))) continue;
      trialRows.push(t);
      trialRefs.set(t.id, r ? { ...refRun(r), label: `${i.title} · ${t.object} × ${t.check} · ${t.result}`, at: t.updated_at }
        : itemRef(t, `${i.title} · ${t.object} × ${t.check} · ${t.result}`, t.updated_at));
    }
    if (!specific) {
      findingRows.push(...await all<Finding>(c.app.db, "select * from study_findings where item_id=? and created_at>=? and created_at<?", i.id, c.f.start, c.f.end));
      directionRows.push(...await all<Direction>(c.app.db, "select * from study_directions where item_id=? and state in ('done','dropped') and updated_at>=? and updated_at<?", i.id, c.f.start, c.f.end));
    }
  }
  if (!trialRows.length) return { ...s, empty: "这段时间没有已交结果的试验。" };
  const tr = (xs: Trial[]) => xs.map(t => trialRefs.get(t.id)!);
  s.metrics.push(metric(c, "study:trials", "试验数", trialRows.length, tr(trialRows)));
  for (const item of new Set(trialRows.map(t => t.item_id))) {
    for (const [result, label] of [["passed", "通过"], ["failed", "没通过"], ["blocked", "跑不了"], ["unclear", "说不清"]]) {
      const xs = trialRows.filter(t => t.item_id === item && t.result === result);
      s.metrics.push(metric(c, `study:result:${item}:${result}`, `${titles.get(item)} · ${label}`, xs.length, tr(xs), undefined, undefined,
        { table: "试验结果", row: titles.get(item)!, col: label }));
    }
  }
  if (!specific) {
    const fr = (xs: Finding[]) => xs.map(f => itemRef(f, `${titles.get(f.item_id)} · ${f.title}（${f.state}）`, f.created_at));
    s.metrics.push(metric(c, "study:findings", "新发现数", findingRows.length, fr(findingRows)));
    for (const [key, label, states] of [["confirmed", "本人认可的", ["confirmed"]], ["rejected", "本人判定不算的", ["rejected"]], ["pending", "还没判定的", ["new", "later"]]] as const) {
      const xs = findingRows.filter(f => (states as readonly string[]).includes(f.state));
      s.metrics.push(metric(c, `study:findings:${key}`, label, xs.length, fr(xs)));
    }
    // A handful of findings per item: each one's change and reruns are read through their own indexes.
    const fixes = await seqMap(findingRows.filter(f => f.work_id), async f => ({ f, verified: (await fixVerified(c.app, f)).verified }));
    for (const [key, label, keep] of [["fixed", "有改动的", () => true], ["passed", "改后重跑通过的", (v: string | null) => v === "passed"], ["failed", "改后重跑仍然失败的", (v: string | null) => v === "failed"]] as const) {
      const xs = fixes.filter(x => keep(x.verified)).map(x => x.f);
      s.metrics.push(metric(c, `study:findings:${key}`, label, xs.length, fr(xs)));
    }
    const dr = (xs: Direction[]) => xs.map(d => itemRef(d, `${titles.get(d.item_id)} · ${d.goal}（${d.state}）`, d.updated_at));
    s.metrics.push(metric(c, "study:directions", "结束的方向数", directionRows.length, dr(directionRows)));
    for (const [key, label] of [["done", "做完的方向"], ["dropped", "放下的方向"]]) {
      const xs = directionRows.filter(d => d.state === key);
      s.metrics.push(metric(c, `study:directions:${key}`, label, xs.length, dr(xs)));
    }
  } else s.notes.push("发现和方向没有运行归属，按人、模型、场景、会话等筛选时不显示。试验按其结果运行匹配这些条件。");
  const rs = await seqFilter(c.runs, async r => r.kind === "study-trial" && titles.has((await one<{ item: string }>(c.app.db, "select json_extract(input,'$.itemId') item from runs where id=?", r.id))?.item ?? ""));
  // Sort labels, never counts: model use is a ledger, not a ranking.
  for (const model of [...new Set(rs.map(r => aiOf(r).model ?? UNKNOWN))].sort()) {
    const xs = rs.filter(r => (aiOf(r).model ?? UNKNOWN) === model);
    const name = model === UNKNOWN ? model : await c.names.model(model);
    s.metrics.push(metric(c, `study:model:${model}`, `试验运行 · ${name}`, xs.length, refs(xs), undefined, undefined, { table: "试验运行按模型", row: name, col: "次数" }));
  }
  s.notes.push("试验按交结果的更新时间、新发现按建立时间、结束方向按更新时间计；认可、不算及未判定是这些新发现的当前状态，未判定含“以后再说”，duplicate 只计新发现总数。有改动是指这些新发现现在挂着一次编码交办；改后重跑通过 / 仍然失败按改动之后重跑的试验算，没重跑完的两边都不计。运行按创建时间，含重试与升档；运行未保留档位名，按 AI 字段的模型计数。");
  return s;
}
/**
 * `params.kind`: one kind of knowledge only (页面 / 记忆 / 口径条目): its funnel, and the pages' reads or
 * the memories' recalls; the repository conventions and the skills tried in replays belong to none of them.
 */
export async function knowledgeSection(c: Ctx, params: Record<string, string> = {}): Promise<Section> {
  const s = section("knowledge");
  const only = params.kind && params.kind !== "all" ? params.kind : null;
  const shows = (kind: string | null) => !only || only === kind;
  const scope = await accessibleSpaces(c.app, c.viewer);
  const visible = (space: string) => (!c.f.space || space === c.f.space) && (scope === null || scope.includes(space));
  const specific = runFiltered(c.f);
  const recalls = (await all<{ id: number; at: string; run_id: string | null; purpose: string; via: string; used: number; helped: number }>(c.app.db,
    "select id, at, run_id, purpose, via, used, helped from memory_recalls where at >= ? and at < ?", c.f.start, c.f.end)).filter(r => r.run_id && c.ids.has(r.run_id));
  const answers = recalls.filter(r => r.purpose === "answer");
  const showHelpedMemories = shows("memory") && answers.some(r => r.helped);
  const helpedPages: RecordRef[] = [];
  if (c.owner && !specific) {
    if (c.canReadAllRuns && !c.f.space && shows(null)) {
      const labels = new Map(contextDeclarations().flatMap(({ declaration }) =>
        declaration.read.injections.map(i => [i.id, i.label ?? declaration.label] as const)));
      const results = new Map<string, { win: number; tie: number; loss: number; paired: number; saved: number }>();
      for (const row of await all<{ variant: string; cost: string; verdict: "win" | "tie" | "loss" }>(c.app.db,
        "select variant, cost, verdict from replays where axis = 'I1' and verdict in ('win','tie','loss') and at >= ? and at < ? order by at", c.f.start, c.f.end)) {
        const { injection } = JSON.parse(row.variant);
        const { inputSaved } = JSON.parse(row.cost);
        const counts = results.get(injection) ?? { win: 0, tie: 0, loss: 0, paired: 0, saved: 0 };
        counts[row.verdict]++;
        if (inputSaved !== undefined) {
          counts.paired++;
          counts.saved += inputSaved;
        }
        results.set(injection, counts);
      }
      if (results.size) {
        const rows = [...results.values()];
        const names = [...results.keys()].map(id => labels.has(id) ? `${labels.get(id)}（${id}）` : id);
        s.charts.push({ title: "关掉它重答的结果", kind: "hbar", unit: "次", labels: names, series: [
          { name: "变好", values: rows.map(r => r.win) },
          { name: "一样", values: rows.map(r => r.tie) },
          { name: "变差", values: rows.map(r => r.loss) },
        ] });
        s.notes.push("样本很少时不能下结论。输入 token 只统计两边都上报用量的重答。");
        rows.forEach((r, i) => {
          if (r.paired) s.notes.push(`${names[i]} 有 ${r.paired} 次可比，关掉后合计${r.saved < 0 ? "多" : "少"}用 ${Math.abs(r.saved)} 个输入 token。`);
        });
      }
      const carried = (await injectionObservability(c.app, c.f.from, c.f.to)).slice(0, 12);
      const uses = await injectionUses(c.app, c.f.from, c.f.to);
      // Several injections of one kind share its name: tell them apart by id.
      const named = carried.map(row => labels.get(row.injection) ?? row.injection);
      const shown = carried.map((row, i) => named.indexOf(named[i]) !== named.lastIndexOf(named[i]) ? `${named[i]}（${row.injection}）` : named[i]);
      if (carried.length) {
        s.charts.push({ title: "提示里自动带上的知识，各占多少字", kind: "hbar", unit: "字", tabled: true, labels: shown, series: [{ name: "字数", values: carried.map(row => row.chars) }] });
        s.charts.push({ title: "各带了几次", kind: "hbar", unit: "次", tabled: true, labels: shown, series: [{ name: "次数", values: carried.map(row => row.blocks) }] });
        s.carried = carried.map((row, i) => ({ id: row.injection, label: shown[i], times: row.blocks, chars: row.chars, use: uses.get(row.injection) ?? null }));
        const known = s.carried.filter(row => row.use);
        if (known.length) s.charts.push({ title: "自动带上的内容，后来用上几成", kind: "hbar", unit: "%", tabled: true, labels: known.map(row => `${row.label}（${row.use!.used} / ${row.use!.carried} 条）`),
          series: [{ name: "用上", values: known.map(row => ratio(row.use!.used, row.use!.carried)!) }] });
        s.notes.push(`自动带上的，按跑完的运行数：同一次运行里打开、引用、调用过，或回扫标了帮上忙，算用上。近况、焦点这类整段的只由回扫说，它没说的不计入。带了但还没有结论的写“还没记”。${showHelpedMemories ? "记忆另按来路统计被引用和回扫标为帮上了的次数。" : ""}`);
      }
    }
    const pages = (await all<{ space_id: string; slug: string }>(c.app.db, "select space_id, slug from pages where visibility <> 'private'")).filter(p => visible(p.space_id));
    const reads = (await all<{ space_id: string; slug: string; day: string; n: number }>(c.app.db, "select space_id, slug, day, n from page_reads where day >= ? and day <= ?", c.f.from, c.f.to)).filter(p => visible(p.space_id));
    const readKeys = new Set(reads.map(p => `${p.space_id}/${p.slug}`));
    const pr = pages.map(p => ({ id: `${p.space_id}/${p.slug}`, at: "", label: `${p.space_id}/${p.slug}`, link: `#/wiki/${encodeURIComponent(p.space_id)}/${p.slug.split("/").map(encodeURIComponent).join("/")}`, value: readKeys.has(`${p.space_id}/${p.slug}`) ? 1 : 0 }));
    const readPages = pr.filter(p => p.value === 1);
    if ((pages.length || reads.length) && shows("page")) {
      const helps = new Map((await all<{ id: string; n: number }>(c.app.db,
        `select p.id, sum(h.n) n from page_helps h join pages p on p.space_id = h.space_id and p.slug = h.slug
         where h.day >= ? and h.day <= ? and p.created_at < ? group by p.id`, c.f.from, c.f.to, c.f.end)).map(p => [p.id, p.n]));
      const showsByPage = c.current ? undefined : await unopenedWikiPages(c.app);
      const unopenedPages: RecordRef[] = [];
      for (const p of pr) {
        if (helps.has(p.id)) helpedPages.push({ ...p, value: helps.get(p.id) });
        if (showsByPage?.has(p.id)) unopenedPages.push({ ...p, value: showsByPage.get(p.id) });
      }
      s.metrics.push(metric(c, "knowledge:pages", "现有页面", pages.length, pr), metric(c, "knowledge:read", "被读过的页面占比", ratio(readPages.length, pages.length), pr, "%", "全部阅读，无法区分回答或整理；明细为现存页面，值 1 表示期间读过、0 表示没读过。page_reads.day 按 UTC 日期记录。"));
      const point = metric(c, "knowledge:readPages", "被读过的页面", readPages.length, readPages);
      s.metrics.push(point);
      if (unopenedPages.length) s.metrics.push(metric(c, "knowledge:unopenedPages", "常被搜到却没人打开的页", unopenedPages.length, unopenedPages, "页",
        `最近 ${UNOPENED_PAGE_DAYS} 天，回答时搜到至少 ${UNOPENED_PAGE_MIN_SHOWS} 次、从未打开或引用的 Wiki 知识页。明细列出每页出现在前十名的次数。`));
      s.charts.push({ title: "页面被读的情况", kind: "hbar", labels: ["现存页面", "期间读过"], series: [{ name: "页面", values: [pages.length, readPages.length] }], points: [s.metrics[0], point] });
    }
    if (!c.current && scope === null && !c.f.space && shows("memory")) {
      const memories = await idleReport(c.app);
      if (!memories) s.notes.push("一直没用上的记忆这次没数出来，请过几分钟再看。");
      else if (memories.length) s.metrics.push(metric(c, "knowledge:idleMemories", "因为带了没用上而不再自动带的记忆", memories.length,
        memories.map(m => ({ id: m.id, at: "", label: truncate(m.subject ? `${m.subject} · ${m.content}` : m.content, 100), link: "#/memory", value: m.shown })),
        "条", `明细列出每条记忆最近 ${IDLE_MEMORY_DAYS} 天自动带上的次数。`));
    }
    const lessons = c.current ? [] : (await all<{ id: string; space_id: string; hits: number; last_hit_at: string | null }>(c.app.db, "select id, space_id, hits, last_hit_at from repo_lessons")).filter(p => visible(p.space_id));
    if (lessons.length && shows(null)) s.metrics.push(metric(c, "knowledge:lessons", "仓库约定命中（累计）", lessons.reduce((n, p) => n + p.hits, 0), lessons.map(p => ({ id: p.id, at: p.last_hit_at ?? "", label: `仓库约定 · ${p.space_id}`, link: `#/settings?tab=spaces&space=${encodeURIComponent(p.space_id)}`, value: p.hits })), undefined, "累计值，没有逐次命中时间；不受期间限制，不做上一段对比。"));
  } else s.notes.push("页面的阅读和仓库约定的命中没有记下是谁、哪一件事，所以按人、场景等筛选时不显示。");
  for (const [purpose, label] of shows("memory") ? [["answer", "回答与办事"], ["upkeep", "后台整理"]] : []) {
    const xs = purpose === "answer" ? answers : recalls.filter(r => r.purpose === purpose);
    const rr = xs.map(r => ({ id: String(r.id), at: r.at, label: `记忆召回 · ${label}`, link: `#/runs/${r.run_id}`, value: r.used }));
    if (recalls.length) s.metrics.push(metric(c, `knowledge:recall:${purpose}`, `${label}召回`, xs.length, rr), metric(c, `knowledge:hit:${purpose}`, `${label}引用率`, ratio(xs.filter(r => r.used).length, xs.length), rr, "%", "召回以后被用上的 ÷ 这类召回。不是检索质量的评测。"));
  }
  if (!specific) {
    const funnel = await searchFunnel(c.app, { from: c.f.start, to: c.f.end, spaces: c.f.space ? [c.f.space].filter(visible) : scope, ...(c.owner ? { audience: c.audience } : { userId: c.viewer }) });
    for (const [kind, label] of [["page", "页面"], ["memory", "记忆"], ["definition", "口径条目"]] as const) {
      const values = funnel.byKind[kind];
      if (!values.total || (only && only !== kind)) continue;
      const stages = [["total", "现有"], ["found", "被搜到"], ["opened", "被打开"], ["cited", "被引用"]] as const;
      const points = stages.map(([key, name]) => metric(c, `knowledge:funnel:${kind}:${key}`, `${label} · ${name}`, values[key], [], undefined, `按现有知识去重。活动来自回答类检索前十条结果，明细保留 ${funnel.observation.retentionDays} 天。`));
      const labels: string[] = stages.map(([, name]) => name);
      if (kind === "page" && helpedPages.length) {
        labels.push("被标为帮上了");
        points.push(metric(c, "knowledge:helped:page", "页面 · 被标为帮上了", helpedPages.length, helpedPages, undefined, "按回答的 UTC 日期统计，每个现有页面只算一次。明细列出每页帮上了几次。"));
      }
      s.metrics.push(...points, metric(c, `knowledge:funnel:${kind}:never`, `${label} · 写成超过14天从没被搜到`, values.neverFound, funnel.neverFound.filter(r => r.kind === kind).map(r => ({ id: r.ref, at: r.writtenAt, label: r.title, link: r.ref.startsWith("page:") ? `#/wiki/${r.ref.slice(5)}` : r.ref.startsWith("mem:") ? "#/memory" : `#/sources/${r.ref.slice(4)}` })), undefined, "自启用记录后从没出现在前十；清理检索明细保留首次命中。清单三类合计最多50条。"));
      s.charts.push({ title: `${label}检索漏斗`, kind: "hbar", labels, series: [{ name: label, values: points.map(p => p.value!) }], points });
    }
    if (!c.f.space) {
      const misses = await searchMissSummary(c.app, { from: c.f.start, to: c.f.end, ...(c.owner ? { audience: c.audience } : { userId: c.viewer }) });
      if (misses.searches) s.metrics.push(metric(c, "knowledge:searches", "回答类检索", misses.searches, []), metric(c, "knowledge:unopened", "检索后什么都没打开", misses.unopened, []), metric(c, "knowledge:unopenedRate", "检索后什么都没打开的占比", misses.unopenedRate === null ? null : round(misses.unopenedRate * 100), [], "%"), metric(c, "knowledge:unopenedRuns", "整轮什么都没打开", misses.unopenedRuns, []));
    }
  }
  const replays = shows(null) ? (await replayRows(c)).filter(r => r.skill) : [];
  for (const name of new Set(replays.map(r => r.skill!))) for (const [v, label] of [["all", "尝试"], ["win", "胜"], ["tie", "平"], ["loss", "负"]]) {
    const rs = replays.filter(r => r.skill === name && (v === "all" || r.verdict === v));
    s.metrics.push(metric(c, `knowledge:skill:${name}:${v}`, `技能 ${name} · ${label}`, rs.length, replayRefs(rs), undefined, undefined, { table: "复盘里试用的技能", row: name, col: label }));
  }
  const ms = s.metrics.filter(m => m.key.startsWith("knowledge:recall:"));
  if (ms.length) s.charts.push({ title: "记忆被召回是为了什么", kind: "hbar", labels: ms.map(m => m.label), series: [{ name: "召回", values: ms.map(m => m.value!) }], points: ms });
  if (showHelpedMemories) {
    const table = "回答与办事时，哪些记忆帮上了";
    const sources = [["lesson", "按任务挑的偏好与经验"], ["passive", "按这轮对话带上"], ["recall", "助手主动查"]] as const;
    const columns = [["used", "被引用"], ["helped", "回扫标为帮上了"]] as const;
    const rows = sources.map(([via, row]) => columns.map(([key, col]) => {
      const label = `${row} · ${col}`;
      const hits = answers.filter(r => r.via === via && r[key]);
      const records = hits.map(r => ({ id: String(r.id), at: r.at, label, link: `#/runs/${r.run_id}` }));
      return metric(c, `knowledge:${key}:${via}`, label, hits.length, records, "次", undefined, { table, row, col });
    }));
    const points = rows.flat();
    s.metrics.push(...points);
    s.charts.push({ title: table, kind: "hbar", unit: "次", labels: sources.map(([, row]) => row),
      series: columns.map(([, name], i) => ({ name, values: rows.map(row => row[i].value!) })), points });
  }
  if (!s.metrics.length && !s.charts.length) s.empty = "还没有可归属的知识使用记录；阅读 Wiki、召回记忆或尝试技能后会填入。";
  s.notes.push("技能只数夜间复盘里试用的次数和胜负，不是全部调用。检索后什么都没打开是待核查线索，不能直接当作检索失败。");
  return s;
}

const WRITE_ORIGINS = { asked: "有人问过", guess: "推测会用到" };

/** 各来源写的页面有没有人用，和新页面的名额：每天凌晨算好存下（context/wiki/distill/page-sources.ts），这里只读。 */
async function pageSourceTable(c: Ctx, s: Section) {
  s.pageSources = await pageSources(c.app);
  const shown = (s.pageSources?.sources ?? []).filter(p => p.pages >= 5);
  if (!shown.length) return;
  s.charts.push({ title: "写成 30 天后，各类生产者的页面被搜到、被打开的比例", kind: "hbar", unit: "%", tabled: true,
    labels: shown.map(p => `${p.kind} · ${WRITE_ORIGINS[p.origin]}（${p.pages} 页）`),
    series: [
      { name: "被搜到", values: shown.map(p => ratio(p.found, p.pages)!) },
      { name: "被打开", values: shown.map(p => ratio(p.opened, p.pages)!) },
    ] });
}

/**
 * What the sweep and settled items nominated to keep, and what came of it (wiki/distill.ts): written as a
 * page, an experience, a skill or a data definition, merged into what was there, turned down, short of material;
 * earlier writes sent back after a correction and whether the review changed them; how often what was
 * written was used afterwards; how far the backfill of earlier tasks got.
 */
export async function distillSection(c: Ctx): Promise<Section> {
  const s = section("distill");
  // Only this section needs ingest output. Keep the daily run query on its covering index.
  const batches = c.runs.filter(r => r.kind === "ingest" && r.status === "done");
  if (batches.length) {
    const rows = iterate<{ id: string; output: string }>(c.app.db,
      "select id, output from runs where kind = 'ingest' and status = 'done' and created_at >= ? and created_at < ?", c.f.start, c.f.end);
    const outcomes = new Map<string, string>();
    for await (const { id, output } of rows) if (c.ids.has(id)) outcomes.set(id, JSON.parse(output).ingestOutcome);
    for (const [key, label] of [["skipped", "精读前预判为不用读的批次"], ["merged", "合并等待后一次读完的批次"]] as const) {
      const rs = batches.filter(r => outcomes.get(r.id) === key);
      if (rs.length) s.metrics.push(metric(c, `distill:ingest:${key}`, label, rs.length, refs(rs), "批", "按精读批次排队的时间统计。"));
    }
  }
  // The stats below are bounded by the spaces the owner may read, so a narrower run audience does not hide them.
  if (!c.owner || runFiltered(c.f)) {
    if (!s.metrics.length) s.empty = "提名不按人、场景、模型记，这些筛选下不显示。";
    return s;
  }
  const scope = await accessibleSpaces(c.app, c.viewer);
  const spaces = c.f.space ? [c.f.space] : scope;
  const st = await distillStats(c.app, { from: c.f.start, to: c.f.end, spaces, readable: scope, current: !c.current });
  const pageLink = (id: string) => `#/wiki/${id.split("/").map(encodeURIComponent).join("/")}`;
  const waiting = c.current ? [] : await waitingForUse(c.app, spaces);
  if (waiting.length) s.metrics.push(metric(c, "distill:waitingForUse", "材料变了、等用到再改的页", waiting.length,
    waiting.map(p => ({ id: p.id, label: p.title, at: p.at, link: pageLink(p.id) })), "页", "按当前状态统计。明细列出引用材料变化的时间。"));
  const writes = await all<{ space_id: string; slug: string; at: string; run_id: string; input: string }>(c.app.db,
    `select w.space_id, w.slug, w.at, w.run_id, r.input from page_writes w join runs r on r.id = w.run_id and r.space_id = w.space_id
     where r.kind = 'wiki-lint' and w.at >= ? and w.at < ? order by w.at`, c.f.start, c.f.end);
  const rewritten = new Map<string, RecordRef>();
  for (const w of writes) {
    if (spaces && !spaces.includes(w.space_id)) continue;
    const input = json<{ onUse?: boolean; pages?: string[] }>(w.input, {});
    if (!input.onUse || !input.pages?.includes(w.slug)) continue;
    const id = `${w.space_id}/${w.slug}`;
    rewritten.set(id, { id, label: id, at: w.at, link: pageLink(id), run: w.run_id });
  }
  if (rewritten.size) s.metrics.push(metric(c, "distill:rewrittenOnUse", "因为被用到而补改的页", rewritten.size,
    [...rewritten.values()], "页", "按所选日期内实际写回的页面统计。同一页改过多次，明细只列最后一次。"));
  const STATUS = { pending: "待写", written: "已写", merged: "并进已有", rejected: "否了", owner: "搁着", insufficient: "材料不足" } as Record<string, string>;
  const ref = (n: (typeof st.rows)[number]) => {
    const out = json<string[]>(n.result, [])[0] ?? "";
    const link = out.startsWith("page:") ? `#/wiki/${out.slice(5).split("/").map(encodeURIComponent).join("/")}` : out.startsWith("mem:") ? (n.batch_run ? `#/runs/${n.batch_run}` : "#/memory") : out.startsWith("src:") ? `#/sources/${encodeURIComponent(out.slice(4))}` : out.startsWith("skill:") ? `#/agents?tab=skills&name=${encodeURIComponent(out.slice(6))}` : n.write_run ? `#/runs/${n.write_run}` : n.batch_run ? `#/runs/${n.batch_run}` : "#/insights";
    return { id: n.id, at: n.created_at, label: `${KIND_LABELS[n.kind] ?? n.kind} · ${STATUS[n.status] ?? n.status}${st.waits.has(n.id) ? `（${st.waits.get(n.id)}）` : ""} · ${truncate(n.conclusion, 60)}`, link };
  };
  if (st.queue.length) {
    const stamp = Date.now();
    const describe = (r: (typeof st.queue)[number]) => {
      const row = ref(r.n);
      return { ...row, label: st.waits.has(r.n.id) ? row.label : `${r.why} · ${row.label}` };
    };
    for (const [state, label] of Object.entries(queueStates)) {
      const xs = st.queue.filter(q => q.state === state);
      if (xs.length || state === "ready") s.metrics.push(metric(c, `distill:queue:${state}`, label, xs.length,
        xs.map(describe), "条", "当前全部待写提名按进度分组，含更早提的。可排队还需等账号额度和空闲名额。", { table: "现在等在哪一步", row: label, col: "提名" }));
    }
    const retries = st.queue.filter(q => q.n.tries > 0);
    if (retries.length) s.metrics.push(metric(c, "distill:retry", "其中上次没写成的", retries.length,
      retries.map(describe), "条", "已计入上面的进度分组。包括未交结果和执行失败后重排的提名。"));
    const ready = st.queue.filter(r => r.state === "ready");
    const timed = ready.flatMap(r => r.since ? [{ ...describe(r), at: r.since, value: round((stamp - Date.parse(r.since)) / 3600000) }] : []);
    if (ready.length) s.metrics.push(metric(c, "distill:waitHours", "可排队后已等的中位时间",
      median(timed.map(t => t.value)), timed, "小时", `从巡检首次看到可排队算起，暂缓后重新计时。${ready.length} 条中有 ${timed.length} 条已开始计时。`));
  }
  if (st.completed.length) s.metrics.push(metric(c, "distill:completed", "期间写成或并入的提名", st.completed.length,
    st.completed.map(n => ({ ...ref(n), at: n.written_at! })), "条", "按实际写入日期，含更早提的。下方提名的结果按提名日期统计。"));
  await distillRuns(c, s);
  const unsettled = await unsettledDefinitions(c.app, spaces, c.viewer);
  if (unsettled.length) s.metrics.push(metric(c, "distill:unsettled", "写着待确认的口径条目", unsettled.length,
    unsettled.map(d => ({ id: d.id, label: d.title, at: d.updated_at, link: `#/sources/${encodeURIComponent(d.id)}` })), "份", "按当前状态统计。已经能搜到，两边的说法都写着；有新依据时助手会接着改，不用你确认。"));
  if (st.rows.length) {
    s.metrics.push(metric(c, "distill:nominated", "提名", st.rows.length, st.rows.map(ref)));
    for (const [kind, label] of [["case", "写成案例"], ["knowledge", "写成知识页"], ["experience", "写成经验"], ["data", "写成口径条目"], ["method", "写成查法技能"]] as const) {
      const xs = st.rows.filter((n) => n.kind === kind && n.status === "written");
      s.metrics.push(metric(c, `distill:written:${kind}`, label, xs.length, xs.map(ref), undefined, undefined, { table: "提名的结果", row: KIND_LABELS[kind], col: "已写" }));
    }
    for (const [status, label] of [["merged", "并进已有"], ["rejected", "否了"], ["pending", "待写"], ["insufficient", "材料不足"]] as const) {
      const xs = st.rows.filter((n) => n.status === status);
      const why = xs.flatMap((n) => st.waits.get(n.id) ?? []), held = why.length;
      const reasons = [...new Set(why)].map((w) => [w, why.filter((x) => x === w).length] as const).sort((x, y) => y[1] - x[1]);
      const pagesOnly = xs.every(n => !st.waits.has(n.id) || n.kind === "knowledge" || n.kind === "case");
      s.metrics.push(metric(c, `distill:${status}`, label, xs.length, xs.map(ref), undefined, held ? `其中 ${held} 条${pagesOnly ? "要写成页面的" : ""}先等着：${reasons.map(([w, n]) => `${w} ${n} 条`).join("；")}。明细里写了每条在等什么。` : undefined));
    }
    const records = await seqMap(st.used, async u => {
      const item = ref(u.n);
      const origin = c.canReadAllRuns && !c.f.space && u.r.startsWith("mem:") ? await memoryOrigin(c.app, u.r.slice(4)) : null;
      if (origin) item.label += ` · ${WRITE_ORIGINS[origin]}`;
      return { ...item, value: u.uses };
    });
    const used = records.filter(r => r.value > 0);
    s.metrics.push(metric(c, "distill:used", "写成后被用上的", used.length, used, undefined, "页面按之后被读的次数，记忆按之后被召回并用上的次数，口径条目按之后被回答或页面引用的次数；明细的值是次数。技能暂无使用次数。"));
    s.metrics.push(metric(c, "distill:uses", "写成后被用的次数", st.used.reduce((n, u) => n + u.uses, 0), records));
    const pts = s.metrics.filter((m) => m.key.startsWith("distill:written:") || ["distill:merged", "distill:rejected", "distill:pending", "distill:insufficient"].includes(m.key));
    s.charts.push({ title: "提名最后成了什么", kind: "hbar", labels: pts.map((m) => m.label), series: [{ name: "提名", values: pts.map((m) => m.value!) }], points: pts });
  }
  if (st.rechecks.length) {
    const rr = (xs: typeof st.rechecks) => xs.map((x) => ({ id: x.target, at: x.at, label: `${x.target.startsWith("mem:") ? "记忆" : "页面"} · ${x.pending ? "复核中" : x.changed ? "改了" : "没改"}`, link: x.target.startsWith("mem:") ? "#/memory" : `#/wiki/${x.target.slice(5).split("/").map(encodeURIComponent).join("/")}` }));
    s.metrics.push(metric(c, "distill:rechecks", "被纠正后送回复核的旧结论", st.rechecks.length, rr(st.rechecks)), metric(c, "distill:changed", "复核后改了的", st.rechecks.filter((x) => x.changed).length, rr(st.rechecks.filter((x) => x.changed)), undefined, "记忆被改写或撤回，页面经核对的重写已保存。"));
  }
  const wiki = findProposalKind("wiki.promote");
  if (wiki) {
    const proposals = await seqFilter((await all<ProposalRow>(c.app.db,
      `select * from proposals where kind = ? and created_at >= ? and created_at < ?
       and state in ('pending','applied','rejected') order by created_at desc, id`, wiki.id, c.f.start, c.f.end))
      .map(proposalFromRow), async p => isWikiMerge(p.change) && p.from.level !== "library" && (!c.f.space || c.f.space === p.from.spaceId)
        && (!scope || scope.includes(p.from.spaceId)) && await proposalVisible(c.app, c.viewer, p));
    const table = "提议合并的重复页";
    if (proposals.length) for (const [state, col] of [["pending", "待决定"], ["applied", "已并"], ["rejected", "否了"]] as const) {
      const records = proposals.filter(p => p.state === state).map(p => ({
        id: p.ref.id, at: p.createdAt, label: p.title, link: `#/evolution?proposal=${encodeURIComponent(`${p.ref.kind}:${p.ref.id}`)}`,
      }));
      s.metrics.push(metric(c, `distill:merge:${state}`, `${table} · ${col}`, records.length, records, undefined, undefined, { table, row: "提议数", col }));
    }
  }
  // Page writes the host turned back (wiki/checks.ts), by the role and model that submitted them.
  const refused = (await all<{ role: string; model: string | null; space_id: string; n: number }>(c.app.db,
    "select kind as role, model, space_id, count(*) as n from memory_rejections where tool = 'write_page' and at >= ? and at < ? group by kind, model, space_id", c.f.start, c.f.end))
    .filter(r => !spaces || spaces.includes(r.space_id));
  if (refused.length) {
    const by = new Map<string, number>();
    for (const r of refused) {
      const who = `${r.role} · ${await c.names.model(modelKey(r.model))}`;
      by.set(who, (by.get(who) ?? 0) + r.n);
    }
    const top = [...by].sort((a, b) => b[1] - a[1]).slice(0, 12);
    s.metrics.push(metric(c, "distill:refused", "被退回的页面写入", refused.reduce((n, r) => n + r.n, 0), [], "次", "空页、新页没有出处、流水账、免责话、和已有页重复，或引用不成立的写入，保存前被退回。同一次提交算一次。"));
    s.charts.push({ title: "被退回的页面写入，按角色和模型", kind: "hbar", unit: "次", labels: top.map(([who]) => who), series: [{ name: "退回", values: top.map(([, n]) => n) }] });
  }
  if (st.backfill.started && st.backfill.all) s.metrics.push(metric(c, "distill:backfill", "以前回扫过的件看过的占比", ratio(st.backfill.done, st.backfill.all), [], "%", `共 ${st.backfill.all} 件，看过 ${st.backfill.done} 件；回扫没有新回答要扫时，每天在回扫的时段里补看几批，最新的先。不受期间限制。`));
  if (c.canReadAllRuns && !c.f.space) await pageSourceTable(c, s);
  if (!s.metrics.length && !s.pageSources?.sources.length) s.empty = "这段时间还没有提名。回扫判完一件、事项收尾时，值得留下的会在这里出现。";
  s.notes.push("按提名时间计。结果是提名现在的状态。“写成后被用上”只算写成以后的使用。");
  return s;
}

export async function sendsSection(c: Ctx): Promise<Section> {
  const s = section("sends");
  const judgments: Section["metrics"] = [];
  let precheck = 0, gap = 0;
  for await (const { output } of iterate<{ output: string }>(c.app.db,
    "select output from runs where kind='heartbeat' and status='done' and created_at>=? and created_at<?", c.f.start, c.f.end)) {
    const { heartbeatDefer } = json<{ heartbeatDefer?: string }>(output, {});
    if (heartbeatDefer === "precheck") precheck++;
    if (heartbeatDefer === "gap") gap++;
  }
  const { wasted } = (await one<{ wasted: number }>(c.app.db,
    "select count(*) wasted from decisions where adopted=1 and scene='heartbeat' and taken=? and label='unneeded' and at>=? and at<?",
    DECISION_SCENES.heartbeat.cautious, c.f.start, c.f.end))!;
  if (precheck) judgments.push(metric(c, "sends:heartbeat:precheck", "判断后直接跳过的轮次", precheck, [], "轮"));
  if (gap) judgments.push(metric(c, "sends:heartbeat:gap", "因为间隔没到而推后的轮次", gap, [], "轮"));
  if (wasted) judgments.push(metric(c, "sends:heartbeat:wasted", "起了 Agent 但没有要说的轮次", wasted, [], "轮"));
  for (const m of await decisionModelStats(c.app, c.f.start, c.f.end, true)) {
    const row = `${m.task}${m.questionId ? ` · ${m.questionId}` : ""} · ${m.model}${m.shadow ? "（影子）" : ""}`;
    for (const [key, col] of [["answers", "回答"], ["agreement", "与采用结论一致"], ["misses", "漏看"], ["wasted", "多看"]] as const) {
      if (m[key]) judgments.push(metric(c, `sends:decision:${m.task}${m.questionId ? `:${m.questionId}` : ""}:${m.model}:${m.shadow ? "shadow" : "vote"}:${key}`,
        `${row} · ${col}`, m[key], [], "次", undefined, { table: "决策按任务、题目和模型", row, col }));
    }
  }

  const rows = await modelSendRows(c.app, c.f.from, c.f.to);
  if (!rows.length) return judgments.length ? { ...s, metrics: judgments } : { ...s, empty: "这段时间还没有记录。" };

  const days = Array.from({ length: c.f.days }, (_, i) => dayAdd(c.f.from, i));
  const daily = new Map(days.map(day => [day, { decision: 0, oneoff: 0, agent: 0 }]));
  const tasks = new Map<string, { sends: number; refused: number; failed: number }>();
  const models = new Map<string, { provider: string; model: string | undefined; sends: number }>();
  const lanes = {
    P1: { label: "P1 保时效", sends: 0 }, P2: { label: "P2 常规", sends: 0 }, P3: { label: "P3 可延迟", sends: 0 },
    P0: { label: "P0 即时", sends: 0 }, "": { label: "没分通道", sends: 0 },
  };
  let input = 0, output = 0, held = 0;
  for (const r of rows) {
    if (r.outcome === "held") {
      held += r.sends;
      continue;
    }
    lanes[r.lane].sends += r.sends;
    daily.get(r.day)![r.site] += r.sends;
    const task = tasks.get(r.task) ?? { sends: 0, refused: 0, failed: 0 };
    task.sends += r.sends;
    if (r.outcome !== "ok") task[r.outcome] += r.sends;
    tasks.set(r.task, task);
    const model = modelKey(r.model);
    const key = JSON.stringify([r.provider, model]);
    const pair = models.get(key) ?? { provider: r.provider, model, sends: 0 };
    pair.sends += r.sends;
    models.set(key, pair);
    input += r.tokens_in;
    output += r.tokens_out;
  }

  const ranked = [...tasks].sort((a, b) => b[1].sends - a[1].sends);
  const sum = (items: typeof ranked) => items.reduce((total, [, counts]) => {
    total.sends += counts.sends;
    total.refused += counts.refused;
    total.failed += counts.failed;
    return total;
  }, { sends: 0, refused: 0, failed: 0 });
  const total = sum(ranked);
  s.metrics.push(metric(c, "sends:total", "发出的请求", total.sends, [], "次"),
    metric(c, "sends:refused", "被拒绝", total.refused, [], "次"),
    metric(c, "sends:failed", "失败", total.failed, [], "次"));
  if (held) s.metrics.push(metric(c, "sends:held", "被上限拦下", held, [], "次"));
  if (input || output) s.metrics.push(metric(c, "sends:input", "输入 token", input, [], "token"),
    metric(c, "sends:output", "输出 token", output, [], "token"));
  s.metrics.push(...judgments);

  const sites = [["decision", "决策模型"], ["oneoff", "一次性调用"], ["agent", "Agent 启动"]] as const;
  s.charts.push({ title: "每天发了多少次", kind: "area", stack: true, unit: "次", labels: days,
    series: sites.map(([site, name]) => ({ name, values: days.map(day => daily.get(day)![site]) })) });
  if (ranked.length > 20) {
    const rest = ranked.splice(19);
    ranked.push(["其他", sum(rest)]);
  }
  s.charts.push({ title: "按任务", kind: "hbar", unit: "次", labels: ranked.map(([task]) => task), series: [
    { name: "发出的请求", values: ranked.map(([, t]) => t.sends) },
    { name: "被拒绝", values: ranked.map(([, t]) => t.refused) },
    { name: "失败", values: ranked.map(([, t]) => t.failed) },
  ] });
  const top = [...models.values()].sort((a, b) => b.sends - a.sends).slice(0, 12);
  s.charts.push({ title: "按模型", kind: "hbar", unit: "次", labels: await seqMap(top, async m => `${m.provider} · ${await c.names.model(m.model)}`),
    series: [{ name: "发出的请求", values: top.map(m => m.sends) }] });
  const byLane = Object.values(lanes);
  s.charts.push({ title: "按通道", kind: "hbar", unit: "次", labels: byLane.map(l => l.label),
    series: [{ name: "发出的请求", values: byLane.map(l => l.sends) }] });
  s.notes.push("2026-12-19 起开始记，之前的没有。token 只算对方报了用量的那些。");
  return s;
}

export async function costSection(c: Ctx): Promise<Section> {
  const s = section("cost");
  const rs = usageRuns(c);
  if (!rs.length) return { ...s, empty: "这段时间还没有记录。" };
  // Keys keep the recorded backend and model; what a person reads is their names (counting.ts Names).
  const dimensions = [["backend", "后端", (r: RunRow) => aiOf(r).profile ?? UNKNOWN, c.names.backend], ["model", "模型", (r: RunRow) => aiOf(r).model ?? UNKNOWN, c.names.model], ["scene", "场景", sceneOf, (k: string) => k]] as const;
  for (const [key, label, by, name] of dimensions) {
    await grouped(c, s, `cost:${key}`, label, rs, by, undefined, k => k === UNKNOWN ? k : name(k));
    for (const group of new Set(rs.map(by))) {
      const rows = rs.filter(r => by(r) === group && r.started_at && r.finished_at && Date.parse(r.finished_at) >= Date.parse(r.started_at));
      const shown = group === UNKNOWN ? group : await name(group);
      if (rows.length) s.metrics.push(metric(c, `cost:${key}:hours:${group}`, `${label} ${shown} · 总运行时长`, round(rows.reduce((n, r) => n + (Date.parse(r.finished_at!) - Date.parse(r.started_at!)) / 3600_000, 0)), refs(rows), "小时", undefined, { table: label, row: shown, col: "时长" }));
    }
  }
  s.notes.push("每件事只记了第一次成功调用用的后端和模型，没记下的单独一组。时长不含排队；没有起止时间的只算次数。");
  return s;
}
