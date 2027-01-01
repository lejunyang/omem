/**
 * Metrics on the page (GET /api/metrics, src/context/metrics/http.ts): the shapes the board and a metric's details
 * share, and how their words read — the schedule, a metric with no numbers yet, the dimensions omem's
 * own daily numbers are split by.
 */
import { editableMetric } from "./metric-access";
import { fmt } from "../../../lib/time";

export type ViewKind = "line" | "area" | "bar" | "stack" | "compare" | "pie" | "table" | "number";
export type MetricView = { kind: ViewKind; compareBy?: string; ratio?: boolean; focus?: string };
export type MetricChange = { value: number; base: number | null; rel: number | null; flagged: boolean; good: boolean | null };
export type MetricStatus = "active" | "paused" | "proposed" | "dropped";
export type Metric = {
  id: string; name: string; unit: string; source: string; query: string; schedule: string; description: string; why: string; direction?: string; status: MetricStatus;
  baseline?: number; threshold?: number; changedBasis?: { day: string; note: string }[]; lastAt: string | null; nextAt: string | null; change: MetricChange | null; spark: number[]; figure: string | null; groups: number;
  latest: { label: string; values: { name: string; value: number }[] } | null; points: number; view: MetricView | null;
  planRef: string | null; plan: { id: string; title: string } | null; definedBy: "owner" | "agent" | "omem"; definedRun: string | null; confirmedAt: string | null; createdAt: string;
  itemId: string | null; itemTitle: string | null; lineId: string | null; lineTitle: string | null; spaceId: string;
  /** 不要时留的一句话；助手自己按门槛收掉的以 HOST_DROPPED 开头（src/context/metrics/metrics.ts）。 */
  ownerNote?: string | null; droppedAt?: string | null;
  lastError?: string;
  /** Taken by a saved script; everything but its name is the owner's to see (src/context/metrics/script-take.ts). */
  script?: { name: string; args?: Record<string, string | number | boolean>; after?: string; on_change?: "look" | "tell" };
  scriptState?: "ready" | "waiting" | "gone";
  take?: {
    trouble?: { kind: "run" | "output" | "dims" | "differs" | "stale" | "gone"; text: string; at: string };
    asked?: { runId: string; at: string };
    recent: { at: string; ok: boolean; runId?: string; words: string }[];
  };
};
/** What is wrong with the script, in two or three words. */
const TROUBLE = { run: "脚本没跑成", output: "输出读不出来", dims: "数的分法变了", differs: "和已有的数对不上", stale: "一直没有新数", gone: "脚本不在了" };
export const troubleNow = (m: Metric) => (m.take?.trouble ? TROUBLE[m.take.trouble.kind] : "");

