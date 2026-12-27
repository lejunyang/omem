import { seqFilter } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { zoneMidnight, zonedParts } from "../../core/util.ts";
import { defineMetric, getMetric } from "./metrics.ts";

/**
 * omem's own use, kept day by day as metrics (source `omem`): how many runs of each kind and how they
 * ended, how long they took and on which AI, how answers were judged (by the owner or by the labelling
 * model, and whether a later pass revised it), what the 关注 cases decided, new conversations by channel,
 * and the tokens the runs reported (by backend and model, by kind and how they came in, which backends do not report).
 * Raw runs and events age out; these daily points stay, so the data page and later reviews have history.
 * Taken by the heartbeat once a day for the days not yet taken (up to 30 back).
 */
/** `retake`: the last this many days already taken are counted again (what they count still changes for a few days). */
type Def = { id: string; name: string; description: string; unit: string; sql: string; dims: string[]; retake?: number };

/** A run's last split token count (backends report running totals), found through the partial index that holds only those. */
const LAST_TOKENS = `select max(seq) from run_events indexed by progress_tokens where run_id = r.id and type = 'usage'
  and json_type(data, '$.input') = 'integer' and json_type(data, '$.output') = 'integer'`;
/** The day's runs that reported tokens: backend, model, kind, how they came in, and the counts (numbers on PostgreSQL too). */
const TOKENS = `select coalesce(json_extract(r.ai, '$.profile'), r.profile_id, '') profile, coalesce(json_extract(r.ai, '$.model'), '') model, r.kind,
    coalesce(case when json_valid(r.trigger) then json_extract(r.trigger, '$.via') else r.trigger end, '') trigger,
    cast(json_extract(e.data, '$.input') as integer) i, cast(json_extract(e.data, '$.output') as integer) o, cast(json_extract(e.data, '$.cached') as integer) c
  from runs r cross join run_events e on e.run_id = r.id and e.seq = (${LAST_TOKENS})
  where r.created_at >= ? and r.created_at < ?`;

