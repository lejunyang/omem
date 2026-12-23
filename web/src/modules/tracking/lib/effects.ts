import { KIND, type Switch } from "./push.js";

/**
 * “效果”页签（src/context/items/tracking/effects/）：服务端给一行一行的记录，每行带几个标记，页面上的数就是带着某个标记的有几行，
 * 点开看到的也是这几行。`line` 为空的是打不开的那几件，只算数。
 */
export type Row = { tags: string[]; days?: number; line: { title: string; to: string | null; at: string; note: string } | null };
export type Effects = {
  /** 少于几条看不出来；推进几个工作日内算有回应；提醒几个工作日内算有人管。 */
  few: number; answerDays: number; actDays: number;
  /** 哪几种提议列在这一页下面，和这个空间等着定的一共几条（归别人定的也算）。 */
  kinds: string[]; pending: number;
  flows: { id: string; name: string; rows: Row[]; places: { text: string; inARow: number; rows: Row[] }[] }[];
  pushes: { kind: Switch; rows: Row[] }[];
  signals: { key: string; name: string; source: string; off: boolean; rows: Row[]; disputes: Row[] }[];
  tiers: { rows: Row[]; changes: { from: string; to: string; rows: Row[] }[] };
};
export const RANGES = [{ value: 28, label: "近四周" }, { value: 84, label: "近十二周" }, { value: 182, label: "近半年" }];

/** 表里的一格：`rows` 是点开看的那几行，数就是有几行；`after` 是数后面的一句。 */
export type Cell = { label: string; rows: Row[]; after?: string };
export type Line = { key: string; name: string; sub?: string; to?: string; cells: Cell[] };

export const tagged = (rows: Row[], ...tags: string[]) => rows.filter(r => tags.every(t => r.tags.includes(t)));
/** 占多少。总数太少时看不出来，不给比例；一条都没有时什么也不写。 */
export const share = (part: number, whole: number, few: number) => (!whole ? "" : whole < few ? `共 ${whole}，还太少，看不出来` : `共 ${whole}，${Math.round((part / whole) * 100)}%`);
/** 一半的在几个工作日以内。 */
function half(rows: Row[], few: number) {
  if (!rows.length) return "";
  const days = rows.map(r => r.days!).sort((a, b) => a - b);
  return days.length < few ? "" : `一半在 ${days[Math.floor((days.length - 1) / 2)]} 个工作日以内`;
}

export const flowLines = (d: Effects): Line[] => d.flows.map(f => {
  const changed = tagged(f.rows, "changed");
  return {
    key: f.id, name: f.name, to: `/flows?flow=${encodeURIComponent(f.id)}`,
    cells: [{ label: "走过", rows: f.rows }, { label: "改过步骤", rows: changed, after: share(changed.length, f.rows.length, d.few) },
      // 同一处有两件以上才列，一件的点“改过步骤”看。
      ...f.places.filter(p => p.rows.length > 1).slice(0, 5).map(p => ({ label: p.text, rows: p.rows, after: p.inARow > 1 ? `最近连着 ${p.inARow} 件` : "" }))],
  };
});
export const pushLines = (d: Effects): Line[] => d.pushes.filter(p => p.rows.length).map(p => {
  const sent = tagged(p.rows, "sent"), due = tagged(p.rows, "due"), heard = tagged(p.rows, "heard"), held = p.rows.filter(r => !r.tags.includes("sent"));
  return {
    key: p.kind, name: KIND[p.kind],
    cells: [{ label: "发了", rows: sent }, { label: "改过字才发", rows: tagged(p.rows, "edited") }, { label: "没发", rows: held },
      { label: "有回应", rows: heard, after: share(heard.length, due.length, d.few) }, { label: "撤回", rows: tagged(p.rows, "recalled") }, { label: "负面表情", rows: tagged(p.rows, "disliked") }],
  };
});
export const signalLines = (d: Effects): Line[] => d.signals.map(s => {
  const due = tagged(s.rows, "due"), acted = tagged(s.rows, "acted"), gone = tagged(s.rows, "gone");
  return {
    key: s.key, name: s.name, sub: [s.source, s.off && "已经停用"].filter(Boolean).join(" · "),
    cells: [{ label: "出现", rows: s.rows }, { label: "说不对", rows: s.disputes }, { label: "有人管", rows: acted, after: share(acted.length, due.length, d.few) },
      { label: "后来没有了", rows: gone, after: half(gone, d.few) }, { label: "没有之前推过", rows: tagged(gone, "pushed") }],
  };
});
export const tierLines = (d: Effects): Line[] => d.tiers.changes.map(c => ({ key: `${c.from}>${c.to}`, name: `${c.from} → ${c.to}`, cells: [{ label: "几件", rows: c.rows }] }));
/** 看得到的几行，和另外还有几行打不开。 */
export const opened = (rows: Row[]) => ({ list: rows.flatMap(r => r.line ?? []), hidden: rows.filter(r => !r.line).length });
