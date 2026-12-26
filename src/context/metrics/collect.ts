import { seqFilter } from "../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { one, run, dbTurn } from "../../core/db.ts";
import { now, sameJson, truncate } from "../../core/util.ts";
import type { Run } from "../../kernel/agent/run/runs.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { metricProviders } from "../../kernel/modules/plugins/hooks/process-hooks.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { wakeScripts } from "../../kernel/runs/script-watch.ts";
import { isWholeDay } from "./basis.ts";
import { metricAccount } from "./account.ts";
import { collectionScope, queueAgentMetrics, type MetricWork } from "./agent-collection.ts";
import { COLLECTED, getMetric, listMetrics, recordPoints, SCHEDULE_MS, tellOwner, type Metric, type MetricSchedule } from "./metrics.ts";
import { changeTake, scriptDue, scriptGone, scriptVersion, takeByScript, TRIES } from "./script-take.ts";

/**
 * Taking the numbers on time (the patrol calls collectDue every quarter of an hour): a plugin's data
 * source, a saved script (script-take.ts), or an agent following the query (agent-collection.ts). An
 * agent is also asked about a script that got into trouble and about a figure that jumped; whatever it
 * is asked for one account and space goes into one run.
 */

/** The periodic jobs (kernel/agent/jobs/periodic.ts) reach the module through this file only. */
export { sweepMetricProposals } from "./metrics.ts";

/** When the next point is due: null when it is not taken on a schedule (or not taken at all); now when never taken yet. */
export async function nextTake(app: App, m: Metric): Promise<string | null> {
  if (m.schedule === "none" || !COLLECTED.includes(m.status)) return null;
  if (await scriptVersion(app, m)) return new Date(await scriptDue(app, m) || Date.now()).toISOString();
  const last = latestAttempt(m);
  return last ? new Date(Date.parse(last) + SCHEDULE_MS[m.schedule]).toISOString() : now();
}

function latestAttempt(m: Metric) {
  return m.lastAttemptAt && (!m.lastAt || m.lastAttemptAt > m.lastAt) ? m.lastAttemptAt : m.lastAt;
}

const providerPoint = z.object({
  metricId: z.string(), at: z.union([z.iso.datetime({ offset: true }), z.iso.date()]),
  value: z.number().finite(), dims: z.record(z.string().min(1).max(120), z.string().max(500)).optional(),
  source: z.string().max(2000).optional(),
});

/** Keep a calendar day distinct from a timed observation that happens to be midnight in UTC. */
function providerTime(m: Metric, at: string) {
  if (at.length === 10 || isWholeDay(m, at)) return at;
  const utc = new Date(at).toISOString();
  return isWholeDay(m, utc) ? at : utc;
}

async function sameBinding(app: App, m: Metric) {
  const current = await getMetric(app, m.id);
  return current && current.schedule !== "none" && COLLECTED.includes(current.status) && current.spaceId === m.spaceId && current.providerId === m.providerId &&
    current.providerUserId === m.providerUserId && sameJson(current.providerQuery, m.providerQuery);
}

async function collectionResult(app: App, m: Metric, at: string, error?: string) {
  const patch = { lastAttemptAt: at, lastErrorAt: error ? at : null, lastError: error ?? null };
  await run(app.db, "update metrics set settings=json_patch(settings,?), updated_at=? where id=?", JSON.stringify(patch), at, m.id);
}

