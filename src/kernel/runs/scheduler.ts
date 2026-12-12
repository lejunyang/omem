import { HttpError } from "../../core/util.ts";
import { modules, onModuleSync } from "../modules/sync.ts";
import { recordIncident } from "../base/diagnostics/incidents.ts";
import { Cron } from "croner";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { json, newId, now } from "../../core/util.ts";
import { mark } from "../base/diagnostics/loop-monitor.ts";
import { withTrigger } from "./run-trigger.ts";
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
 * firing together they blocked the event loop for seconds at every :00. `previous` lists the crons a
 * default used to have; a stored row still holding one of them was never changed by the owner and is
 * moved to the new default, any other value is the owner's and stays.
 */
const DEFAULTS: { id: string; kind: string; cron: string; previous?: string[]; enabled: boolean; label: string }[] = [
  { id: "wiki-coverage", kind: "wiki-coverage", cron: "10 4 * * *", enabled: true, label: "每晚把尚未被页面引用的重点文档写进 Wiki（按统计信号排序，沿用规划、写作和核对）" },
  { id: "holiday-refresh", kind: "holiday-refresh", cron: "0 1 * * *", enabled: true, label: "每天刷新工作时间口径的公开节假日来源；失败时保留上次数据" },
  { id: "heartbeat", kind: "heartbeat", cron: "2-59/15 * * * *", previous: ["*/15 * * * *"], enabled: true, label: "巡检：到期提醒、等待回复与关注事项" },
  { id: "activity", kind: "activity", cron: "22-59/30 * * * *", previous: ["*/30 * * * *"], enabled: true, label: "记录代码仓库的活动：新提交和未提交的改动（只读本机 Git）" },
  { id: "learn", kind: "learn", cron: "12-59/15 * * * *", previous: ["*/15 * * * *"], enabled: true, label: "学习：每天按学习目标出新卡，到点提醒复习（没有学习目标时什么都不做）" },
  { id: "brief", kind: "brief", cron: "45 8 * * 1-5", enabled: false, label: "工作日早上的简报：今天最要紧的、替你备好的、清单里没有的变化；早上的“今天”开着时是那张卡的开头一段，不单独发" },
  { id: "weekly-report", kind: "weekly-report", cron: "0 17 * * 5", enabled: true, label: "周报：每周五下午把这周的关注、事项和流程、编码、会议、指标和本人近况写成个人空间里的 周报/<年>-W<周>.md，发一条不急的通知；本人在文件里改过的地方，下周照着写" },
  { id: "asks-backfill", kind: "asks-backfill", cron: "20 4 * * *", enabled: false, label: "补写问法：每批最多 20 个页面或记忆，每天默认最多 5 批；两次没有写成的跳过（config.batchesPerDay 可调每日批数）" },
  { id: "miss-scout", kind: "miss-scout", cron: "30 4 * * *", enabled: false, label: "核查没搜到的问题：每晚最多 60 条新线索，每批 10 条、并行 2，每天默认最多 6 批（config.batchesPerDay 可调）" },
  { id: "wiki-resolve", kind: "wiki-resolve", cron: "40 5 * * *", enabled: true, label: "Wiki 未决问题：每晚先查被读得最多的页面上的几个，长期没人读的页面上的旧问题不再追（没有未决问题时什么都不做）" },
  { id: "note-review", kind: "note-review", cron: "35 * * * *", enabled: true, label: "复核材料标注：另一个模型保留、撤回，拿不准的留给本人（一个空间攒够一批、或等满设定的小时数才复核）" },
  { id: "memory-review", kind: "memory-review", cron: "20 * * * *", enabled: true, label: "复核新写入的记忆：保留、改写或撤回（可配置成与写入不同的模型；一个空间攒够一批、或等满设定的小时数才复核，没有新记忆时什么都不做）" },
  { id: "item-sweep", kind: "item-sweep", cron: "7 * * * *", enabled: true, label: "事项收尾：没有新进展的按期限自动过期；本人在来源会话里回过、回了表情的，交给助理判断是否已办并关掉（都能在事项页恢复）" },
  { id: "learning-digest", kind: "learning-digest", cron: "20 9 * * *", enabled: true, label: "学到了什么：每天早上一条通知，列出 omem 自己从上一条以来的变化——回扫提名和写成的、改过的技能和规则、新写和替换的记忆、Wiki 页、收进评测集的题、等你决定的（没有变化时不发）" },
  { id: "item-digest", kind: "item-digest", cron: "30 9 * * *", enabled: true, label: "事项清点：每天一张卡片，列出自动收尾的和明天过期的，可逐条保留或恢复（没有变化时不发；开着“今天”时你的这部分进那张卡，不单独发）" },
  { id: "memory-organize", kind: "memory-organize", cron: "50 */2 * * *", enabled: true, label: "整理记忆目录：把还没归档的记忆放进目录，每周看一遍目录结构（拆、并、改名、补说明；没有新记忆时什么都不做）" },
  { id: "work-state", kind: "work-state", cron: "50 2 * * *", enabled: true, label: "每晚整理工作近况和人物卡：按最近几周本人说过话的会话、打开的文档、编码、事项、会议和找助手做的事，更新个人空间的 state/work 页面，给有新消息、常打交道的人更新人物卡（people/；没有新材料时什么都不做）" },
  { id: "dream", kind: "dream", cron: "30 3 * * *", enabled: true, label: "每晚整理记忆与页面：合并重复和存量整理写下的经验记忆、处理冲突与过期、按不足信号补漏（第一次只看最近 7 天；没有新的记忆、事项和对话时不做，变化不多时攒几晚再做）" },
  { id: "quality-audit", kind: "quality-audit", cron: "10 5 * * *", enabled: true, label: "每晚抽检：从助手自己写的页面里抽几页，由核对角色对照材料和代码看一遍，有事实问题的交回修改；按运行类型统计准确率，掉下来的那一类改成每页都看（没有新写的页面时什么都不做）" },
  { id: "profile-review", kind: "profile-review", cron: "10 4 * * *", enabled: true, label: "复盘 Agent 档案和内置角色：最近的运行和本人随后的纠正沉淀成它们的记忆，提示词、技能和设置的改动提为待确认的建议（最近没有足够运行或没有纠正时什么都不做）" },
  { id: "outcome-review", kind: "outcome-review", cron: "20 5 * * *", enabled: true, label: "回扫回答：发出满一天的回答由 outcome-reviewer 带着整段对话再读一遍，分成一件件事，判每次回答的结果、每件的类型，记下查数记录；只在设定的时段里排（默认凌晨 0–7 点），一段交完接着排下一段；本人标的和按表情记的不碰（时段和每天条数在设置 → 代你回复 里改）" },
  { id: "replay", kind: "replay", cron: "30 4 * * *", enabled: false, label: "夜间复盘：挑最近的问题回到提问时重答，基线和只改一处的变体对比，盲评后把结论用在记忆复核、材料级别和任务选型上（先给 replay-judge 选模型；每晚题数在设置 → 自检与复盘 里改）" },
  { id: "eval-collect", kind: "eval-collect", cron: "50 4 * * *", enabled: true, label: "评测集收题：每晚把最近被本人纠正过、得到负面表情的问答收进评测集，标“助手挑的”，冻结当时引用的证据和外部查询的返回（每晚最多 3 题，不调模型）；顺手清掉过期的工具录像" },
  { id: "repo-sync", kind: "repo-sync", cron: "5 * * * *", previous: ["0 * * * *"], enabled: true, label: "每小时同步代码仓库：拉取远端（只 fetch，不动工作目录），基线或工作目录有变化才重读变了的文件，刷新跟着的分支，清理过期的分支和交办索引，并检查受影响页面（没有变化时只问一次远端各分支的位置，不拉取）" },
  { id: "lark-curate", kind: "lark-curate", cron: "15 9 * * 1", enabled: false, label: "每周按设定方向筛选值得关注的飞书群（需要填写方向）" },
  { id: "lark-docs-watch", kind: "lark-docs-watch", cron: "40 4 * * *", enabled: true, label: "检查飞书文档有没有更新：上次修改后 7 天、1 个月、3 个月、半年、一年各查一次，有修改才重新读（没有飞书文档时什么都不做）" },
  { id: "digest", kind: "digest", cron: "1-59/10 * * * *", previous: ["*/10 * * * *"], enabled: true, label: "整理存量材料：按本人开的整理任务，一批一批地给材料分级、把重点材料提炼成知识页和记忆（没有进行中的整理任务时什么都不做）" },
  { id: "lark-readers", kind: "lark-readers", cron: "3-59/10 * * * *", previous: ["*/10 * * * *"], enabled: true, label: "同步谁能看飞书来的材料：群成员名单、文档是否对全公司公开、连了飞书的成员对其余文档的阅读权限，一批一批地刷新（成员据此读到记在别人空间里的群和文档）" },
  { id: "lark-poll", kind: "lark-poll", cron: "6-59/10 * * * *", previous: ["*/10 * * * *"], enabled: false, label: "采集飞书消息（全部或已订阅的会话，含附件和文档）、日程和妙记（只读）；被监听的群交给处理 Agent" },
  { id: "lark-kb-discover", kind: "lark-kb-discover", cron: "20 2 * * 0", enabled: true, label: "每周列出能看到的飞书知识库：新出现的浅读一层目录，交给助理按本人写的方向提归属建议（只读；lark-cli 没有本人登录时什么都不做）" },
  { id: "review-thread-sync", kind: "review-thread-sync", cron: "4-59/5 * * * *", previous: ["*/5 * * * *"], enabled: true, label: "读回平台上的评审讨论" },
  { id: "item-provider-sync", kind: "item-provider-sync", cron: "8-59/10 * * * *", previous: ["*/10 * * * *"], enabled: true, label: "同步订阅的外部事项和已授权的状态回写" },
  { id: "platform-sync", kind: "platform-sync", cron: "10-59/20 * * * *", previous: ["*/20 * * * *"], enabled: true, label: "同步盯着的平台内容：Figma、Notion、GitHub 等平台上你让助手盯着的文件、页面、仓库，改过的重新存成材料（以盯的人的连接读；没有盯着的东西时什么都不做）" },
  { id: "archive-sweep", kind: "archive-sweep", cron: "40 1 * * *", enabled: true, label: "每晚把该归到业务空间的材料从个人空间移走：挂在业务事项或规则上的工作文件跟过去；被业务页面、事项或记忆引用、同目录文档已归档、空间或归档规则有变化的个人空间材料，按预算交给归档判断（预算在归档规则页改；没有待判的什么都不做）" },
  { id: "lark-kb-read", kind: "lark-kb-read", cron: "30 2 * * *", enabled: true, label: "每晚从已归入空间的飞书知识库读一批文档，再把读到还没整理的交一批给整理：篇数和读取节奏在设置 → 采集 → 飞书知识库里设（选了全天持续读时这里只整理），空间里已有的不重复读（没有归入的知识库时什么都不做）" },
  { id: "peer-backup", kind: "peer-backup", cron: "15-59/20 * * * *", previous: ["*/20 * * * *"], enabled: true, label: "备份别的设备的数据：到期的备份看一眼那台设备连不连得上（直连或经别的设备），连得上就把它的数据拉进设定的目录；没有设置备份时什么都不做（omem peer backup）" },
];
export const scheduleLabels = Object.fromEntries(DEFAULTS.map((d) => [d.kind, d.label]));

