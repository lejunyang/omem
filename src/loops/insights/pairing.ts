import type { App } from "../../core/app.ts";
import { readProcess } from "../../context/search/read-process.ts";
import { rewriteStats } from "../../kernel/agent/answer/check/store.ts";

// Time-bounded indexed reads run off the HTTP thread. Notes use the scout index; usage uses the
// existing latest split-token projection, not context-window snapshots or a scan of run events.
// Hold and wait times are cast to numeric before they are ordered and maximised: on PostgreSQL a JSON
// value comes out as text, which would order 5 after 40 and return the maximum as a string.
export const pairingSql = `with turns as materialized (
  select id,json_extract(output,'$.pairing.double') double_info from runs indexed by runs_insights where created_at>=? and created_at<? and kind='ask'
    and json_extract(output,'$.personalTurn')=1
    and json_type(input,'$.wake') is null and json_type(input,'$.coordinate') is null
    and json_type(input,'$.handoff') is null and json_type(input,'$.fromAsk') is null
    and json_type(input,'$.mention') is null and json_type(input,'$.itemStepApproval') is null
), scouts as materialized (
  select s.id,s.parent_id,s.input,s.output from turns t cross join runs s indexed by runs_parent
    on s.parent_id=t.id where s.kind='pair-scout'
), check_runs as materialized (
  select c.id,c.parent_id,c.status,c.input,c.output from turns t cross join runs c indexed by runs_parent
    on c.parent_id=t.id where c.kind='pair-check'
), double_turns as materialized (
  select id,double_info d from turns where json_type(double_info)='object'
), double_runs as materialized (
  select r.id,case when r.kind='pair-second' then 'second' else 'merge' end component
  from turns t cross join runs r indexed by runs_parent on r.parent_id=t.id
  where r.kind='pair-second' or r.kind='pair-followup' and json_extract(r.input,'$.pairMerge')=1
), double_reasons as (
  select json_extract(d,'$.reason') reason,count(*) n from double_turns where json_extract(d,'$.result')='first' group by reason
), double_held as (select cast(json_extract(d,'$.waitMs') as numeric) ms from double_turns where json_type(d,'$.waitMs') in ('integer','real')),
double_ordered as (select ms,row_number() over(order by ms) pos,count(*) over() total from double_held),
look_runs as materialized (
  select w.id,w.parent_id from turns t cross join runs w indexed by runs_parent on w.parent_id=t.id where w.kind='pair-watch'
), look_rows as materialized (
  select l.* from turns t cross join pair_looks l on l.run_id=t.id
), look_verdicts as (select verdict,count(*) n from look_rows where verdict is not null group by verdict),
look_choices as (select coalesce(owner_choice,'unanswered') choice,count(*) n from look_rows where ask_id is not null group by owner_choice),
look_skips as (select skip_reason reason,count(*) n from look_rows where skip_reason is not null group by skip_reason),
check_rows as materialized (
  select c.*,r.status run_status from check_runs r cross join pair_checks c indexed by pair_checks_check on c.check_run_id=r.id
), check_stats as (
  select check_run_id,run_status,count(*) items,sum(case when result='no' then 1 else 0 end) gaps,
    max(changed) changed from check_rows group by check_run_id,run_status
), check_distribution as (select item,count(*) n from check_rows where result='no' group by item),
check_held as (select cast(json_extract(output,'$.pairing.checkHoldMs') as numeric) ms from check_runs
  where json_extract(input,'$.deliver')='hold' and json_type(output,'$.pairing.checkHoldMs') in ('integer','real')),
check_ordered as (select ms,row_number() over(order by ms) pos,count(*) over() total from check_held),
readers as (select id,'scout' component from scouts union all select id,'check' component from check_runs union all select id,'watch' component from look_runs union all select id,component from double_runs),
notes as materialized (
  select n.state,n.opened,n.cited,n.changed from scouts s cross join pair_notes n indexed by pair_notes_scout on n.scout_run_id=s.id
), states as (select state,count(*) n from notes group by state),
held as (select cast(json_extract(output,'$.pairing.holdMs') as numeric) ms from scouts
  where json_extract(input,'$.deliver')='hold' and json_type(output,'$.pairing.holdMs') in ('integer','real')),
ordered as (select ms,row_number() over(order by ms) pos,count(*) over() total from held),
usage as materialized (
  select s.component,e.run_id,json_extract(e.data,'$.input') i,json_extract(e.data,'$.output') o,json_extract(e.data,'$.cached') c
  from readers s left join run_events e on e.run_id=s.id and e.seq=(
    select max(seq) from run_events indexed by progress_tokens where run_id=s.id and type='usage'
      and json_type(data,'$.input')='integer' and json_type(data,'$.output')='integer')
)
select (select count(distinct parent_id) from scouts) withPair,
  (select count(*) from turns)-(select count(distinct parent_id) from scouts) withoutPair,
  (select count(*) from notes) total,
  (select count(*) from notes where state in ('delivered','late')) accepted,
  (select count(*) from notes where opened=1 or cited=1 or changed=1) adopted,
  (select json_group_object(state,n) from states) states,
  (select count(*) from held) holdRounds,
  (select avg(ms) from ordered where pos in ((total+1)/2,(total+2)/2)) medianMs,
  (select max(ms) from held) maxMs,
  (select count(run_id) from usage where component='scout') reported,
  (select count(*)-count(run_id) from usage where component='scout') missing,
  (select coalesce(sum(i),0) from usage where component='scout') inputTokens,
  (select coalesce(sum(o),0) from usage where component='scout') outputTokens,
  (select sum(c) from usage where component='scout') cachedTokens,
  (select count(distinct parent_id) from check_runs) checkRounds,
  (select count(*) from check_stats where run_status='done' and items=5) checkCompleted,
  (select count(*) from check_stats where run_status='done' and items=5 and gaps=0) checkPassed,
  (select count(*) from check_rows where result='no') checkGaps,
  (select count(*) from check_rows where result='no' and severity='must') checkMust,
  (select json_group_object(item,n) from check_distribution) checkDistribution,
  (select count(*) from check_stats where changed is not null) checkRevised,
  (select count(*) from check_stats where changed=1) checkChanged,
  (select count(*) from check_held) checkHoldRounds,
  (select avg(ms) from check_ordered where pos in ((total+1)/2,(total+2)/2)) checkMedianMs,
  (select max(ms) from check_held) checkMaxMs,
  (select count(run_id) from usage where component='check') checkReported,
  (select count(*)-count(run_id) from usage where component='check') checkMissing,
  (select coalesce(sum(i),0) from usage where component='check') checkInputTokens,
  (select coalesce(sum(o),0) from usage where component='check') checkOutputTokens,
  (select sum(c) from usage where component='check') checkCachedTokens,
  (select count(distinct parent_id) from look_runs) lookRounds,
  (select count(*) from look_runs) lookTotal,
  (select count(*) from look_rows where verdict is not null) lookVerdicts,
  (select json_group_object(verdict,n) from look_verdicts) lookDistribution,
  (select count(*) from look_rows where delivered_at is not null) lookNudges,
  (select count(*) from look_rows where ask_id is not null) lookAskedOwner,
  (select json_group_object(choice,n) from look_choices) lookChoices,
  (select json_group_object(reason,n) from look_skips) lookSkips,
  (select count(run_id) from usage where component='watch') lookReported,
  (select count(*)-count(run_id) from usage where component='watch') lookMissing,
  (select coalesce(sum(i),0) from usage where component='watch') lookInputTokens,
  (select coalesce(sum(o),0) from usage where component='watch') lookOutputTokens,
  (select sum(c) from usage where component='watch') lookCachedTokens,
  (select count(*) from double_turns) doubleRounds,
  (select count(*) from double_turns where json_extract(d,'$.result')='merged') doubleMerged,
  (select count(*) from double_turns where json_extract(d,'$.result')='merged' and json_type(d,'$.summary')='object') doubleSummarized,
  (select count(*) from double_turns where json_extract(d,'$.result')='merged' and json_extract(d,'$.summary.conflicts')>0) doubleConflicted,
  (select coalesce(sum(json_extract(d,'$.summary.unresolved')),0) from double_turns where json_extract(d,'$.result')='merged') doubleUnresolved,
  (select count(*) from double_turns where json_extract(d,'$.result')='first') doubleFallbacks,
  (select json_group_object(reason,n) from double_reasons) doubleReasons,
  (select avg(ms) from double_ordered where pos in ((total+1)/2,(total+2)/2)) doubleMedianMs,
  (select max(ms) from double_held) doubleMaxMs,
  (select count(run_id) from usage where component='second') secondReported,
  (select count(*)-count(run_id) from usage where component='second') secondMissing,
  (select coalesce(sum(i),0) from usage where component='second') secondInputTokens,
  (select coalesce(sum(o),0) from usage where component='second') secondOutputTokens,
  (select sum(c) from usage where component='second') secondCachedTokens,
  (select count(run_id) from usage where component='merge') mergeReported,
  (select count(*)-count(run_id) from usage where component='merge') mergeMissing,
  (select coalesce(sum(i),0) from usage where component='merge') mergeInputTokens,
  (select coalesce(sum(o),0) from usage where component='merge') mergeOutputTokens,
  (select sum(c) from usage where component='merge') mergeCachedTokens`;

