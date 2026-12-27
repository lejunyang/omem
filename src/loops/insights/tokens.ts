// 用了多少 token: what the runs of the period reported, split the way the section's own filter asks.
import { all } from "../../core/db.ts";
import { sceneOf } from "./scenes.ts";
import { section, TOKEN_PARTS, TOKEN_SPLITS } from "./meta.ts";
import type { RunRow } from "./slots.ts";
import type { Metric, RecordRef, Section } from "./types.ts";
import { aiOf, dayAdd, localDay, metric, ORIGIN_LABELS, originOf, ratio, refRun, UNKNOWN, type Ctx } from "./counting.ts";

/**
 * Each run's last split token count (`run_events` of type `usage` with integer `input` and `output`;
 * backends report running totals, so the last one is the run's), for the runs started in the period.
 * The period's runs come off the insights index; each looks up its last count through the partial index
 * `progress_tokens`, which holds only such events. Context-window snapshots (`used` / `size`) are not counted.
 */
export const LAST_SPLIT_USAGE = `select max(seq) from run_events indexed by progress_tokens
    where run_id = r.id and type = 'usage' and json_type(data, '$.input') = 'integer' and json_type(data, '$.output') = 'integer'`;
export const TOKEN_SQL = `select r.id, json_extract(e.data, '$.input') input, json_extract(e.data, '$.output') output, json_extract(e.data, '$.cached') cached
  from runs r indexed by runs_insights cross join run_events e on e.run_id = r.id and e.seq = (${LAST_SPLIT_USAGE})
  where r.created_at >= ? and r.created_at < ?`;
export type Usage = { input: number; output: number; cached: number | null };
const read = new WeakMap<RunRow[], Map<string, Usage>>();
/** The period's counts, read once per counting and kept to the runs the viewer may see. */
export async function tokenUsage(c: Ctx): Promise<Map<string, Usage>> {
  let used = read.get(c.base);
  if (!used) {
    const visible = new Set(c.base.map(r => r.id));
    used = new Map();
    // PostgreSQL hands JSON numbers over as text: every value is a number before it is added.
    for (const r of await all<{ id: string; input: number | string; output: number | string; cached: number | string | null }>(c.app.db, TOKEN_SQL, c.f.start, c.f.end)) {
      if (!visible.has(r.id)) continue;
      const cached = r.cached === null || r.cached === undefined ? null : Number(r.cached);
      used.set(r.id, { input: Number(r.input) || 0, output: Number(r.output) || 0, cached: Number.isFinite(cached) ? cached : null });
    }
    read.set(c.base, used);
  }
  return used;
}

type Part = "all" | "input" | "output" | "cached";
// 合计、每日走势和各张拆分表反复引用同一次运行，每个分项只保留一份带值明细。
const values = new WeakMap<Usage, Partial<Record<Part, RecordRef>>>();
const partOf = (u: Usage, part: Part) => part === "input" ? u.input : part === "output" ? u.output : part === "cached" ? u.cached ?? 0 : u.input + u.output;
/** The columns a split shows for a part: both halves side by side for the total, else the one asked for. */
const columns = (part: Part): [Part, string][] => part === "all" ? [["input", "输入"], ["output", "输出"]] : [[part, TOKEN_PARTS.find(p => p.value === part)!.label]];

/** How a split groups runs, and the name a person reads for a group. Spaces and run kinds are named by the page. */
function splitOf(c: Ctx, by: string): { key: (r: RunRow) => string; name: (k: string) => string | Promise<string> } {
  switch (by) {
    case "backend": return { key: r => aiOf(r).profile ?? UNKNOWN, name: k => k === UNKNOWN ? k : c.names.backend(k) };
    case "scene": return { key: r => sceneOf(r), name: k => k };
    case "kind": return { key: r => r.kind, name: k => k };
    case "profile": return { key: r => r.spec ?? r.roles?.split("|").filter(Boolean)[0] ?? UNKNOWN, name: k => k };
    case "origin": return { key: r => originOf(r), name: k => ORIGIN_LABELS[k as keyof typeof ORIGIN_LABELS] ?? k };
    case "space": return { key: r => r.space_id ?? "不属于哪个空间", name: k => k };
    case "person": return { key: r => r.trigger_by ?? (r.user_id ? `user:${r.user_id}` : UNKNOWN), name: async k => k === UNKNOWN ? k : await c.names.person(k) };
    default: return { key: r => aiOf(r).model ?? UNKNOWN, name: async k => k === UNKNOWN ? k : await c.names.model(k) };
  }
}