export function ensureDefaultSchedules(app: App) {
  for (const d of DEFAULTS) {
    run(app.db, "insert or ignore into schedules(id,kind,cron,config,enabled) values(?,?,?,?,?)", d.id, d.kind, d.cron, "{}", d.enabled ? 1 : 0);
    // Only the cron moves; enabled, config and last run stay as they are.
    for (const old of d.previous ?? []) run(app.db, "update schedules set cron = ? where id = ? and kind = ? and cron = ?", d.cron, d.id, d.kind, old);
  }
}

export function listSchedules(app: App) {
  return all<Row>(app.db, "select * from schedules order by id").filter(s => !inactive.has(s.kind)).map(toSchedule);
}

/** An API can display a built-in task before the scheduler has seeded its row. */
export function defaultSchedule(id: string): Schedule | undefined {
  const d = DEFAULTS.find(d => d.id === id);
  return d ? { id: d.id, kind: d.kind, cron: d.cron, enabled: d.enabled, spaceId: null, config: {}, lastRunAt: null } : undefined;
}

export function upsertSchedule(app: App, input: Partial<Schedule> & { kind: string; cron: string }) {
  const existing = input.id && one<{ kind: string }>(app.db, "select kind from schedules where id = ?", input.id);
  if (inactive.has(input.kind) || (existing && inactive.has(existing.kind))) throw new HttpError(400, "模块已关闭，不能修改定时任务");
  new Cron(input.cron, { paused: true, timezone: app.config.timezone }).stop(); // validates
  const id = input.id ?? newId("sch");
  run(
    app.db,
    `insert into schedules(id,kind,cron,space_id,config,enabled) values(?,?,?,?,?,?)
     on conflict(id) do update set cron=excluded.cron, space_id=excluded.space_id, config=excluded.config, enabled=excluded.enabled`,
    id,
    input.kind,
    input.cron,
    input.spaceId ?? null,
    JSON.stringify(input.config ?? {}),
    input.enabled ? 1 : 0,
  );
  restartScheduler(app);
  return toSchedule(one<Row>(app.db, "select * from schedules where id = ?", id)!);
}

