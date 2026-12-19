/** 记忆和 Wiki 共用的文字检查。 */
const HEDGE =
  /不能(证明|当作|视为|推广|据此|把|确认|说明|代表|认定)|无法(确认|证实|核实|判断|证明)|未见(最终|合并|发版|人工|实际|完成|授权|恢复|修复|明确)?(回执|结论|记录|说明)|材料(中)?未(见|提及|说明)|尚(待|未|无)(确认|证实|核实|定论|证据)|未提供.*回执|不(应|宜|可)(视为|当作|理解为|推断|据此)|并不(意味|代表|说明|等于)|不足以(证明|说明|确认)|有待(确认|核实|验证|进一步)|须进一步(核对|确认)|只能说明|仅能说明|不排除|可能(并)?不/g;

/** Clauses whose job is to disclaim rather than inform. */
export function hedgeClauses(text: string) {
  return (text.match(HEDGE) ?? []).length;
}

/** 免责话占了大半，或开头就在讲哪些事情无法确认。 */
export function isHedging(content: string): boolean {
  const clauses = hedgeClauses(content);
  if (clauses === 0) return false;
  const chars = content.length;
  if (clauses >= 3) return true;
  if (clauses >= 2 && chars > 120) return true;
  // The leading statement itself is the disclaimer ("X 不能证明 Y").
  const lead = content.split(/[。；;\n]/).filter(Boolean)[0] ?? "";
  if (new RegExp(HEDGE.source).test(lead) && chars > 60) return true;
  return false;
}

/** 叙述这次做过的调查。写经验或页面时也查先后经过。 */
const PROCESS = /^(本次|这次|此次|今天|刚才)?(经(过)?|我(们)?|助理)?(核对|排查|检查|查看|查阅|读取|调查|确认)(了|过|后|发现)|^(本次|这次|此次)(材料|消息|会话|运行|排查|整理)/;
export function isProcessLog(text: string, checkSequence: boolean) {
  return PROCESS.test(text) || (checkSequence && /(排查|查看|读取|核对)了.*(然后|之后|再)/.test(text));
}

/** "2026-10-16 某某在某群反馈/询问…": a retelling of what happened, dated at the front. */
const EVENT_LOG = /^(\d{4}[-年./]\d{1,2}[-月./]\d{1,2}日?|\d{1,2}月\d{1,2}日)[^，。]{0,4}[，, ]?[^，。]{0,30}?(反馈|询问|问|说明|报告|表示|分享|指出|回应|回复|发布|通知|确认|提出|讨论|要求|答复)/;
export function isEventLog(text: string) {
  return EVENT_LOG.test(text);
}

export const DEFAULT_DUPLICATE_THRESHOLD = 0.72;
export const DUPLICATE_CANDIDATES_PER_SPACE = 8;

export function bigrams(s: string) {
  const t = s.replace(/[\s，。；、,.;:：！？!?“”"'（）()【】\[\]]/g, "").toLowerCase();
  const out = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}
export function similarity(a: string, b: string) {
  return bigramSimilarity(bigrams(a), bigrams(b));
}
export function bigramSimilarity(x: Set<string>, y: Set<string>) {
  if (!x.size || !y.size) return 0;
  let inter = 0;
  for (const g of x) if (y.has(g)) inter++;
  return inter / (x.size + y.size - inter);
}
