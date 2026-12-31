import { address, isPage, type ObjectResults } from "./lookup.ts";
import { reasons, type Match } from "./rank.ts";

export const labels = { definition: "口径", work: "工作文件", page: "Wiki", case: "案例", source: "材料" };
export const describe = (m: Match) => ({
  ...m, address: address(m), kind: isPage(m) ? "page" as const : "source" as const,
  label: labels[m.type], why: reasons[m.matched],
});

export const forWeb = (r: ObjectResults) => ({ ...r, entries: r.entries.map(describe), related: r.related.map(describe) });
export function forAssistant(r: ObjectResults) {
  const lines = r.entries.map(m =>
    `- ${labels[m.type]} · ${m.title}〔${m.space}〕 ${m.href ?? address(m)}（${reasons[m.matched]}${m.hint ? " · " + m.hint : ""}${m.conflict ? " · 有易混条件或待确认项" : ""}）`);
  if (!lines.length) return "没有匹配的对象入口，仍需核对原文。\n\n";
  if (r.next) lines.push("还有候选，同一条件续查 object_cursor=" + r.next);
  if (r.related.length) lines.push("页面直接引用的原文，已核对位置", ...r.related.map(m =>
    `- page:${m.via} → ${m.href ?? address(m)} ${m.title}`));
  return ["对象入口（先核对用途和限制，同名或别名不能直接确定对象）", ...lines, "", ""].join("\n");
}
