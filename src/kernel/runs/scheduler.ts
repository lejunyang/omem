import { HttpError } from "../../core/util.ts";
import { modules, onModuleSync } from "../modules/sync.ts";
import { recordIncident } from "../base/diagnostics/incidents.ts";
import { Cron } from "croner";
import type { App } from "../../core/app.ts";
import { all, one, run, oneAtATime, dbTurn, dbStart } from "../../core/db.ts";
import { json, newId, now } from "../../core/util.ts";
import { mark } from "../base/diagnostics/loop-monitor.ts";
import { withTrigger } from "./run-trigger.ts";
import { insertScheduleIfMissing } from "./schedule-rows.ts";
import { scheduleHeld } from "../base/node-mode.ts";

export type Schedule = { id: string; kind: string; cron: string; spaceId: string | null; config: Record<string, unknown>; enabled: boolean; lastRunAt: string | null };
type Row = { id: string; kind: string; cron: string; space_id: string | null; config: string; enabled: number; last_run_at: string | null };
const toSchedule = (r: Row): Schedule => ({ id: r.id, kind: r.kind, cron: r.cron, spaceId: r.space_id, config: json(r.config, {}), enabled: !!r.enabled, lastRunAt: r.last_run_at });

/**
 * Built-in schedules exist from the start. A library created after a default changed gets the new
 * default; existing ones keep the row they have (`insert or ignore`), so turning the nightly dream on
 * by default does not switch it on for libraries that already had it off.
 *
 * Frequent tasks start at different minutes (`1-59/10`, `3-59/10`, …) rather than all on the hour:
 * firing together they blocked the event loop for seconds at every :00.
 */
const DEFAULTS: { id: string; kind: string; cron: string; enabled: boolean; label: string }[] = [
  { id: "holiday-refresh", kind: "holiday-refresh", cron: "0 1 * * *", enabled: true, label: "每天刷新工作时间口径的公开节假日来源；失败时保留上次数据" },
  { id: "heartbeat", kind: "heartbeat", cron: "2-59/15 * * * *", enabled: true, label: "巡检：到期提醒、等待回复与关注事项" },
  { id: "activity", kind: "activity", cron: "22-59/30 * * * *", enabled: true, label: "记录代码仓库的活动：新提交和未提交的改动（只读本机 Git）" },
  { id: "asks-backfill", kind: "asks-backfill", cron: "20 4 * * *", enabled: false, label: "补写问法：每批最多 20 个页面或记忆，每天默认最多 5 批；两次没有写成的跳过（config.batchesPerDay 可调每日批数）" },
  { id: "note-review", kind: "note-review", cron: "35 * * * *", enabled: true, label: "复核材料标注：另一个模型保留、撤回，拿不准的留给本人（一个空间攒够一批、或等满设定的小时数才复核）" },
  { id: "item-sweep", kind: "item-sweep", cron: "7 * * * *", enabled: true, label: "事项收尾：没有新进展的按期限自动过期；本人在来源会话里回过、回了表情的，交给助理判断是否已办并关掉（都能在事项页恢复）" },
  { id: "quality-audit", kind: "quality-audit", cron: "10 5 * * *", enabled: true, label: "每晚抽检：从助手自己写的页面里抽几页，由核对角色对照材料和代码看一遍，有写错的交回，只改指出的几处；按运行类型统计准确率，掉下来的那一类改成每页都看（没有新写的页面时什么都不做）" },
  { id: "profile-review", kind: "profile-review", cron: "10 4 * * *", enabled: true, label: "复盘 Agent 档案和内置角色：最近的运行和本人随后的纠正沉淀成它们的记忆，提示词、技能和设置的改动提为待确认的建议（最近没有足够运行或没有纠正时什么都不做）" },
  { id: "outcome-review", kind: "outcome-review", cron: "20 5 * * *", enabled: true, label: "回扫回答：发出满一天的回答由 outcome-reviewer 带着整段对话再读一遍，分成一件件事，判每次回答的结果、每件的类型，记下查数记录；只在设定的时段里排（默认凌晨 0–7 点），一段交完接着排下一段；本人标的和按表情记的不碰（时段和每天条数在设置 → 代你回复 里改）" },
  { id: "repo-sync", kind: "repo-sync", cron: "5 * * * *", enabled: true, label: "每小时同步代码仓库：拉取远端（只 fetch，不动工作目录），基线或工作目录有变化才重读变了的文件，刷新跟着的分支，清理过期的分支和交办索引，并检查受影响页面（没有变化时只问一次远端各分支的位置，不拉取）" },
  { id: "digest", kind: "digest", cron: "1-59/10 * * * *", enabled: true, label: "整理存量材料：按本人开的整理任务，一批一批地给材料分级、把重点材料提炼成知识页和记忆（没有进行中的整理任务时什么都不做）" },
  { id: "platform-sync", kind: "platform-sync", cron: "10-59/20 * * * *", enabled: true, label: "同步盯着的平台内容：Figma、Notion、GitHub 等平台上你让助手盯着的文件、页面、仓库，改过的重新存成材料（以盯的人的连接读；没有盯着的东西时什么都不做）" },
  { id: "archive-sweep", kind: "archive-sweep", cron: "40 1 * * *", enabled: true, label: "每晚把该归到业务空间的材料从个人空间移走：挂在业务事项或规则上的工作文件跟过去；被业务页面、事项或记忆引用、同目录文档已归档、空间或归档规则有变化的个人空间材料，按预算交给归档判断（预算在归档规则页改；没有待判的什么都不做）" },
  { id: "homing-digest", kind: "homing-digest", cron: "30 9 * * 1", enabled: true, label: "每周一告诉成员上周有哪些文档归到了团队空间（没有就不发）" },
  { id: "erasure", kind: "erasure", cron: "6-59/10 * * * *", enabled: true, label: "擦除：删掉的内容过了反悔的时间就真正擦掉，中途断电的接着做完（没有要擦的什么都不做）" },
  { id: "material-checks", kind: "material-checks", cron: "7-59/10 * * * *", enabled: true, label: "处理插件没有响应的时候停着的内容，恢复后补上；停了半小时还没好就提醒（没有停着的什么都不做）" },
  { id: "reading-store", kind: "reading-store", cron: "15 9 * * 1", enabled: true, label: "每周汇总长期没有读出结果的群聊，提议改为只入库（ingest.tiers.storeAfterEmpty 为 0 时不提）" },
  { id: "peer-backup", kind: "peer-backup", cron: "15-59/20 * * * *", enabled: true, label: "备份别的设备的数据：到期的备份看一眼那台设备连不连得上（直连或经别的设备），连得上就把它的数据拉进设定的目录；没有设置备份时什么都不做（omem peer backup）" },
];
export const scheduleLabels = Object.fromEntries(DEFAULTS.map((d) => [d.kind, d.label]));