async function collectProvider(app: App, batch: Metric[], at: number) {
  const first = batch[0];
  const to = new Date(at).toISOString();
  const entry = metricProviders.get(first.providerId!);
  const userId = first.providerUserId!;
  try {
    if (!entry || (entry.spaces.length && !entry.spaces.includes(first.spaceId))) throw new Error(`指标数据源不可用：${first.providerId}`);
    if (!await can(app, userId, "metrics.edit", first.spaceId)) throw new Error("连接用户已失去指标空间的写权限");
    const signal = AbortSignal.timeout(15_000);
    const ctx = await entry.context(app, userId, first.spaceId, signal);
    const metrics = batch.map(m => ({ id: m.id, query: entry.def.querySchema.parse(m.providerQuery) }));
    const starts = batch.map(m => m.lastAt ? Date.parse(m.lastAt) : at - SCHEDULE_MS[m.schedule as Exclude<MetricSchedule, "none">]);
    const from = new Date(Math.min(...starts)).toISOString();
    const raw = await Promise.race([
      entry.def.collect(ctx, { metrics, from, to }),
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    ]);
    const grouped = new Map(batch.map(m => [m.id, [] as z.infer<typeof providerPoint>[]]));
    for (const p of z.array(providerPoint).max(10000).parse(raw)) {
      const rows = grouped.get(p.metricId);
      if (!rows) throw new Error("数据源返回了本批之外的指标");
      rows.push(p);
    }
    for (const m of batch) {
      if (!await sameBinding(app, m) || entry !== metricProviders.get(m.providerId!) || !await can(app, userId, "metrics.edit", m.spaceId)) continue;
      const rows = grouped.get(m.id)!;
      if (rows.length) await recordPoints(app, m.id, rows.map(p => ({
        at: providerTime(m, p.at), value: p.value, dims: p.dims, note: p.source,
      })), null, { fromProvider: true });
      if (await sameBinding(app, m)) await collectionResult(app, m, to);
    }
  } catch (e) {
    const error = truncate(e instanceof Error ? e.message : String(e), 500) || "指标采集失败";
    const failed = await seqFilter(batch, m => sameBinding(app, m));
    for (const m of failed) await collectionResult(app, m, to, error);
    const newlyFailed = failed.filter(m => !m.lastError && m.status === "active");
    if (newlyFailed.length && await can(app, userId, "metrics.edit", first.spaceId)) {
      const { notify } = await import("../../kernel/asks/notify.ts");
      await notify(app, { userId, title: `指标采集失败：${entry?.def.label ?? first.providerId}`,
        body: `${newlyFailed.map(m => m.name).join("、")}：${error}`, urgency: "later", plain: true });
    }
  }
}

const collecting = new WeakMap<App, Promise<string[]>>();
export function collectDue(app: App, at = Date.now()): Promise<string[]> {
  if (!moduleEnabled("metrics")) return Promise.resolve([]);
  const pending = collecting.get(app);
  if (pending) return pending;
  const work = dbTurn(() => collectScheduled(app, at)).finally(() => collecting.delete(app));
  collecting.set(app, work);
  return work;
}

async function collectScheduled(app: App, at: number) {
  const agentMetrics: Metric[] = [], scripts: Metric[] = [];
  const batches = new Map<string, Metric[]>();
  for (const m of await listMetrics(app, { collected: true })) {
    if (m.schedule === "none") continue;
    const ready = await scriptVersion(app, m);
    if (ready) { if (at >= await scriptDue(app, m)) scripts.push(m); continue; }
    // Its script is not in the library (not saved yet, or deleted): by the query meanwhile, when there is one.
    if (m.script && !m.query.trim()) {
      if (m.take?.trouble?.kind !== "gone" && !await wakeScripts()?.proposed(app, m.script.name)) await scriptGone(app, m, at);
      continue;
    }
    const last = latestAttempt(m);
    if (last && at - Date.parse(last) < SCHEDULE_MS[m.schedule] - 5 * 60_000) continue;
    if (m.providerId) {
      const key = JSON.stringify([m.providerId, m.providerUserId, m.spaceId]);
      const batch = batches.get(key);
      if (batch) batch.push(m);
      else batches.set(key, [m]);
    } else agentMetrics.push(m);
  }
  const created = await queueAgentMetrics(app, [...agentMetrics.map((m): MetricWork => ({ m, why: "take" })), ...await followUp(app, at)], at, getMetric);
  for (const batch of batches.values()) {
    const current = await seqFilter(batch, m => sameBinding(app, m));
    if (current.length) await collectProvider(app, current, at);
  }
  startScripts(app, scripts, at);
  return created;
}

// ------------------------------------------------------------------ scripts

const SIDE_BY_SIDE = 3;
const taking = new WeakMap<App, Promise<void>>();
/** The script takes going on now, over when this settles. The patrol does not wait for them. */
export const scriptTakes = (app: App) => taking.get(app) ?? Promise.resolve();