type Runner = (app: App, s: Schedule) => unknown;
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

let jobs: Cron[] = [];
let watchdog: NodeJS.Timeout | null = null;

/** One firing: marks the schedule as run, then hands it to its kind. Nothing here may throw into croner. */
function fire(app: App, s: Schedule, runner: Runner) {
  // A backup-only instance keeps only the backup (node-mode.ts); read at each firing, so switching needs no restart.
  if (inactive.has(s.kind) || scheduleHeld(app, s.kind)) return;
  const failed = (e: unknown) => {
    recordIncident(app, { area: "scheduler", code: "job-failed", severity: "error", message: String(e), spaceId: s.spaceId, detail: { schedule: s.id, kind: s.kind } });
    console.warn(`[omem] 定时任务 ${s.id} 失败`, e);
  };
  try {
    mark(`schedule ${s.kind}`);
    run(app.db, "update schedules set last_run_at = ? where id = ?", now(), s.id);
    // Runs the runner creates right away say which schedule fired them.
    const result = withTrigger({ via: "schedule", source: { kind: "schedule", id: s.id, name: DEFAULTS.find((d) => d.id === s.id)?.label.split(/[：:（]/)[0] ?? s.id } }, () => runner(app, s));
    void Promise.resolve(result).catch(failed);
  } catch (e) { failed(e); }
}

