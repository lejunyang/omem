import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { App } from "../../../core/app.ts";
import { all, one, run, dbTurn } from "../../../core/db.ts";
import { now } from "../../../core/util.ts";
import { cancelRun, getRun, stopWorker, waitForRun, type Run, type RunKind } from "../../../kernel/agent/run/runs.ts";
import { releaseBackgroundSessions } from "../../../kernel/agent/session/background-sessions.ts";
import { TAPED_KINDS } from "../evals/tape.ts";
import type { ChildJob, JobResult } from "./host.ts";
import { knowledge } from "./jobs/knowledge.ts";
import { ingest } from "./jobs/ingest.ts";
import { memoryAnswer } from "./jobs/memory-answer.ts";
import { memoryRecall } from "./jobs/memory-recall.ts";
import { memoryReview } from "./jobs/memory-review.ts";
import { memoryWrite } from "./jobs/memory-write.ts";
import { taskText } from "./jobs/task-text.ts";
import { wikiChanges } from "./jobs/wiki-changes.ts";
import { wikiCheck } from "./jobs/wiki-check.ts";
import { wikiDraft } from "./jobs/wiki-draft.ts";
import { wikiExam } from "./jobs/wiki-exam.ts";
import { wikiPlan } from "./jobs/wiki-plan.ts";
import { wikiPoints } from "./jobs/wiki-points.ts";
import { wikiUpdate } from "./jobs/wiki-update.ts";
import { wikiWrite } from "./jobs/wiki-write.ts";
import { wikiZero } from "./jobs/wiki-zero.ts";
import { collectProducts } from "./products.ts";

/** What a job works with. */
export type World = {
  app: App;
  /** When the job began, on the world's clock: what has a later time came out of it. */
  since: string;
  signal: AbortSignal;
  /** Aborted a little before `signal`: a long job goes by this one, and still hands in what it has and where it stopped. */
  soon: AbortSignal;
  /** Waits for a run to end; one that did not go through is an error. */
  done(run: Pick<Run, "id">): Promise<Run>;
};

/** main.ts `boot`, handed in: child.ts alone reaches up to the assembled service. */
type Boot = (home: string, opts: { port: number; host: string; quiet: boolean; background: boolean }) => Promise<{ app: App }>;

const jobs = {
  knowledge,
  "wiki-plan": wikiPlan, "wiki-write": wikiWrite, "wiki-check": wikiCheck, ingest, "task-text": taskText,
  "wiki-zero": wikiZero, "wiki-draft": wikiDraft, "wiki-exam": wikiExam, "wiki-update": wikiUpdate, "wiki-points": wikiPoints, "wiki-changes": wikiChanges,
  "memory-recall": memoryRecall, "memory-write": memoryWrite, "memory-review": memoryReview, "memory-answer": memoryAnswer,
};
export type JobName = keyof typeof jobs;
export type JobParams<N extends JobName> = Parameters<(typeof jobs)[N]>[1];
export type JobOutput<N extends JobName> = Awaited<ReturnType<(typeof jobs)[N]>>;

/** How long runs that were stopped get to put down how they ended, and sessions kept for reuse to be deleted. */
const SETTLE_MS = 15_000;
/** How long before the limit a job that can stop half way is told to. */
const HAND_IN_MS = 20_000;
/** The kinds of run a job starts: their tool calls are recorded in full (evals/tape.ts), for the products. */
const KINDS: RunKind[] = ["wiki-plan", "wiki-write", "quality-audit", "ingest", "archive", "wiki-resolve", "wiki-organize", "wiki-lint", "distill", "memory-review", "eval-arm"];

/**
 * The copy, before it is started: what the library was in the middle of when it was frozen is not this job's work.
 * Its queued and running runs would be taken up again, sessions it kept for deletion are somebody's real ones, its
 * rules would answer to what the job does. Changed in the copy, so that starting it needs no case of its own.
 */
