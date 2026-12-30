import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { all, dbRead, dbTurn, one, run } from "../../../../core/db.ts";
import { seqMap } from "../../../../core/seq.ts";
import { HttpError, newId, now, sameJson, sha256 } from "../../../../core/util.ts";
import { requirePerm } from "../../../../kernel/identity/permissions.ts";
import { readCohort, cohortId } from "./cohorts.ts";
import { Unavailable } from "./evidence.ts";
import { readLabel, rawLabel, stampOf, keyId, type Checked } from "./expectations.ts";
import { frozenScope, frozenProbe, snapshot } from "./experiment.ts";
import { arms, runProbes, type Arm, type Exercise, type Probe } from "./probe.ts";
import { compare, score, totals, type Outcome, type Reason } from "./score.ts";

export const reportId = z.string().regex(/^er[0-9a-z]{6,40}$/);
export const runRequest = z.strictObject({
  revision: keyId.optional(), cohort: cohortId.optional(), arm: z.enum(arms).default("index"),
  world: z.string().regex(/^w[0-9a-z]{1,80}$/).optional(), moment: z.enum(["current", "original"]).default("current"),
  baseline: reportId.optional(),
}).refine(r => !!r.revision !== !!r.cohort && (!r.baseline || !!r.cohort), "请选择一版待试跑的预期或一个固定题组");
export type RunRequest = z.input<typeof runRequest>;
type Settings = { arm: Arm; moment: "original" | "current"; world?: string; at?: string; changed?: number; fingerprint: string };
type Row = { id: string; cohort_id: string | null; settings: string; outcomes: string; created_at: string };
type Snapshot = Awaited<ReturnType<typeof snapshot>>;
const unavailable = (revision: string, reason: Reason): Outcome => ({ revision, reason, ms: 0, result: null });
const denied = (e: unknown): Reason => e instanceof HttpError && e.status === 409 ? "revision" :
  e instanceof HttpError && [403, 404].includes(e.status) ? "access" : "error";

async function prepare(app: App, user: string, revision: string, s: Settings, world?: Snapshot) {
  const label = await readLabel(app, user, revision);
  if (s.moment === "original" && (!world || Date.parse(world.manifest.at) > Date.parse(label.asOf)))
    return unavailable(revision, "history");
  if (!world && label.stale) return unavailable(revision, "revision");
  const expected = stampOf((await rawLabel(app, user, revision))!);
  const spaces = world ? frozenScope(world.manifest, label.spaces) : label.spaces;
  if (!spaces.length || expected.some(v => !spaces.includes(v.space))) return unavailable(revision, "scope");
  if (label.mode === "search" && expected.some(s => s.work && s.ignored)) return unavailable(revision, "process");
  const exercise: Exercise = {
    lookup: { user, query: label.query, spaces, mode: label.mode, arm: s.arm },
    verify: { criteria: label.key, expected },
  };
  return { revision, exercise, label };
}

function finish(revision: string, exercise: Exercise, found: Probe): Outcome {
  if (found.reason) return { ...unavailable(revision, found.reason), ms: found.ms, stages: found.stages };
  return { revision, ms: found.ms, result: score(exercise.verify.criteria, found.hits) };
}