export async function ensureDefaultSchedules(app: App) {
  for (const d of DEFAULTS) await insertScheduleIfMissing(app.db, d);
}

export async function listSchedules(app: App) {
  return (await all<Row>(app.db, "select * from schedules order by id")).filter(s => !inactive.has(s.kind)).map(toSchedule);
}

/** An API can display a built-in task before the scheduler has seeded its row. */
export function defaultSchedule(id: string): Schedule | undefined {
  const d = DEFAULTS.find(d => d.id === id);
  return d ? { id: d.id, kind: d.kind, cron: d.cron, enabled: d.enabled, spaceId: null, config: {}, lastRunAt: null } : undefined;
}

export async function upsertSchedule(app: App, input: Partial<Schedule> & { kind: string; cron: string }) {
  const existing = input.id && await one<{ kind: string }>(app.db, "select kind from schedules where id = ?", input.id);
  if (inactive.has(input.kind) || (existing && inactive.has(existing.kind))) throw new HttpError(400, "模块已关闭，不能修改定时任务");
  new Cron(input.cron, { paused: true, timezone: app.config.timezone }).stop(); // validates
  const id = input.id ?? newId("sch");
  // Like a preset switch, re-enabling skips missed times while off. Never-run tasks keep their null marker.
  await run(
    app.db,
    `insert into schedules(id,kind,cron,space_id,config,enabled) values(?,?,?,?,?,?)
     on conflict(id) do update set cron=excluded.cron, space_id=excluded.space_id, config=excluded.config,
       last_run_at=case when schedules.enabled=0 and excluded.enabled=1 and schedules.last_run_at is not null then ? else schedules.last_run_at end,
       enabled=excluded.enabled`,
    id,
    input.kind,
    input.cron,
    input.spaceId ?? null,
    JSON.stringify(input.config ?? {}),
    input.enabled ? 1 : 0,
    now(),
  );
  await refreshScheduler(app);
  return toSchedule((await one<Row>(app.db, "select * from schedules where id = ?", id))!);
}