type Row = { withPair: number; withoutPair: number; total: number; accepted: number; adopted: number; states: string;
  holdRounds: number; medianMs: number | null; maxMs: number | null; reported: number; missing: number;
  inputTokens: number; outputTokens: number; cachedTokens: number | null; checkRounds: number; checkCompleted: number; checkPassed: number;
  checkGaps: number; checkMust: number; checkDistribution: string; checkRevised: number; checkChanged: number;
  checkHoldRounds: number; checkMedianMs: number | null; checkMaxMs: number | null; checkReported: number;
  checkMissing: number; checkInputTokens: number; checkOutputTokens: number; checkCachedTokens: number | null;
  lookRounds: number; lookTotal: number; lookVerdicts: number; lookDistribution: string; lookNudges: number;
  lookAskedOwner: number; lookChoices: string; lookSkips: string; lookReported: number; lookMissing: number;
  lookInputTokens: number; lookOutputTokens: number; lookCachedTokens: number | null;
  doubleRounds: number; doubleMerged: number; doubleSummarized: number; doubleConflicted: number; doubleUnresolved: number;
  doubleFallbacks: number; doubleReasons: string; doubleMedianMs: number | null; doubleMaxMs: number | null;
  secondReported: number; secondMissing: number; secondInputTokens: number; secondOutputTokens: number; secondCachedTokens: number | null;
  mergeReported: number; mergeMissing: number; mergeInputTokens: number; mergeOutputTokens: number; mergeCachedTokens: number | null };