async function settle(home: string) {
  const app = await App.open(home);
  await run(app.db, "update runs set status = 'cancelled', finished_at = ? where status in ('queued','running')", now());
  await run(app.db, "delete from session_cleanup");
  await run(app.db, "update rules set enabled = 0");
  // Starting hands everything still waiting to be filed to a run of its own: put back once it is up.
  const waiting = (await all<{ source_id: string }>(app.db, "select source_id from source_routes where pending = 1")).map(r => r.source_id);
  await run(app.db, "update source_routes set pending = 0 where pending = 1");
  app.db.close();
  return (up: App) => run(up.db, "update source_routes set pending = 1 where source_id in (select value from json_each(?))", JSON.stringify(waiting));
}

const open = (app: App, since: string) => all<{ id: string; kind: string }>(app.db, "select id, kind from runs where created_at >= ? and status in ('queued','running')", since);

const within = <T>(ms: number, work: Promise<T>) => Promise.race([work, new Promise<void>(ok => setTimeout(ok, ms).unref())]);

async function stopRuns(app: App, since: string) {
  const left = await open(app, since);
  for (const r of left) await cancelRun(app, r.id);
  await within(SETTLE_MS, Promise.all(left.map(r => waitForRun(app, r.id))));
}

export async function runJob(job: ChildJob, start: Boot) {
  const began = performance.now(), restore = await settle(job.home);
  const { app } = await start(job.home, { port: 0, host: "127.0.0.1", quiet: true, background: false });
  await restore(app);
  // 留出题用 evalTools.result 核对实际返回的全文。开录像会绕过这个回调，而且只保留开头。
  const holdout = job.name === "wiki-exam" && "holdout" in job.params && job.params.holdout;
  for (const kind of KINDS) if (!holdout || kind !== "eval-arm") TAPED_KINDS.add(kind);
  // Nothing is meant to be going yet; what starting set off all the same is named in the log and stopped.
  const own = await open(app, job.at);
  if (own.length) console.log(`[omem] 启动时自己排了 ${own.length} 个运行，停掉：${own.map(r => r.kind).join("、")}`);
  await stopRuns(app, job.at);

  const left = Math.max(1, Math.round(job.timeoutMs - (performance.now() - began))), limit = AbortSignal.timeout(left);
  const over = new Promise<never>((_, fail) => limit.addEventListener("abort", () => fail(new Error(`超过 ${Math.round(job.timeoutMs / 1000)} 秒没有跑完`)), { once: true }));
  over.catch(() => {});
  const since = now(), had = (await one<{ n: number }>(app.db, "select coalesce(max(rowid), 0) n from runs"))!.n;
  const world: World = { app, since, signal: limit, soon: AbortSignal.timeout(Math.round(Math.max(left / 2, left - HAND_IN_MS))), async done({ id }) {
    await waitForRun(app, id);
    const r = await getRun(app, id);
    if (r.status !== "done") throw new Error(`「${r.title}」没有跑完：${r.error ?? r.status}`);
    return r;
  } };
  const result: JobResult = { status: "done", ms: 0 };
  try {
    const work = jobs[job.name] as (w: World, params: unknown) => Promise<unknown>;
    result.output = await Promise.race([dbTurn(() => work(world, job.params)), over]);
  } catch (e) {
    result.status = limit.aborted ? "timeout" : "failed";
    result.error = (e as Error).message;
    console.error(e);
  }
  // Nothing new starts (a page that was not written would be tried again), what goes on is stopped and put down.
  stopWorker();
  await stopRuns(app, since);
  await collectProducts(app, { since, after: had }, join(job.out, "products"));
  // Sessions kept open for the next run of a role are in this machine's own login: deleted there, not left behind.
  await within(SETTLE_MS, dbTurn(() => releaseBackgroundSessions(app)));
  result.ms = Math.round(performance.now() - began);
  writeFileSync(join(job.out, "result.json"), JSON.stringify(result, null, 2));
}