/**
 * `params.by`: how the main table splits the tokens (模型 by default; see meta.ts TOKEN_SPLITS);
 * `params.part`: which part is counted and ranked (合计 = 输入 + 输出, or one of 输入 / 输出 / 缓存读).
 */
export async function tokensSection(c: Ctx, params: Record<string, string> = {}): Promise<Section> {
  const s = section("tokens");
  const by = TOKEN_SPLITS.some(x => x.value === params.by) ? params.by : "model";
  const part = (TOKEN_PARTS.some(x => x.value === params.part) ? params.part : "all") as Part;
  if (!c.runs.length) return { ...s, empty: "这段时间还没有记录。" };
  const used = await tokenUsage(c);
  const ran = c.runs.filter(r => used.has(r.id) || aiOf(r).profile || aiOf(r).model);
  const reported = c.runs.filter(r => used.has(r.id));
  const sum = (rs: RunRow[], p: Part) => rs.reduce((n, r) => n + partOf(used.get(r.id)!, p), 0);
  // Nothing reported is not zero tokens: the totals are then “—”.
  const total = (p: Part) => reported.length ? sum(reported, p) : null;
  const withValue = (rs: RunRow[], p: Part): RecordRef[] => rs.map(r => {
    const usage = used.get(r.id)!;
    let parts = values.get(usage);
    if (!parts) values.set(usage, parts = {});
    return parts[p] ??= { ...refRun(r), value: partOf(usage, p) };
  });
  const cached = reported.filter(r => used.get(r.id)!.cached !== null);
  const selected = part === "cached" ? cached : reported;
  const missing = ran.filter(r => !used.has(r.id));
  const partLabel = TOKEN_PARTS.find(p => p.value === part)!.label;

  s.metrics.push(
    metric(c, "tokens:total", "合计 token", total("all"), withValue(reported, "all"), "token", "输入加输出。输入已包含缓存读写，缓存读不重复相加。"),
    metric(c, "tokens:input", "输入", total("input"), withValue(reported, "input"), "token"),
    metric(c, "tokens:output", "输出", total("output"), withValue(reported, "output"), "token"),
    ...(cached.length ? [metric(c, "tokens:cached", "缓存读", sum(cached, "cached"), withValue(cached, "cached"), "token", "只算报了缓存读的运行。")] : []),
    metric(c, "tokens:reported", "报了 token 的运行", reported.length, withValue(reported, "all")),
    metric(c, "tokens:coverage", "报了的占比", ratio(reported.length, ran.length), ran.map(refRun), "%", "至少一轮报了输入和输出的运行，占有后端、模型或用量记录的运行的比例。每次运行只算一次，不能据此推算总消耗。"),
  );
  if (missing.length) {
    const done = missing.filter(r => r.status === "done").length;
    const stopped = missing.filter(r => r.status === "failed" || r.status === "cancelled").length;
    s.metrics.push(metric(c, "tokens:missing", "没报 token 的运行", missing.length, missing.map(refRun), "次",
      `已完成 ${done} 次，失败或取消 ${stopped} 次，其余 ${missing.length - done - stopped} 次。只报上下文占用的运行也算在这里。`));
  }
  if (selected.length) s.metrics.push(metric(c, "tokens:average", `平均每次（${partLabel}）`, Math.round(sum(selected, part) / selected.length), withValue(selected, part), "token"));
  if (part === "cached") s.notes.push(`缓存读的平均值和排行只算报了缓存读的 ${cached.length} 次运行。`);

  // By day: the parts the page asked for, stacked.
  const days = Array.from({ length: c.f.days }, (_, i) => dayAdd(c.f.from, i));
  const daily = new Map<string, RunRow[]>();
  for (const r of selected) { const d = localDay(r.created_at, c.app.config.timezone); const list = daily.get(d) ?? []; list.push(r); daily.set(d, list); }
  const cols = columns(part);
  if (selected.length) s.charts.push({ title: "每天的 token", kind: "area", stack: true, unit: "token", labels: days,
    series: cols.map(([p, name]) => ({ name, values: days.map(d => sum(daily.get(d) ?? [], p)) })),
    points: days.flatMap(d => cols.map(([p, name]) => metric(c, `tokens:day:${d}:${p}`, `${d} · ${name}`, sum(daily.get(d) ?? [], p), withValue(daily.get(d) ?? [], p), "token"))) });

  // The split the section's filter chose, the largest first; and who brought the runs about, beside it.
  const table = async (title: string, key: string, split: { key: (r: RunRow) => string; name: (k: string) => string | Promise<string> }, top = 12) => {
    const groups = new Map<string, RunRow[]>();
    for (const r of selected) { const k = split.key(r); const g = groups.get(k) ?? []; g.push(r); groups.set(k, g); }
    const sorted = [...groups].sort((a, b) => sum(b[1], part) - sum(a[1], part)).slice(0, top);
    for (const [k, rs] of sorted) {
      const row = await split.name(k);
      for (const [p, name] of cols) s.metrics.push(metric(c, `tokens:${key}:${k}:${p}`, `${row} · ${name}`, sum(rs, p), withValue(rs, p), "token", undefined, { table: title, row, col: name }));
      s.metrics.push(metric(c, `tokens:${key}:${k}:runs`, `${row} · 运行`, rs.length, withValue(rs, part), "次", undefined, { table: title, row, col: "运行" }));
    }
    if (groups.size > top) s.notes.push(`“${title}”只列 token 最多的 ${top} 组，另有 ${groups.size - top} 组。`);
  };
  const splitLabel = TOKEN_SPLITS.find(x => x.value === by)!.label;
  if (selected.length) {
    await table(`按${splitLabel}`, by, splitOf(c, by));
    if (by !== "origin") await table("谁发起的", "origin", splitOf(c, "origin"));
  }

  // Coverage: which backends report and which do not, so the totals above are read as what they are.
  const backends = new Map<string, RunRow[]>();
  for (const r of ran) { const k = aiOf(r).profile ?? UNKNOWN; const g = backends.get(k) ?? []; g.push(r); backends.set(k, g); }
  const silent: string[] = [];
  for (const [k, rs] of [...backends].sort((a, b) => b[1].length - a[1].length).slice(0, 12)) {
    const row = k === UNKNOWN ? k : c.names.backend(k);
    const yes = rs.filter(r => used.has(r.id)), no = rs.filter(r => !used.has(r.id));
    if (!yes.length) silent.push(row);
    s.metrics.push(metric(c, `tokens:coverage:${k}:yes`, `${row} · 报了`, yes.length, yes.map(refRun), "次", undefined, { table: "各后端报没报 token", row, col: "报了" }),
      metric(c, `tokens:coverage:${k}:no`, `${row} · 没报`, no.length, no.map(refRun), "次", undefined, { table: "各后端报没报 token", row, col: "没报" }));
  }
  if (silent.length) s.notes.push(`这段时间完全没报 token 的后端：${silent.join("、")}。它们的运行不在上面的数里。`);

  // The runs that used the most, each opening its own run.
  const top = [...selected].sort((a, b) => partOf(used.get(b.id)!, part) - partOf(used.get(a.id)!, part)).slice(0, 10);
  const seen = new Map<string, number>();
  for (const r of top) {
    const at = localDay(r.created_at, c.app.config.timezone).slice(5);
    const a = aiOf(r);
    let row = `${sceneOf(r)} · ${a.model ? await c.names.model(a.model) : c.names.backend(a.profile)} · ${at}`;
    const n = (seen.get(row) ?? 0) + 1; seen.set(row, n);
    if (n > 1) row = `${row}（${n}）`;
    const m: Metric = { ...metric(c, `tokens:top:${r.id}`, `${row}`, partOf(used.get(r.id)!, part), withValue([r], part), "token", undefined, { table: `最耗 token 的运行（${partLabel}）`, row, col: partLabel }), link: `#/runs/${r.id}` };
    s.metrics.push(m);
  }

  if (!reported.length) s.notes.push(ran.length ? `这段时间用过 AI 的 ${ran.length} 次运行都没有报 token，所以没有总量。` : "这段时间的运行都没有用到 AI。");
  s.notes.push(
    "每次运行按创建日期归组，取最后一条累计用量。多轮运行只累计有记录的轮次。上下文占用和没有关联运行的模型调用都不计入。",
    "这一块主动和后台都算，方便对比；“把系统自己的整理也算进来”的开关不影响这里。",
    "谁发起的：本人或成员在对话里问的、自己操作的，以及由此交办的编码和评审算“本人或成员发起”；访客提问、有人找你、群里同事的话算“访客和有人找你”；定时、规则、流程、别的设备派来的、跟进和巡检（提醒与跟进）、系统整理算“后台”；较早没记下触发方式的单列。",
    "任务按场景分（运行种类加 Agent 角色归成问答、排查、编码等）；“运行种类”是原始的类型，“Agent”是档案或角色。",
  );
  return s;
}