/** The script part of the edit form; `args` as typed: 名字=值, several with commas. */
export type TakeForm = { name: string; args: string; after: string; onChange: "look" | "tell" };
const argsText = (a: NonNullable<Metric["script"]>["args"]) => Object.entries(a ?? {}).map(([k, v]) => `${k}=${v}`).join("，");
export const takeForm = (m: Metric): TakeForm => ({ name: m.script?.name ?? "", args: argsText(m.script?.args), after: m.script?.after ?? "", onChange: m.script?.on_change ?? "look" });
const typed = (v: string) => (/^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v === "true" || v === "false" ? v === "true" : v);
/** The script as the form has it; undefined when nothing about it changed, null when an agent takes it again. */
export function scriptOf(m: Metric, f: TakeForm): Metric["script"] | null | undefined {
  const was = takeForm(m);
  if (f.name === was.name && f.args === was.args && f.after === was.after && f.onChange === was.onChange) return undefined;
  if (!f.name) return null;
  // Arguments that were not touched keep their types.
  const args = f.args === was.args ? m.script?.args : Object.fromEntries(f.args.split(/[,，]/).map((x) => x.trim()).filter(Boolean).map((x) => {
    const i = x.indexOf("=");
    if (i < 1) throw new Error(`参数写成 名字=值：${x}`);
    return [x.slice(0, i).trim(), typed(x.slice(i + 1).trim())];
  }));
  return { name: f.name, ...(args && Object.keys(args).length ? { args } : {}), ...(f.after.trim() ? { after: f.after.trim() } : {}), ...(f.onChange === "tell" ? { on_change: "tell" as const } : {}) };
}
export const HOST_DROPPED = "助手自己收掉的：";
export type MetricTable = { labels: string[]; series: { name: string; values: (number | null)[] }[]; marks?: { label: string; text: string }[] };
/** When another threshold or baseline would have told, and the present ones, over the days with figures (src/context/metrics/trial.ts). */
export type ThresholdTrial = { now: string[]; next: string[]; days: number };
export type MetricDetail = { kind: ViewKind; charts: import("@omem-ai/plugin-sdk/charts").ChartSpec[]; table: MetricTable; points: { at: string; value: number; dims: Record<string, string> }[] };
/** `definition`: a data definition (数据/口径/<系统>/<对象>.md) with its system, last confirmed day and how often it was cited. */
export type DefinitionGap = "usage" | "question" | "anchor" | "column" | "meaning" | "row" | "conflict";
export const definitionGaps: Record<DefinitionGap, string> = {
  usage: "缺用途", question: "缺问法", anchor: "缺原文行号", column: "未识别到字段名", meaning: "字段缺含义", row: "场景行缺项", conflict: "字段含义冲突",
};
export type DefinitionLayout = { fields: number; uses: number; questions: number; anchored: number;
  rows: number; mapped: number; gaps: DefinitionGap[]; examples: string[] };
export type DataFile = { restricted?: boolean; layout?: DefinitionLayout | null; id: string; title: string; path: string; kind: "catalog" | "plan" | "note" | "report" | "definition"; itemId: string | null; spaceId: string; updatedAt: string; process?: boolean; system?: string; aliases?: string[]; tableName?: string | null; nameIssues?: ("short" | "multiple" | "duplicate" | "shared")[]; lastConfirmed?: string | null; unsettled?: number; uses?: number };