type Runner = (app: App, s: Schedule) => unknown | Promise<unknown>;
const runners = new Map<string, Runner>();
export function registerScheduleKind(kind: string, runner: Runner) {
  runners.set(kind, runner);
}

const coreCount = DEFAULTS.length;
const inactive = new Set<string>();
onModuleSync(enabled => {
  const core = DEFAULTS.slice(0, coreCount);
  const previousKinds = new Set(DEFAULTS.slice(coreCount).map(d => d.kind));
  const registered = new Set([...runners.keys()].filter(kind => !previousKinds.has(kind)));
  const ids = new Map(core.map(d => [d.id, "核心"]));
  const kinds = new Map(core.map(d => [d.kind, "核心"]));
  const adopted = new Map<string, string>();
  for (const m of modules()) {
    for (const name of m.adopts?.schedules ?? []) {
      if (core.some(d => d.id === name || d.kind === name)) throw new Error(`模块 ${m.id} 接管的定时任务仍在核心清单里：${name}`);
      if (!m.schedules?.some(s => s.id === name || s.kind === name)) throw new Error(`模块 ${m.id} 接管的定时任务未声明：${name}`);
      const owner = adopted.get(name);
      if (owner && owner !== m.id) throw new Error(`模块 ${m.id} 与模块 ${owner} 接管的定时任务重复：${name}`);
      adopted.set(name, m.id);
    }
    for (const s of m.schedules ?? []) {
      const owns = m.adopts?.schedules?.some(name => name === s.id || name === s.kind);
      const owner = ids.get(s.id) ?? kinds.get(s.kind);
      if (owner || (registered.has(s.kind) && !owns)) throw new Error(`模块 ${m.id} 的定时任务与 ${owner ?? "核心处理者"} 重复：${s.id} / ${s.kind}`);
      ids.set(s.id, m.id);
      kinds.set(s.kind, m.id);
    }
  }
  for (const d of DEFAULTS.splice(coreCount)) {
    runners.delete(d.kind);
    delete scheduleLabels[d.kind];
  }
  inactive.clear();
  for (const m of modules()) for (const s of m.schedules ?? []) {
    if (!enabled.includes(m)) {
      inactive.add(s.kind);
      if (m.adopts?.schedules?.some(name => name === s.id || name === s.kind)) runners.delete(s.kind);
      continue;
    }
    DEFAULTS.push(s);
    scheduleLabels[s.kind] = s.label;
    registerScheduleKind(s.kind, s.run);
  }
});

let scheduler: { app: App; jobs: Cron[]; watchdog: NodeJS.Timeout } | undefined;

export function stopScheduler(app: App) {
  if (scheduler?.app !== app) return;
  for (const job of scheduler.jobs) job.stop();
  clearInterval(scheduler.watchdog);
  scheduler = undefined;
}

async function failed(app: App, s: Schedule, e: unknown) {
  await recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e), spaceId: s.spaceId, detail: { schedule: s.id, kind: s.kind } });
  console.warn(`[omem] 定时任务 ${s.id} 失败`, e);
}
/** The kind's own work; nobody waits for it. */
async function hand(app: App, s: Schedule, runner: Runner) {
  try { await runner(app, s); } catch (e) { await failed(app, s, e); }
}

/** One firing: marks the schedule as run, then hands it to its kind. Nothing here may throw into croner. */
async function fire(app: App, s: Schedule, runner: Runner) {
  // A backup-only instance keeps only the backup (node-mode.ts); read at each firing, so switching needs no restart.
  if (inactive.has(s.kind) || scheduleHeld(app, s.kind)) return;
  try {
    mark(`schedule ${s.kind}`);
    await run(app.db, "update schedules set last_run_at = ? where id = ?", now(), s.id);
    // Runs the runner creates right away say which schedule fired them.
    void withTrigger({ via: "schedule", source: { kind: "schedule", id: s.id, name: DEFAULTS.find((d) => d.id === s.id)?.label.split(/[：:（]/)[0] ?? s.id } }, () => dbTurn(() => hand(app, s, runner)));
  } catch (e) { await failed(app, s, e); }
}

/** The zone the timers were last made in, and when it last changed: times missed before a change are not made up. */
let zoneNow = "";
let zoneChangedAt = 0;

export async function restartScheduler(app: App) {
  installTimers(app, await listSchedules(app));
}