function startScripts(app: App, due: Metric[], at: number) {
  if (!due.length || taking.has(app)) return;
  const work = dbTurn(async () => {
    const queue = [...due];
    await Promise.all(Array.from({ length: SIDE_BY_SIDE }, async () => dbTurn(async () => {
      for (let m = queue.shift(); m; m = queue.shift()) {
        try { await takeByScript(app, m.id, at); } catch (e) { console.warn(`[omem] 指标「${m.name}」的脚本取数：${(e as Error).message}`); }
      }
    })));
    // What they ran into goes to an agent now, not at the next patrol.
    if (moduleEnabled("metrics")) await queueAgentMetrics(app, await followUp(app, at), at, getMetric);
  }).catch((e: Error) => console.warn(`[omem] 指标的脚本取数：${e.message}`)).finally(() => taking.delete(app));
  taking.set(app, work);
}

/** A look nobody could be asked for (no backend, the day's cap) is told plainly after this long. */
const LOOK_WAIT = 6 * 3600_000;
/** A trouble that stands this long though an agent was asked is the owner's to know. */
const STUCK = 86400_000;
/** The same trouble is asked about once a week, another of its kind (an error text that keeps changing) once a day. */
const ASK_AGAIN = 7 * 86400_000, ASK_KIND = 86400_000;

/** What the scripts left to see to: troubles nobody was asked about yet and jumps to look at; what stayed unanswered goes to the owner. */
async function followUp(app: App, at: number): Promise<MetricWork[]> {
  const out: MetricWork[] = [], stuck = new Map<string, Metric[]>();
  for (const m of await listMetrics(app, { collected: true })) {
    const s = m.take;
    if (!s || !m.script || m.schedule === "none") continue;
    if (s.jump) {
      // A run that is no longer there (cleaned up) counts as over.
      const done = s.jump.runId ? (await one<{ status: string }>(app.db, "select status from runs where id = ?", s.jump.runId))?.status ?? "done" : null;
      const over = () => changeTake(app, m.id, (x) => ({ ...x, jump: undefined }));
      if (done === "done") await over();
      else if (done === "failed" || done === "cancelled" || (!done && at - Date.parse(s.jump.at) > LOOK_WAIT)) {
        await over();
        if (m.status === "active") await tellOwner(app, m, s.jump.lines);
      } else if (!done) out.push({ m, why: "look" });
    }
    const t = s.trouble;
    // Its script is gone and an agent takes it by the query again: nothing of the script's is left to mend.
    if (m.query.trim() && !await scriptVersion(app, m)) continue;
    if (!t || (t.kind === "run" && s.fails < TRIES)) continue;
    const asked = s.asked?.kind === t.kind ? s.asked : undefined;
    if (!asked || at - Date.parse(asked.at) > (asked.sig === t.sig ? ASK_AGAIN : ASK_KIND)) out.push({ m, why: "fix" });
    if (asked && !asked.told && m.status === "active" && at - Date.parse(t.at) > STUCK) {
      const key = JSON.stringify([await metricAccount(app, m), m.script.name, t.sig]);
      stuck.set(key, [...(stuck.get(key) ?? []), m]);
    }
  }
  // One notification per script and reason, however many metrics it takes.
  for (const ms of stuck.values()) {
    const [m] = ms, userId = await metricAccount(app, m);
    for (const x of ms) await changeTake(app, x.id, (s) => ({ ...s, asked: s.asked && { ...s.asked, told: true } }));
    if (!userId || !await can(app, userId, "metrics.edit", m.spaceId)) continue;
    const { notify } = await import("../../kernel/asks/notify.ts");
    await notify(app, { userId, title: `指标一直没取到数：脚本「${m.script!.name}」`, urgency: "later", plain: true, link: `#/insights?tab=work&metric=${m.id}`,
      body: `${ms.map(x => x.name).join("、")}：${m.take!.trouble!.text}\n\n叫 AI 看过一次，还没好。漏掉的日子修好以后会自己补上。` });
  }
  return out;
}

export async function metricRunScope(app: App, job: Run) {
  return collectionScope(app, job, getMetric);
}