export const SCHEDULE: Record<string, string> = { none: "按需取", hourly: "每小时", daily: "每天", weekly: "每周" };
export const SCHEDULES = [{ value: "none", label: "按需取（用到时才取）" }, { value: "hourly", label: "每小时" }, { value: "daily", label: "每天" }, { value: "weekly", label: "每周" }];
export const KINDS: { value: ViewKind; label: string }[] = [
  { value: "line", label: "走势线" }, { value: "area", label: "面积（看量）" }, { value: "bar", label: "每天一根柱" }, { value: "stack", label: "叠加的柱（看合计）" },
  { value: "compare", label: "几组并排" }, { value: "pie", label: "最近一次的构成" }, { value: "table", label: "只列数" }, { value: "number", label: "只看最新的数" },
];
export const kindLabel = (k: ViewKind) => KINDS.find((x) => x.value === k)?.label ?? k;
export const pct = (r: number) => `${r > 0 ? "+" : ""}${Math.round(r * 1000) / 10}%`;
export const when = (iso: string) => fmt(iso, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
export const shortDay = (iso: string) => fmt(iso, { month: "numeric", day: "numeric" });
const clock = (iso: string) => fmt(iso, { hour: "2-digit", minute: "2-digit", hour12: false });

/** Units whose values average rather than add up (src/context/metrics/metrics.ts AVERAGED). */
const AVERAGED = /^(%|‰|ms|毫秒|秒|分钟|小时|天|倍|分)$/;
/** Whether a metric's groups add up to a whole: counts do; omem's own daily numbers are counts and totals. */
export const additive = (m: Pick<Metric, "unit" | "source">) => m.source === "omem" || !AVERAGED.test(m.unit.trim());

/** When the next number is taken, short: today's time, or the day and time. */
function nextText(m: Metric) {
  if (!m.nextAt || Date.parse(m.nextAt) - Date.now() < 15 * 60_000) return "几分钟内";
  const d = new Date(m.nextAt), now = new Date();
  return d.toDateString() === now.toDateString() ? clock(m.nextAt) : when(m.nextAt);
}
/** A metric without a number yet, in one short line (a tile, a row). */
export function notYet(m: Metric) {
  if (m.source === "omem") return "这段时间还没有";
  if (m.status === "paused") return "暂停中，不取数";
  if (m.schedule === "none") return "还没取到 · 用到时才取";
  return `还没取到 · 下次 ${nextText(m)}`;
}
/** The same, said fully (the details). */
export function notYetLong(m: Metric, work: boolean) {
  if (m.source === "omem") return "这段时间还没有记录，omem 每天统计一次。";
  if (m.status === "paused") return "暂停中，不取数。";
  const from = m.source && work ? `从${m.source}` : "";
  if (m.schedule === "none") return `按需取：助手用到它时才${from}取一次。${editableMetric(m) ? "要按时看，点“改”把取数改成每天。" : ""}`;
  return `${SCHEDULE[m.schedule] ?? m.schedule}${from}取一次，第一次在${nextText(m)}。`;
}
/** How often and when last, for the line under a number. */
export const takenText = (m: Metric) => `${SCHEDULE[m.schedule] ?? m.schedule}${m.lastAt ? ` · 上次 ${shortDay(m.lastAt)}` : ""}`;

export function origin(m: Metric) {
  if (m.definedBy === "omem") return "omem 自己每天统计";
  if (m.definedBy === "owner") return `你定的 · ${shortDay(m.createdAt)}`;
  return m.status === "proposed" ? `AI 提议 · ${shortDay(m.createdAt)}` : m.confirmedAt ? `AI 提议 · ${shortDay(m.createdAt)}，你 ${shortDay(m.confirmedAt)} 留下` : `AI 提议 · ${shortDay(m.createdAt)}`;
}

/** omem's own daily numbers are split by these (src/context/metrics/omem-usage.ts); a work metric's dimensions are named by whoever defined them. */
const DIM_NAMES: Record<string, string> = {
  kind: "类型", status: "结果", trigger: "经由", profile: "后端", model: "模型", label: "判成", judge: "谁判的", revised: "改判", review: "复查", source: "来源", decision: "决定", channel: "渠道",
};
const DIM_VALUES: Record<string, Record<string, string>> = {
  status: { done: "做完", failed: "失败", cancelled: "取消", running: "进行中", queued: "排队中" },
  trigger: { chat: "对话", web: "网页", lark: "飞书", schedule: "定时", mention: "有人找你", guest: "访客", rule: "规则", heartbeat: "定时巡检", api: "接口", peer: "别的设备" },
  label: { resolved: "解决了", next: "接着往下", supplement: "要补充", followup: "被追问", corrected: "被纠正", taken_over: "别人接手了", unrelated: "无关", silent: "没人接话", unjudged: "看不出", 未判: "还没判" },
  decision: { sent: "照发", edited: "改了再发", dropped: "没发", auto: "自动答", none: "没回", "owner-replied": "你自己回的" },
  channel: { web: "网页", lark: "飞书", mcp: "外部 Agent", api: "接口" },
};
export const dimName = (m: Pick<Metric, "source">, key: string) => (m.source === "omem" ? DIM_NAMES[key] ?? key : key);
export function dimValue(m: Pick<Metric, "source">, key: string, value: string) {
  // A whole JSON object kept as a value by an older version reads as its `via`.
  if (value.startsWith("{")) {
    try {
      const o = JSON.parse(value) as { via?: string };
      value = typeof o?.via === "string" ? o.via : "其他";
    } catch { /* not JSON after all */ }
  }
  return m.source === "omem" ? DIM_VALUES[key]?.[value] ?? value : value;
}
