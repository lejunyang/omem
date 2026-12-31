import { seqFilter } from "../../../core/seq.ts";
import { uptime } from "node:os";
import type { App } from "../../../core/app.ts";
import { all, one, run, setKv, withinTx } from "../../../core/db.ts";
import { json, localStamp } from "../../../core/util.ts";
import { notifyHostRecurring } from "../../asks/notify.ts";
import { canReadRun } from "../../identity/permissions.ts";
import { hostAccount } from "../../identity/space-jobs.ts";
import { inBackground } from "../../db/busy.ts";
import { addPoints, dimsKey, ensureHealthMetrics } from "./health.ts";
import { recordIncident } from "./incidents.ts";

/**
 * Whether the service that ran before this one ended on purpose. The process manager starts a crashed service
 * again within seconds, so nobody would notice: every start counts what brought it (`omem.health.restarts`,
 * daily points kept for good), and one that nobody asked for is told to the owner at once.
 */

const KEY = "service:session";
const ALIVE_MS = 60_000;
/** Crashes this soon after one another are one card that counts them, not a card each. */
const FOLD_HOURS = 1;

type Session = { startedAt: string; aliveAt: string; stoppingAt?: string };
/** crash: an error nobody caught. reboot: the machine itself started again. killed: gone without a word (out of memory, kill -9). */
export type RestartCause = "planned" | "crash" | "reboot" | "killed";
const CAUSE_TEXT: Record<Exclude<RestartCause, "planned">, string> = {
  crash: "程序出错退出", reboot: "机器重启或断电", killed: "进程被强制结束，没有留下报错（常见的是内存不足）",
};

const session = async (app: App) => json<Session | null>((await one<{ value: string }>(app.db, "select value from kv where key = ?", KEY))?.value, null);
const save = (app: App, s: Session) => setKv(app.db, KEY, JSON.stringify(s));

/** First thing when asked to stop: what is cut off after this was meant to end. */
export async function noteServiceStopping(app: App) {
  await withinTx(app.db, async () => {
    const s = await session(app);
    if (s) await save(app, { ...s, stoppingAt: new Date().toISOString() });
  });
}

const crashSince = (app: App, since: string) => one<{ message: string; at: string }>(app.db,
  "select message, last_at at from incidents where area = 'host' and code in ('uncaught','unhandled-rejection') and last_at >= ? order by last_at desc limit 1", since);

/** What the previous service ended with; null when there was none on record. */
export async function endOfLastService(app: App, now: number, machineUpMs = uptime() * 1000): Promise<{ cause: RestartCause; at: string; reason: string } | null> {
  const last = await session(app);
  if (!last) return null;
  if (last.stoppingAt) return { cause: "planned", at: last.stoppingAt, reason: "" };
  const crash = await crashSince(app, last.startedAt);
  if (crash) return { cause: "crash", at: crash.at, reason: crash.message };
  return { cause: now - machineUpMs > Date.parse(last.aliveAt) ? "reboot" : "killed", at: last.aliveAt, reason: "" };
}

/** Runs the end of the last service cut off, which this one queued again (runs.ts markRestarted). */
const cutOff = async (app: App, since: string) => (await all<{ id: string; title: string; kind: string; input: string }>(app.db,
  "select id, title, kind, input from runs where status in ('queued','running') order by kind not in ('ask','front'), created_at"))
  .filter(r => (json<{ restarted?: { at?: string } }>(r.input, {}).restarted?.at ?? "") >= since);

const lasted = (ms: number) => ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : `${Math.round(ms / 60_000)} 分钟`;

/** Unplanned restarts since `days` ago, counted from the daily points. */
export async function unplannedRestarts(app: Pick<App, "config" | "db">, days: number, now = Date.now()): Promise<number> {
  return (await one<{ n: number }>(app.db, `select coalesce(sum(value), 0) n from metric_points where metric_id = 'omem.health.restarts' and length(at) = 10
    and at >= ? and dims <> ?`, new Date(now - (days - 1) * 86400_000).toLocaleDateString("en-CA", { timeZone: app.config.timezone || "Asia/Shanghai" }), dimsKey({ m: "planned" })))!.n;
}

/** Once the service is up: `bootAt` is when its process began, so what it queued again can be told from older runs. */
export async function noteServiceStarted(app: App, bootAt: number, machineUpMs?: number) {
  const now = Date.now();
  const end = await endOfLastService(app, bootAt, machineUpMs);
  await save(app, { startedAt: new Date(bootAt).toISOString(), aliveAt: new Date(now).toISOString() });
  if (!end) return null;
  await ensureHealthMetrics(app);
  await addPoints(app, now, [{ metric: "omem.health.restarts", dims: { m: end.cause }, value: 1 }]);
  if (end.cause === "planned") return end;
  const cause = CAUSE_TEXT[end.cause];
  if (end.cause !== "crash") await recordIncident(app, { area: "host", code: end.cause, severity: "fatal", message: cause, fingerprint: end.cause });
  const runs = await cutOff(app, new Date(bootAt).toISOString());
  const answers = runs.filter(r => r.kind === "ask" || r.kind === "front").length;
  const week = await unplannedRestarts(app, 7, now);
  // Counted whole; named only where the reader may see the run.
  const reader = (await hostAccount(app)).userId, named = await seqFilter(runs, r => canReadRun(app, reader, r.id));
  await notifyHostRecurring(app, "service-restart", {
    title: end.cause === "reboot" ? "机器重启过，omem 已恢复" : "omem 服务异常退出，已自动重启",
    body: [
      `${localStamp(end.at, app.config.timezone, { short: true })} 停下，${lasted(now - Date.parse(end.at))}后恢复。`,
      `原因：${cause}${end.reason ? `：${end.reason.slice(0, 200)}` : ""}`,
      runs.length ? `打断了 ${runs.length} 个运行${answers ? `（其中 ${answers} 个在答话）` : ""}，已重新排队${named.length ? `：${named.slice(0, 5).map(r => r.title.slice(0, 40)).join("、")}${runs.length > Math.min(5, named.length) ? " 等" : ""}` : ""}` : "当时没有运行被打断。",
      `最近 7 天共 ${week} 次。`,
    ].join("\n"),
    link: "#/insights?tab=omem&health=1", plain: true, tone: "warning",
  }, { hours: FOLD_HOURS });
  return end;
}

/** Keeps "still alive" on record, so an end that left no error can be dated. */
export function keepServiceAlive(app: App) {
  const timer = setInterval(() => inBackground("记录服务在运行", async () => {
    const s = await session(app);
    if (s && !s.stoppingAt) await save(app, { ...s, aliveAt: new Date().toISOString() });
  }), ALIVE_MS);
  timer.unref();
  app.events.once("close", () => clearInterval(timer));
}

/** For the health page and `omem service status`: how often in two weeks, and the last time. */
export async function restartSummary(app: Pick<App, "config" | "db">, now = Date.now()) {
  const last = await one<{ code: string; message: string; at: string }>(app.db,
    "select code, message, last_at at from incidents where area = 'host' and code in ('uncaught','unhandled-rejection','killed','reboot') and last_at >= ? order by last_at desc limit 1",
    new Date(now - 14 * 86400_000).toISOString());
  return { days14: await unplannedRestarts(app, 14, now), last: last ? { at: last.at, reason: last.message } : null };
}