function installTimers(app: App, listed: Schedule[]) {
  if (zoneNow && zoneNow !== app.config.timezone) zoneChangedAt = Date.now();
  zoneNow = app.config.timezone;
  // Stopped and set up again in one go: two restarts at once would leave the timers of one of them running.
  if (scheduler) stopScheduler(scheduler.app);
  const jobs: Cron[] = [];
  for (const s of listed) {
    if (!s.enabled) continue;
    const runner = runners.get(s.kind);
    if (!runner) continue;
    jobs.push(new Cron(s.cron, { timezone: app.config.timezone, protect: true }, () => dbTurn(() => fire(app, s, runner))));
  }
  // A firing the timer missed (it happened twice for the nightly dream with no trace, and a service
  // that was down at the time misses it too) is made up for within a minute or so.
  const watchdog = setInterval(oneAtATime(() => catchUpSchedules(app)), 60_000);
  watchdog.unref();
  scheduler = { app, jobs, watchdog };
}

/** Refresh existing timers without starting background jobs in setup or the CLI. */
export async function refreshScheduler(app: App) {
  if (scheduler?.app !== app) return;
  const listed = await listSchedules(app);
  // The service may have stopped while we were reading the new settings.
  if (scheduler?.app === app) installTimers(app, listed);
}

/** After the owner changed the time zone: the timers are made again in it, if this process runs them. */
export async function rezoneScheduler(app: App) {
  if (zoneNow !== app.config.timezone) await refreshScheduler(app);
}

/** How late a missed firing may still be made up: later than this it waits for its next time. */
export const CATCH_UP_WITHIN_MS = 6 * 3600_000;
/** The timer's own grace: a firing this recent is left to it. */
const CATCH_UP_AFTER_MS = 90_000;
/** A task whose next time is this close is not made up for. */
const CATCH_UP_SKIP_NEXT_MS = 3600_000;

/**
 * Schedules whose last scheduled time passed without a firing (last_run_at older than it): run each
 * once now and say so in the log. Tasks that run again within the hour wait for that; a schedule
 * that never ran is left alone (a new library or a newly enabled task starts at its next time), so
 * is one missed longer ago than CATCH_UP_WITHIN_MS.
 */
export async function catchUpSchedules(app: App, at = new Date()): Promise<string[]> {
  const fired: string[] = [];
  for (const s of await listSchedules(app)) {
    if (!s.enabled || !s.lastRunAt || scheduleHeld(app, s.kind)) continue;
    const runner = runners.get(s.kind);
    if (!runner) continue;
    let due: Date | undefined, next: Date | null | undefined;
    try {
      const c = new Cron(s.cron, { paused: true, timezone: app.config.timezone });
      due = c.previousRuns(1, at)[0];
      next = c.nextRun(at);
    } catch {
      continue;
    }
    // Frequent tasks (every few minutes) just wait for their next time.
    if (!due || (next && next.getTime() - at.getTime() < CATCH_UP_SKIP_NEXT_MS)) continue;
    const late = at.getTime() - due.getTime();
    if (late < CATCH_UP_AFTER_MS || late > CATCH_UP_WITHIN_MS || Date.parse(s.lastRunAt) >= due.getTime() || due.getTime() < zoneChangedAt) continue;
    console.warn(`[omem] 定时任务 ${s.id} 错过了 ${due.toISOString()} 的时间点（上次 ${s.lastRunAt}），现在补跑`);
    await fire(app, s, runner);
    fired.push(s.id);
  }
  return fired;
}

export async function triggerSchedule(app: App, id: string) {
  const s = (await listSchedules(app)).find((x) => x.id === id);
  if (!s) return false;
  const runner = runners.get(s.kind);
  if (!runner) return false;
  // What stops it from starting is told to whoever pressed it; what goes wrong later, nobody waits for.
  let begun = false;
  await dbStart(async () => { try { await runner(app, s); } catch (e) { if (!begun) throw e; await failed(app, s, e); } });
  begun = true;
  await run(app.db, "update schedules set last_run_at = ? where id = ?", now(), s.id);
  return true;
}

export async function nextRuns(app: App) {
  return Object.fromEntries((await listSchedules(app)).map((s) => [s.id, s.enabled && !scheduleHeld(app, s.kind) ? (new Cron(s.cron, { paused: true, timezone: app.config.timezone }).nextRun()?.toISOString() ?? null) : null]));
}

export async function deleteSchedule(app: App, id: string) {
  const row = await one<{ kind: string }>(app.db, "select kind from schedules where id = ?", id);
  if (row && inactive.has(row.kind)) throw new HttpError(400, "模块已关闭，不能删除定时任务");
  await run(app.db, "delete from schedules where id = ?", id);
  await refreshScheduler(app);
}