export async function pairingInsights(app: App, from: string, to: string) {
  const [r] = await readProcess(app).request<Row[]>({ op: "sql", sql: pairingSql, params: [from, to] });
  const counts = JSON.parse(r.states) as Record<string, number>;
  const states = Object.fromEntries(["delivered", "late", "seen", "dropped"].map(state => {
    const count = counts[state] ?? 0;
    return [state, { count, share: r.total ? count / r.total : null }];
  }));
  const distribution = JSON.parse(r.checkDistribution) as Record<string, number>;
  const checks = { rounds: r.checkRounds, completed: r.checkCompleted, passed: r.checkPassed,
    passRate: r.checkCompleted ? r.checkPassed / r.checkCompleted : null,
    gaps: r.checkGaps, must: r.checkMust, mustShare: r.checkGaps ? r.checkMust / r.checkGaps : null,
    byItem: Object.fromEntries([1, 2, 3, 4, 5].map(item => { const count = distribution[item] ?? 0; return [item, { count, share: r.checkGaps ? count / r.checkGaps : null }]; })),
    revised: r.checkRevised, changed: r.checkChanged, changeRate: r.checkRevised ? r.checkChanged / r.checkRevised : null,
    hold: { rounds: r.checkHoldRounds, medianMs: r.checkMedianMs, maxMs: r.checkMaxMs },
    usage: { input: r.checkInputTokens, output: r.checkOutputTokens, cached: r.checkCachedTokens, reported: r.checkReported, missing: r.checkMissing } };
  const verdicts = JSON.parse(r.lookDistribution) as Record<string, number>;
  const choices = JSON.parse(r.lookChoices) as Record<string, number>;
  const skipped = JSON.parse(r.lookSkips) as Record<string, number>;
  const looks = { rounds: r.lookRounds, total: r.lookTotal, averagePerRound: r.lookRounds ? r.lookTotal / r.lookRounds : null,
    verdicts: Object.fromEntries(["ok", "nudge", "ask-owner"].map(v => { const count = verdicts[v] ?? 0; return [v, { count, share: r.lookVerdicts ? count / r.lookVerdicts : null }]; })),
    nudges: r.lookNudges, askedOwner: r.lookAskedOwner,
    ownerChoices: Object.fromEntries(["continue", "suggestion", "stop", "unanswered"].map(v => { const count = choices[v] ?? 0; return [v, { count, share: r.lookAskedOwner ? count / r.lookAskedOwner : null }]; })),
    skipped: { noAI: skipped["no-ai"] ?? 0, capacity: skipped.capacity ?? 0, quota: skipped.quota ?? 0 },
    usage: { input: r.lookInputTokens, output: r.lookOutputTokens, cached: r.lookCachedTokens, reported: r.lookReported, missing: r.lookMissing } };
  const doubles = { rounds: r.doubleRounds, merged: r.doubleMerged, mergeRate: r.doubleRounds ? r.doubleMerged / r.doubleRounds : null,
    summarized: r.doubleSummarized, missingSummary: r.doubleMerged - r.doubleSummarized,
    conflicted: r.doubleConflicted, conflictRate: r.doubleSummarized ? r.doubleConflicted / r.doubleSummarized : null,
    unresolved: r.doubleUnresolved, fallbacks: r.doubleFallbacks, reasons: JSON.parse(r.doubleReasons) as Record<string, number>,
    wait: { medianMs: r.doubleMedianMs, maxMs: r.doubleMaxMs },
    usage: { second: { input: r.secondInputTokens, output: r.secondOutputTokens, cached: r.secondCachedTokens, reported: r.secondReported, missing: r.secondMissing },
      merge: { input: r.mergeInputTokens, output: r.mergeOutputTokens, cached: r.mergeCachedTokens, reported: r.mergeReported, missing: r.mergeMissing } } };
  return { from, to, checks, looks, doubles, rewrites: await rewriteStats(app, from, to), rounds: { withPair: r.withPair, withoutPair: r.withoutPair },
    notes: { total: r.total, accepted: r.accepted, adopted: r.adopted, adoptionRate: r.accepted ? r.adopted / r.accepted : null, states },
    hold: { rounds: r.holdRounds, medianMs: r.medianMs, maxMs: r.maxMs },
    usage: { input: r.inputTokens, output: r.outputTokens, cached: r.cachedTokens, reported: r.reported, missing: r.missing },
    retentionDays: 90, note: "按普通回答轮的开始日期计；采纳指打开、引用或补答改变回答，分母为接收的提醒。仅列同期数量，不作因果结论。提醒、清单和看的记录保留 90 天；看过的轮数与平均次数按子运行计（含失败和取消），结论比例、递话、本人选择及跳过只计留存记录；无结论的看不进入结论比例，未选择单列。通过率以成功结束且仍留有五项完整清单的检查为分母；缺口与改答按留存清单统计。失败运行保留轮数与用量。双答按主轮保存的摘要计，合成比例含回退和取消；矛盾比例只计合成成功且有摘要的轮次，没有摘要单列。第二答和合成的用量分别列出，缺报不当零消耗。改稿按查的时间计，看的是写法，不说明内容对不对。" };
}