const DEFS: Def[] = [
  {
    id: "omem.runs", name: "omem 运行数", unit: "次", description: "每天开始的运行，按类型、结果和触发方式分。",
    // `trigger` keeps how the run came in (its trigger's via), not the whole trigger: that names people and chats.
    sql: "select kind, status, coalesce(case when json_valid(trigger) then json_extract(trigger, '$.via') else trigger end, '') trigger, count(*) value from runs where created_at >= ? and created_at < ? group by 1, 2, 3", dims: ["kind", "status", "trigger"],
  },
  {
    id: "omem.run_minutes", name: "omem 运行时长", unit: "分钟", description: "每天结束的运行花的时间（开始到结束），按类型分。",
    sql: "select kind, round(sum((julianday(finished_at) - julianday(started_at)) * 1440), 1) value from runs where finished_at >= ? and finished_at < ? and started_at is not null group by 1", dims: ["kind"],
  },
  {
    id: "omem.runs_by_ai", name: "omem 各 AI 的运行", unit: "次", description: "每天结束的运行用的后端和模型。",
    sql: "select coalesce(json_extract(ai, '$.profile'), profile_id, '') profile, coalesce(json_extract(ai, '$.model'), '') model, count(*) value from runs where finished_at >= ? and finished_at < ? group by 1, 2", dims: ["profile", "model"],
  },
  {
    id: "omem.reply_outcomes", name: "回答有没有用", unit: "条", description: "每天发出的回答后来被判成什么（有改判按改判）：谁判的（本人 / 表情 / 宿主 / 模型），之后有没有被复判改过，夜里复查同意还是改了第一遍。复查在发出一到三天后，所以最近几天的数会再算一遍。",
    sql: "select coalesce(revised_label, label, '未判') label, case when label is null then '' when revised_by = '本人' or \"by\" in ('owner', '本人') then '本人' when revised_label is null and \"by\" in ('表情', '宿主') then \"by\" else '模型' end judge, case when revised_label is not null then '改判过' else '' end revised, case checked when 'confirmed' then '复查同意' when 'revised' then '复查改判' else '' end review, count(*) value from reply_outcomes where at >= ? and at < ? group by 1, 2, 3, 4", dims: ["label", "judge", "revised", "review"],
    retake: 4,
  },
  {
    id: "omem.cases", name: "关注和有人找你的案例", unit: "个", description: "每天新增的案例，按来源和本人的决定（照发、改了、没发、本人自己回、没回……）。",
    sql: "select source, coalesce(decision, case when owner_reply is not null then 'owner-replied' else 'none' end) decision, count(*) value from reply_samples where created_at >= ? and created_at < ? group by 1, 2", dims: ["source", "decision"],
  },
  {
    id: "omem.conversations", name: "新会话", unit: "个", description: "每天新开的会话，按渠道。",
    sql: "select channel, count(*) value from conversations where created_at >= ? and created_at < ? group by 1", dims: ["channel"],
  },
  // Tokens (the data page's 用了多少 token): each run's last split count, by the day it started. Runs still
  // going when a day is taken report later, so the last two days are counted again.
  {
    id: "omem.tokens", name: "omem token 用量", unit: "token", description: "每天开始的运行报上来的输入和输出 token，按后端和模型分。没报 token 的运行不在里面，见“omem 报没报 token”。",
    sql: `with u as materialized (${TOKENS}) select profile, model, '输入' part, sum(i) value from u group by 1, 2 union all select profile, model, '输出', sum(o) from u group by 1, 2`,
    dims: ["profile", "model", "part"], retake: 2,
  },
  {
    id: "omem.tokens_by_kind", name: "omem 各类运行的 token", unit: "token", description: "每天开始的运行报上来的输入和输出 token，按运行类型和触发方式（对话、定时、规则……）分。",
    sql: `with u as materialized (${TOKENS}) select kind, trigger, '输入' part, sum(i) value from u group by 1, 2 union all select kind, trigger, '输出', sum(o) from u group by 1, 2`,
    dims: ["kind", "trigger", "part"], retake: 2,
  },
  {
    id: "omem.tokens_cached", name: "omem 缓存读 token", unit: "token", description: "每天开始的运行报上来的缓存读 token，按后端和模型分。输入已经包含缓存读，合计时不再加一次。",
    sql: `with u as materialized (${TOKENS}) select profile, model, sum(c) value from u where c is not null group by 1, 2`, dims: ["profile", "model"], retake: 2,
  },
  {
    id: "omem.token_runs", name: "omem 报没报 token", unit: "次", description: "按后端统计有多少次运行报了 token，多少次没报。",
    sql: `select coalesce(json_extract(r.ai, '$.profile'), r.profile_id, '') profile, case when exists (${LAST_TOKENS.replace("max(seq)", "1")}) then '报了' else '没报' end reported, count(*) value
      from runs r where r.created_at >= ? and r.created_at < ? and (r.ai is not null or r.profile_id is not null or exists (${LAST_TOKENS.replace("max(seq)", "1")})) group by 1, 2`,
    dims: ["profile", "reported"], retake: 2,
  },
];

const KEY = "omem_usage_snapshot_day";
const addDays = (day: string, n: number) => new Date(Date.parse(day) + n * 86400_000).toISOString().slice(0, 10);

type Point = Record<string, string | number>;

// 夏令时切换当天可能只有 23 小时，或者有 25 小时。各项统计共用相邻两个本地零点。
function dailyReader(app: App, tz: string) {
  const starts = new Map<string, string>();
  const start = (day: string) => {
    if (!starts.has(day)) starts.set(day, zoneMidnight(day, tz).toISOString());
    return starts.get(day)!;
  };
  return (def: Def, day: string) => all<Point>(app.db, def.sql, start(day), start(addDays(day, 1)));
}

async function writeDay(app: App, def: Def, day: string, at: string, points: Point[]) {
  for (const r of points) {
    const dims = Object.fromEntries(def.dims.map((k) => [k, String(r[k] ?? "")]).filter(([, v]) => v !== ""));
    const key = JSON.stringify(Object.fromEntries(Object.entries(dims).sort(([a], [b]) => a.localeCompare(b))));
    await run(app.db, "insert into metric_points(metric_id,at,value,dims,note,run_id,created_at) values(?,?,?,?,null,null,?) on conflict(metric_id,at,dims) do update set value=excluded.value, created_at=excluded.created_at", def.id, day, Number(r.value) || 0, key, at);
  }
}