/** The zone the timers were last made in, and when it last changed: times missed before a change are not made up. */
let zoneNow = "";
let zoneChangedAt = 0;

export function restartScheduler(app: App) {
  if (zoneNow && zoneNow !== app.config.timezone) zoneChangedAt = Date.now();
  zoneNow = app.config.timezone;
  for (const j of jobs) j.stop();
  jobs = [];
  for (const s of listSchedules(app)) {
    if (!s.enabled) continue;
    const runner = runners.get(s.kind);
    if (!runner) continue;
    jobs.push(new Cron(s.cron, { timezone: app.config.timezone, protect: true }, () => fire(app, s, runner)));
  }
  // A firing the timer missed (it happened twice for the nightly dream with no trace, and a service
  // that was down at the time misses it too) is made up for within a minute or so.
  if (watchdog) clearInterval(watchdog);
  watchdog = setInterval(() => catchUpSchedules(app), 60_000);
  watchdog.unref();
}

/** After the owner changed the time zone: the timers are made again in it, if this process runs them. */
export function rezoneScheduler(app: App) {
  if (watchdog && zoneNow !== app.config.timezone) restartScheduler(app);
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
export function catchUpSchedules(app: App, at = new Date()): string[] {
  const fired: string[] = [];
  for (const s of listSchedules(app)) {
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
    fire(app, s, runner);
    fired.push(s.id);
  }
  return fired;
}

export function triggerSchedule(app: App, id: string) {
  const s = listSchedules(app).find((x) => x.id === id);
  if (!s) return false;
  runners.get(s.kind)?.(app, s);
  run(app.db, "update schedules set last_run_at = ? where id = ?", now(), s.id);
  return true;
}

export function nextRuns(app: App) {
  return Object.fromEntries(listSchedules(app).map((s) => [s.id, s.enabled && !scheduleHeld(app, s.kind) ? (new Cron(s.cron, { paused: true, timezone: app.config.timezone }).nextRun()?.toISOString() ?? null) : null]));
}

export function deleteSchedule(app: App, id: string) {
  const row = one<{ kind: string }>(app.db, "select kind from schedules where id = ?", id);
  if (row && inactive.has(row.kind)) throw new HttpError(400, "模块已关闭，不能删除定时任务");
  run(app.db, "delete from schedules where id = ?", id);
  restartScheduler(app);
}
