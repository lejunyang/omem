// 每天提醒了几条：直接推送的、进汇总的、因为到数才进汇总的，和哪类最多（kernel/asks/daily/limit.ts 写的 `daily`）。
import { all } from "../../core/db.ts";
import { KIND_LABEL } from "../../kernel/agent/run/run-scope.ts";
import { dailyLimit } from "../../kernel/asks/daily/limit.ts";
import { runTaskLabel } from "../../kernel/modules/model-tasks.ts";
import { dayAdd, localDay, metric, type Ctx } from "./counting.ts";
import { section } from "./meta.ts";
import type { RecordRef, Section } from "./types.ts";

type Row = { id: string; at: string; title: string; run_id: string | null; kind: string | null; entity: string | null; daily: string | null; later: number };
/** 图里从下到上的次序。 */
const WAYS = { direct: "直接推送", free: "不算上限的", later: "进汇总", over: "到数后进汇总" } as const;
type Way = keyof typeof WAYS;
const wayOf = (r: Row): Way => r.daily === "over" ? "over" : r.later ? "later" : r.daily === "free" ? "free" : "direct";
function groups(rows: Row[], key: (r: Row) => string) {
  const m = new Map<string, Row[]>();
  for (const r of rows) m.set(key(r), [...m.get(key(r)) ?? [], r]);
  return m;
}
const kindOf = (r: Row) => r.kind ? runTaskLabel(r.kind) ?? KIND_LABEL[r.kind] ?? r.kind : r.entity === "item" ? "事项的变化" : "omem 自己的通知";

export async function noticesSection(c: Ctx): Promise<Section> {
  const s = section("notices");
  // 改已经发出的那张卡、只留在网页的、渠道决定不推的和汇总本身都不是一条新的提醒。
  const rows = await all<Row>(c.app.db, `select n.id, n.at, n.title, r.id run_id, r.kind, json_extract(n.context, '$.entity') entity, json_extract(n.context, '$.daily') daily,
      case when json_extract(n.context, '$.urgency') = 'later' or json_extract(n.context, '$.pushed.channel') = 'bundle' then 1 else 0 end later
    from notifications n left join runs r on r.id = json_extract(n.context, '$.runId')
    where n.user_id = ? and n.at >= ? and n.at < ? and coalesce(json_extract(n.context, '$.urgency'), '') != 'silent' and json_extract(n.context, '$.quiet') is null
      and json_extract(n.context, '$.bundle') is null and (json_extract(n.context, '$.replaces') is null or json_extract(n.context, '$.daily') is not null)
    order by n.at`, c.viewer, c.f.start, c.f.end);
  if (!rows.length) return { ...s, empty: "这段时间没有提醒过你。" };
  const ref = (r: Row): RecordRef => ({ id: r.id, at: r.at, label: r.title, link: "#/notifications", ...(r.run_id ? { run: r.run_id } : {}) });
  const of = (way: Way, list = rows) => list.filter((r) => wayOf(r) === way);
  const limit = await dailyLimit(c.app, c.viewer), today = localDay(Date.now(), c.app.config.timezone);
  const days = Array.from({ length: c.f.days }, (_, i) => dayAdd(c.f.from, i)), ways = Object.keys(WAYS) as Way[];
  const byDay = groups(rows, (r) => localDay(r.at, c.app.config.timezone));
  const now = of("direct", byDay.get(today) ?? []);
  s.metrics = [
    metric(c, "notices:direct", "直接推送的", of("direct").length, of("direct").map(ref), "条"),
    ...(c.f.to >= today ? [metric(c, "notices:today", "今天直接推送", now.length, now.map(ref), "条", limit ? `每天最多 ${limit} 条，再多的进下一次汇总。` : "没有设每天的上限。")] : []),
    metric(c, "notices:free", "不算上限的", of("free").length, of("free").map(ref), "条", "要你回答或审批的、omem 自己出了问题的、紧急的、到点的提醒，别人直接找你的，和你在对话里要的结果。"),
    metric(c, "notices:later", "进汇总的", of("later").length + of("over").length, [...of("later"), ...of("over")].map(ref), "条"),
    metric(c, "notices:over", "因为当天到数才进汇总的", of("over").length, of("over").map(ref), "条"),
  ];
  s.charts.push({ title: "每天几条", kind: "area", stack: true, unit: "条", labels: days, series: ways.map((w) => ({ name: WAYS[w], values: days.map((d) => of(w, byDay.get(d) ?? []).length) })),
    points: days.flatMap((d) => ways.map((w) => { const xs = of(w, byDay.get(d) ?? []); return metric(c, `notices:day:${d}:${w}`, `${d} · ${WAYS[w]}`, xs.length, xs.map(ref)); })) });
  const kinds = [...groups(rows, kindOf)].sort((a, b) => b[1].length - a[1].length).slice(0, 10);
  s.charts.push({ title: "哪类最多", kind: "hbar", stack: true, unit: "条", labels: kinds.map(([k]) => k), series: ways.map((w) => ({ name: WAYS[w], values: kinds.map(([, xs]) => of(w, xs).length) })),
    points: kinds.map(([k, xs]) => metric(c, `notices:kind:${k}`, k, xs.length, xs.map(ref))) });
  return s;
}