/** Refresh only token snapshots affected by an explicit backfill. If raw runs
 * have aged out, do not replace the longer-lived history with a partial day. */
export async function refreshTokenDays(app: App, created: Set<string>) {
  const tz = app.config.timezone || "Asia/Shanghai";
  const at = new Date().toISOString();
  const read = dailyReader(app, tz);
  const definitions = DEFS.filter(d => d.id.startsWith("omem.token"));
  const coverage = definitions.find(d => d.id === "omem.token_runs")!;
  const runs = DEFS.find(d => d.id === "omem.runs")!;
  const total = (rows: Point[]) => rows.reduce((n, r) => n + Number(r.value), 0);
  const local = new Intl.DateTimeFormat("en-CA", { timeZone: tz });
  // A day at a time: counting them all would hold the write lock over every day.
  for (const day of new Set([...created].map(t => local.format(new Date(t))))) await withinTx(app.db, async () => {
    const before = await one<{ tracked: number; runs: number }>(app.db, `select
      sum(case when metric_id='omem.token_runs' then value else 0 end) tracked,
      sum(case when metric_id='omem.runs' then value else 0 end) runs
      from metric_points where metric_id in ('omem.token_runs','omem.runs') and at=?`, day);
    if (!before?.tracked) return;
    // 直接核对将要写回的运行数。没记后端或模型、只报了用量的运行也算在内。
    const counts = await read(coverage, day);
    if (total(counts) < before.tracked) return;
    // 新补上一条用量可能刚好抵消一条已清理的运行，还要核对当天所有运行。
    if (before.runs && total(await read(runs, day)) < before.runs) return;
    for (const def of definitions) {
      await run(app.db, "delete from metric_points where metric_id=? and at=?", def.id, day);
      await writeDay(app, def, day, at, def === coverage ? counts : await read(def, day));
    }
  });
}

/** Take the days not yet taken, up to yesterday (at most `maxDays` back). Returns the days taken. */
export async function snapshotOmemUsage(app: App, opts: { now?: Date; maxDays?: number } = {}) {
  const tz = app.config.timezone || "Asia/Shanghai";
  const today = zonedParts(opts.now ?? new Date(), tz).date;
  const last = (await one<{ value: string }>(app.db, "select value from kv where key = ?", KEY))?.value;
  const days: string[] = [], before: string[] = [];
  for (let i = opts.maxDays ?? 30; i >= 1; i--) {
    const d = addDays(today, -i);
    if (!last || d > last) days.push(d); else before.push(d);
  }
  if (!days.length) return [];
  // A metric added since the last snapshot (the token ones) starts with the days already taken, as far back as the others look.
  const fresh = await seqFilter(DEFS, async (def) => !await getMetric(app, def.id));
  for (const def of fresh) await defineMetric(app, { id: def.id, name: def.name, description: def.description, unit: def.unit, source: "omem", query: "omem 每天自己统计（宿主写入，不用取数）", schedule: "none", why: "omem 自己每天做了多少、做得怎么样，原始记录过期以后也能回看" }, { by: "omem" });
  const at = new Date().toISOString();
  const read = dailyReader(app, tz);
  const take = async (def: Def, day: string) => writeDay(app, def, day, at, await read(def, day));
  for (const day of days) for (const def of DEFS) await take(def, day);
  // 新指标补历史时，留出下面会重算的几天。
  for (const def of fresh) {
    const retakeFrom = addDays(days[0], -(def.retake ?? 0));
    for (const day of before) if (day < retakeFrom) await take(def, day);
  }
  // Days already taken whose counts still move (a reply's label is read again a day or three later):
  // their points are dropped and counted afresh, so a combination that went to zero does not linger.
  if (last)
    for (const def of DEFS.filter((d) => d.retake)) {
      for (let i = 1; i <= def.retake!; i++) {
        const d = addDays(days[0], -i);
        if (d > last) continue;
        await run(app.db, "delete from metric_points where metric_id = ? and at = ?", def.id, d);
        await take(def, d);
      }
    }
  for (const def of DEFS) await run(app.db, "update metrics set last_at = ? where id = ?", at, def.id);
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", KEY, days.at(-1)!);
  return days;
}
