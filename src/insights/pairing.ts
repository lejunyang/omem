import type { App } from "../core/app.ts";
import { readProcess } from "../search/read-process.ts";

// Time-bounded indexed reads run off the HTTP thread. Notes use the scout index; usage uses the
// existing latest split-token projection, not context-window snapshots or a scan of run events.
export const pairingSql = `with turns as materialized (
  select id from runs indexed by runs_insights where created_at>=? and created_at<? and kind='ask'
    and json_extract(output,'$.personalTurn')=1
    and json_type(input,'$.wake') is null and json_type(input,'$.coordinate') is null
    and json_type(input,'$.handoff') is null and json_type(input,'$.fromAsk') is null
    and json_type(input,'$.mention') is null and json_type(input,'$.itemStepApproval') is null
), scouts as materialized (
  select s.id,s.parent_id,s.input,s.output from turns t cross join runs s indexed by runs_parent
    on s.parent_id=t.id where s.kind='pair-scout'
), notes as materialized (
  select n.state,n.opened,n.cited,n.changed from scouts s cross join pair_notes n indexed by pair_notes_scout on n.scout_run_id=s.id
), states as (select state,count(*) n from notes group by state),
held as (select json_extract(output,'$.pairing.holdMs') ms from scouts
  where json_extract(input,'$.deliver')='hold' and json_type(output,'$.pairing.holdMs') in ('integer','real')),
ordered as (select ms,row_number() over(order by ms) pos,count(*) over() total from held),
usage as materialized (
  select e.run_id,json_extract(e.data,'$.input') i,json_extract(e.data,'$.output') o,json_extract(e.data,'$.cached') c
  from scouts s left join run_events e on e.run_id=s.id and e.seq=(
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
  (select count(run_id) from usage) reported,
  (select count(*)-count(run_id) from usage) missing,
  (select coalesce(sum(i),0) from usage) inputTokens,
  (select coalesce(sum(o),0) from usage) outputTokens,
  (select sum(c) from usage) cachedTokens`;

type Row = { withPair: number; withoutPair: number; total: number; accepted: number; adopted: number; states: string;
  holdRounds: number; medianMs: number | null; maxMs: number | null; reported: number; missing: number;
  inputTokens: number; outputTokens: number; cachedTokens: number | null };
export async function pairingInsights(app: App, from: string, to: string) {
  const [r] = await readProcess(app).request<Row[]>({ op: "sql", sql: pairingSql, params: [from, to] });
  const counts = JSON.parse(r.states) as Record<string, number>;
  const states = Object.fromEntries(["delivered", "late", "seen", "dropped"].map(state => {
    const count = counts[state] ?? 0;
    return [state, { count, share: r.total ? count / r.total : null }];
  }));
  return { from, to, rounds: { withPair: r.withPair, withoutPair: r.withoutPair },
    notes: { total: r.total, accepted: r.accepted, adopted: r.adopted, adoptionRate: r.accepted ? r.adopted / r.accepted : null, states },
    hold: { rounds: r.holdRounds, medianMs: r.medianMs, maxMs: r.maxMs },
    usage: { input: r.inputTokens, output: r.outputTokens, cached: r.cachedTokens, reported: r.reported, missing: r.missing },
    retentionDays: 90, note: "按普通回答轮的开始日期计；采纳指打开、引用或补答改变回答，分母为接收的提醒。仅列同期数量，不作因果结论。提醒保留 90 天。" };
}