/** Draft trials are deliberately separate from a sealed set and from the legacy citation scores. */
export async function runKnowledge(app: App, user: string, request: RunRequest) {
  const opts = runRequest.parse(request);
  await requirePerm(app, user, "improve.cases.edit");
  const cohort = opts.cohort && await readCohort(app, user, opts.cohort);
  const ids = cohort ? cohort.revisions : [opts.revision!];
  if (!cohort) await readLabel(app, user, ids[0]);
  const world = opts.world ? await snapshot(app, user, opts.world) : undefined;
  const { embeddings, rerank } = app.config;
  const settings: Settings = {
    arm: opts.arm, moment: opts.moment, world: opts.world, at: world?.manifest.at, changed: world?.changed,
    fingerprint: sha256(JSON.stringify(world?.manifest.settings ?? [embeddings.model, embeddings.provider, rerank.enabled, rerank.model, rerank.top])),
  };
  if (opts.baseline) await referenceReport(app, user, opts.baseline, opts.cohort!, settings);
  const rows = await seqMap(ids, async id => {
    try { return await prepare(app, user, id, settings, world); }
    catch (e) { return unavailable(id, denied(e)); }
  });
  const questions = rows.flatMap(r => "exercise" in r ? [r.exercise] : []);
  const found = world ? await frozenProbe(app, world.manifest, world.changed, questions) : await runProbes(app, questions);
  const outcomes: Outcome[] = [];
  let pos = 0;
  for (const row of rows) {
    if (!("exercise" in row)) { outcomes.push(row); continue; }
    const response = found[pos++];
    try {
      const current = await readLabel(app, user, row.revision);
      if (!sameJson(row.label.spaces, current.spaces) || !sameJson(row.label.evidence, current.evidence))
        outcomes.push(unavailable(row.revision, "changed"));
      else outcomes.push(finish(row.revision, row.exercise, response));
    } catch (e) { outcomes.push(unavailable(row.revision, denied(e))); }
  }
  const id = newId("er");
  await dbTurn(async () => {
    await requirePerm(app, user, "improve.cases.edit");
    await run(app.db, "insert into eval_retrieval_reports (id,user_id,cohort_id,settings,outcomes,created_at) values(?,?,?,?,?,?)",
      id, user, opts.cohort ?? null, JSON.stringify(settings), JSON.stringify(outcomes), now());
  });
  return readReport(app, user, id, opts.baseline);
}

const meta = (r: Row) => ({ id: r.id, at: r.created_at, cohort: r.cohort_id, settings: JSON.parse(r.settings) as Settings });
export async function reportHistory(app: App, user: string, cohort: string, offset = 0) {
  await readCohort(app, user, cohort);
  const rows = await all<Row>(app.db, "select * from eval_retrieval_reports where user_id=? and cohort_id=? order by created_at desc,id desc limit 51 offset ?",
    user, cohort, offset);
  return { items: rows.slice(0, 50).map(meta), more: rows.length > 50 };
}
async function loadReport(app: App, user: string, id: string) {
  await requirePerm(app, user, "improve.cases.edit");
  const r = await one<Row>(app.db, "select * from eval_retrieval_reports where id=? and user_id=?", id, user);
  if (!r) throw new Unavailable();
  const { settings } = meta(r);
  let invalid = false;
  if (settings.world) {
    try { invalid = (await snapshot(app, user, settings.world)).changed !== settings.changed; }
    catch { invalid = true; }
  }
  const rows = await seqMap(JSON.parse(r.outcomes) as Outcome[], async (outcome): Promise<Outcome & { label?: Checked }> => {
    const id = outcome.revision;
    if (invalid) return unavailable(id, "history");
    try {
      const label = await readLabel(app, user, id);
      if (!settings.world && label.stale) return { ...unavailable(id, "revision"), label };
      return { ...outcome, label };
    } catch (e) { return unavailable(id, denied(e)); }
  });
  return { ...meta(r), rows, totals: totals(rows) };
}
async function referenceReport(app: App, user: string, id: string, cohort: string, settings: Settings) {
  const base = await loadReport(app, user, id), s = base.settings;
  if (!cohort || base.cohort !== cohort || s.world !== settings.world || s.changed !== settings.changed ||
      s.moment !== settings.moment || s.fingerprint !== settings.fingerprint)
    throw new HttpError(409, "题组修订、时点、冻结库或检索环境不同，不能直接比较");
  return base;
}

export async function readReport(app: App, user: string, id: string, baseline?: string) {
  return dbRead(async () => {
    const report = await loadReport(app, user, id);
    const prior = baseline ? await referenceReport(app, user, baseline, report.cohort ?? "", report.settings) : undefined;
    const before = new Map(prior?.rows.map(r => [r.revision, r]));
    return { ...report, rows: report.rows.map(row => ({ ...row, previous: before.get(row.revision)?.result })),
      baseline: prior?.id, comparison: prior && compare(report.rows, prior.rows) };
  });
}
