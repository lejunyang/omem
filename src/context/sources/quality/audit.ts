import { seqEach, seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { findSpace, relatedIds } from "../../../core/spaces.ts";
import { accessibleSpaces } from "../../../core/users.ts";
import { hostAccount, requireHostAccount } from "../../../kernel/identity/space-jobs.ts";
import { runReadScope, runSpaceLimit, runUser } from "../../../kernel/identity/run-subjects.ts";
import { json, newId, now, truncate } from "../../../core/util.ts";
import { createRun, registerHandler, ResumeRunAt, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { stageResult } from "../../../loops/coding/tasks/stage-results.ts";
import { readPage } from "../../wiki/store.ts";
import { UNOPENED_PAGE_DAYS, unopenedWikiPages } from "../../search/search-log.ts";
import { allowsPageWriting, wikiWritesItself } from "../../wiki/auto-writing.ts";
import { checkPublished, FACT_KINDS, isWrong, pageChecks, type Finding } from "../../wiki/verify.ts";
import { auditLevel, levelCandidates, personalLevelCheck } from "./levels.ts";
import { aiText, aiTextLabel } from "../../../kernel/agent/ai/model-names.ts";
import { classify } from "../../../kernel/modules/context-classes.ts";
import { pageKind } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";

/**
 * The nightly audit: nobody reads everything the agents write on their own, so a sample of it is
 * checked every night and each kind of run gets a figure.
 *
 * - What: Wiki pages whose latest version an agent wrote outside a checked writing run — while taking
 *   material in, fixing pages after a source changed, distilling, answering (page_writes says who
 *   wrote what). From `wiki-write` take split pages and pages published with an unfinished or
 *   disabled check or with findings still open (wiki/verify.ts).
 * - Which: pages written by a run another of whose pages was found wrong, or was corrected by the
 *   owner, come first; then pages that runs which answer or act actually read (page_reads); the rest
 *   at random. At most `max` a night and `perPipeline` from one kind of run. These are picked because
 *   something looks off, so their share of wrong pages says nothing about the whole: `random` pages are
 *   drawn besides from everything agents wrote, and have a figure of their own.
 * - How: the `wiki-checker` role reads the published page with the lines it cites and the code, as
 *   it does for a draft (wiki/verify.ts checkPublished), on its own AI. Something said that is wrong
 *   (`impact: wrong`) makes the page `wrong`; a reference that points beside it, a missing condition
 *   or the writing only, `style`: small problems.
 * - Then: wrong pages go back to a writer with the findings (`fix`), who changes only those places
 *   (wiki/local-edit.ts); the check after it reads only what changed. A kind of run whose share of pages without factual findings over the last `days`
 *   falls below `threshold` (with at least `minSamples` judged) is flagged: every page it writes is
 *   audited (up to `strictMax` a night) until the share is back. The owner gets one message: the
 *   figures, the wrong pages, and any change of flags.
 *
 * docs/v2/context/quality.md.
 */

/** How far back a run's wrong page or the owner's correction sends its other pages to the front. */
const SIBLING_DAYS = 7;
const READ_DAYS = 14;
const FLAGGED = "quality_flagged";
/** 换了判法的时间：以前的结论不进比例。 */
const SINCE = "quality_since";
const RANDOM_WHY = "随机抽查";

export type Verdict = "ok" | "style" | "wrong" | "unchecked";

export function verdictOf(findings: Finding[] | null): { verdict: Verdict; wrong: number; style: number } {
  if (!findings) return { verdict: "unchecked", wrong: 0, style: 0 };
  const wrong = findings.filter(isWrong).length;
  const style = findings.length - wrong;
  return { verdict: wrong ? "wrong" : style ? "style" : "ok", wrong, style };
}

export type Candidate = {
  spaceId: string;
  slug: string;
  writtenAt: string;
  /** The kind of run that wrote it (`external` for a write outside any run). */
  pipeline: string;
  runId: string | null;
  ai: string;
  reads: number;
  /** 0 wrong sibling or unfinished check, 1 corrected sibling or split/off/open/unopened page, 2 read by answering runs, 3 the rest. */
  rank: number;
  unopened?: boolean;
  why: string;
};

const daysAgo = (at: number, days: number) => new Date(at - days * 86400_000).toISOString();

async function wikiWritePriority(app: App, spaceId: string, slug: string, kind: string, runId: string) {
  const check = (await pageChecks(app, spaceId, slug)).find(c => c.runId === runId);
  if (check?.status === "unchecked") return { rank: 0, why: "写作时没有核对完" };
  if (check?.status === "passed" || classify("pages", { slug, kind }).length || pageKind(spaceId, kind)) return null;
  if (check?.status === "off") return { rank: 1, why: "这个空间关了核对" };
  if (check?.status === "open") return { rank: 1, why: `核对后仍有 ${check.open.length} 条意见照发` };

  // Only the brief's page gets a check record. A split page was first written by this same run.
  const writer = await one<{ input: string }>(app.db,
    `select r.input from runs r join pages p on p.space_id = r.space_id
     where r.id = ? and p.id = ?
       and r.id = (select w.run_id from page_writes w where w.space_id = p.space_id and w.slug = p.slug
                   and w.at <= p.created_at order by w.id limit 1)`, runId, `${spaceId}/${slug}`);
  const from = json<{ brief?: { slug: string } }>(writer?.input, {}).brief?.slug;
  return from && from !== slug ? { rank: 1, why: `从 ${from} 页拆出来的新页` } : null;
}

/** Recent agent writes and frequently returned, unused pages. Check a version once (twice if unfinished). */
export async function auditCandidates(app: App, at = Date.now(), spaces: string[] | null = null, writerRuns?: string[]): Promise<Candidate[]> {
  // Pages are checked by the wiki module's checker: while it is off only levels are audited.
  if (!moduleEnabled("wiki")) return [];
  const cfg = app.config.quality.audit;
  if (writerRuns && !writerRuns.length) return [];
  const unopened = writerRuns ? new Map<string, number>() : await unopenedWikiPages(app, at);
  // An older page can first reach the threshold long after the usual write window.
  const sinceWrite = daysAgo(at, cfg.lookbackDays);
  const rows = await seqFlatMap(await all<{ space_id: string; slug: string; at: string; run_id: string | null; kind: string | null; ai: string | null; page_kind: string | null }>(
    app.db,
    `with requested as (select value from json_each(?))
     select w.space_id, w.slug, w.at, w.run_id, r.kind, r.ai, p.kind as page_kind
     from page_writes w join pages p on p.id = w.space_id || '/' || w.slug left join runs r on r.id = w.run_id
     where ((? = 1 and w.run_id in (select value from requested))
       or (? = 0 and (w.at > ? or w.id in (
         select (select max(x.id) from page_writes x where x.space_id = u.space_id and x.slug = u.slug)
         from pages u where u.id in (select value from requested))))) and w.actor = 'agent' and p.visibility <> 'private'
       and w.id = (select max(x.id) from page_writes x where x.space_id = w.space_id and x.slug = w.slug)
       and not exists (select 1 from quality_audits a where a.space_id = w.space_id and a.target = w.slug and a.written_at >= w.at and a.verdict != 'unchecked')
       and (? = 1 or (select count(*) from quality_audits a where a.space_id = w.space_id and a.target = w.slug and a.written_at >= w.at and a.verdict = 'unchecked') < 2)`,
    JSON.stringify(writerRuns ?? [...unopened.keys()]), Number(!!writerRuns), Number(!!writerRuns), sinceWrite, Number(!!writerRuns),
  ), async (r) => {
    if (r.kind === "quality-audit" || (spaces && !spaces.includes(r.space_id))) return [];
    const kind = r.page_kind ?? "page";
    if (!kind || kind === "index" || kind === "log" || r.slug === "index" || r.slug.endsWith("/index")) return [];
    // A manual catch-up follows the specified version even outside the sampling window.
    if (writerRuns) {
      if (r.kind !== "wiki-write" || !(await pageChecks(app, r.space_id, r.slug)).some(c => c.runId === r.run_id && c.status === "unchecked")) return [];
      return [{ ...r, priority: { rank: 0, why: "写作时没有核对完" }, onlyUnopened: false }];
    }
    const priority = r.at > sinceWrite && r.kind === "wiki-write" ? await wikiWritePriority(app, r.space_id, r.slug, kind, r.run_id!) : null;
    const onlyUnopened = r.at <= sinceWrite || (r.kind === "wiki-write" && !priority);
    if (onlyUnopened && !unopened.has(`${r.space_id}/${r.slug}`)) return [];
    return [{ ...r, priority, onlyUnopened }];
  });
  if (!rows.length) return [];
  const reads = new Map(
    (await all<{ space_id: string; slug: string; n: number }>(app.db, "select space_id, slug, sum(n) n from page_reads where day >= ? group by space_id, slug", daysAgo(at, READ_DAYS).slice(0, 10))).map((r) => [`${r.space_id}/${r.slug}`, r.n]),
  );
  const since = daysAgo(at, SIBLING_DAYS);
  const wrongRuns = new Set((await all<{ writer_run: string }>(app.db, "select distinct writer_run from quality_audits where category = 'page' and verdict = 'wrong' and writer_run is not null and at > ?", since)).map((r) => r.writer_run));
  const correctedRuns = new Set(
    (await all<{ run_id: string }>(
      app.db,
      `select distinct a.run_id from page_writes a join page_writes u on u.space_id = a.space_id and u.slug = a.slug and u.actor = 'user' and u.at > a.at
       where a.actor = 'agent' and a.run_id is not null and u.at > ?`,
      since,
    )).map((r) => r.run_id),
  );
  const out: Candidate[] = [];
  for (const r of rows) {
    const key = `${r.space_id}/${r.slug}`;
    if ((await findSpace(app, r.space_id))?.kind === "worktree") continue;
    const n = reads.get(key) ?? 0;
    const shows = unopened.get(key);
    const priority = r.onlyUnopened ? undefined : r.priority?.rank ?? (r.run_id && wrongRuns.has(r.run_id) ? 0 : r.run_id && correctedRuns.has(r.run_id) ? 1 : undefined);
    const unused = priority === undefined && shows !== undefined;
    const rank = priority ?? (unused ? 1 : n > 0 ? 2 : 3);
    out.push({
      spaceId: r.space_id,
      slug: r.slug,
      writtenAt: r.at,
      pipeline: r.kind ?? "external",
      runId: r.run_id,
      ai: aiName(r.ai),
      reads: n,
      rank,
      ...(unused ? { unopened: true } : {}),
      why: unused ? `近 ${UNOPENED_PAGE_DAYS} 天搜到 ${shows} 次，没人打开或引用` :
        r.priority?.why ?? ["同一次运行写的另一页抽检出写错了", "本人改过同一次运行写的另一页", `近 ${READ_DAYS} 天被读过 ${n} 次`, "随机抽到"][rank],
    });
  }
  return out;
}

/** Pages drawn from everything agents wrote, whoever wrote them and however they were checked; a version once. */
export async function randomPages(app: App, count: number, spaces: string[] | null = null, skip: Candidate[] = [], rand: () => number = Math.random): Promise<Candidate[]> {
  if (!count || !moduleEnabled("wiki")) return [];
  const taken = new Set(skip.map((c) => `${c.spaceId}/${c.slug}`));
  return (await all<{ space_id: string; slug: string; at: string; run_id: string | null; kind: string | null; ai: string | null }>(
    app.db,
    `select w.space_id, w.slug, w.at, w.run_id, r.kind, r.ai
     from pages p join spaces s on s.id = p.space_id and s.kind <> 'worktree' join page_writes w on w.id = (select max(x.id) from page_writes x where x.space_id = p.space_id and x.slug = p.slug) left join runs r on r.id = w.run_id
     where p.visibility <> 'private' and coalesce(p.kind, 'page') not in ('index', 'log') and w.actor = 'agent'
       and not exists (select 1 from quality_audits a where a.space_id = w.space_id and a.target = w.slug and a.written_at >= w.at)`,
  )).filter((r) => (!spaces || spaces.includes(r.space_id)) && !taken.has(`${r.space_id}/${r.slug}`) && r.slug !== "index" && !r.slug.endsWith("/index"))
    .map((r) => ({ r, at: rand() })).sort((a, b) => a.at - b.at).slice(0, count)
    .map(({ r }) => ({ spaceId: r.space_id, slug: r.slug, writtenAt: r.at, pipeline: r.kind ?? "external", runId: r.run_id, ai: aiName(r.ai), reads: 0, rank: 3, why: RANDOM_WHY }));
}

/** A run's `ai` as the audit keeps it: “<backend> · <model>”, IDs only; the page reads it by name (`shownAudit`). */
function aiName(ai: string | null) {
  return aiText(json<{ profile?: string; model?: string }>(ai ?? "", {}));
}

/**
 * Tonight's sample. Flagged kinds of run are audited in full (up to `strictMax` pages in all); the
 * others share `max`, at most `perPipeline` each — except pages that came to the front because a
 * sibling was wrong or corrected or a check did not finish, which are taken while `max` lasts.
 */
export function pickSamples(cands: Candidate[], opts: { max: number; perPipeline: number; strictMax: number; flagged: Set<string> }, rand: () => number = Math.random): Candidate[] {
  const order = cands.map((c) => ({ c, r: rand() })).sort((a, b) => a.c.rank - b.c.rank || b.c.reads - a.c.reads || a.r - b.r).map((x) => x.c);
  const per = new Map<string, number>();
  const taken: Candidate[] = [];
  let normal = 0;
  let strict = 0;
  for (const c of order) {
    const n = per.get(c.pipeline) ?? 0;
    if (opts.flagged.has(c.pipeline)) {
      if (strict >= opts.strictMax) continue;
      strict++;
      taken.push(c.rank < 2 ? c : { ...c, why: `这类运行写的页面在加严，每页都看；${c.why}` });
    } else {
      const exempt = c.rank === 0 || (c.rank === 1 && c.pipeline !== "wiki-write" && !c.unopened);
      if (normal >= opts.max || (!exempt && n >= opts.perPipeline)) continue;
      normal++;
      taken.push(c);
    }
    per.set(c.pipeline, n + 1);
  }
  return taken;
}

// ------------------------------------------------------------------ figures and flags

export type PipelineStats = {
  pipeline: string;
  audited: number;
  ok: number;
  style: number;
  wrong: number;
  unchecked: number;
  /** Pages without factual findings among those the checker finished; null when none was. */
  accuracy: number | null;
  flagged: boolean;
};

export const flaggedPipelines = async (app: App): Promise<string[]> => json<string[]>((await one<{ value: string }>(app.db, "select value from kv where key = ?", FLAGGED))?.value ?? "", []);

/** Figures cover the last `days`, and nothing from before the verdicts meant what they do now. */
async function statsSince(app: App, at: number) {
  const from = daysAgo(at, app.config.quality.audit.days), rule = (await one<{ value: string }>(app.db, "select value from kv where key = ?", SINCE))?.value ?? "";
  return from > rule ? from : rule;
}

/** What the pages drawn at random say about everything agents wrote. */
export async function randomStats(app: App, at = Date.now()) {
  const r = (await one<{ judged: number; wrong: number | null }>(app.db, "select count(*) judged, sum(verdict = 'wrong') wrong from quality_audits where category = 'page' and why = ? and verdict <> 'unchecked' and at > ?", RANDOM_WHY, await statsSince(app, at)))!;
  return { judged: r.judged, wrong: r.wrong ?? 0 };
}

export async function pipelineStats(app: App, at = Date.now()): Promise<PipelineStats[]> {
  const flagged = new Set(await flaggedPipelines(app));
  return (await all<{ pipeline: string; audited: number; ok: number; style: number; wrong: number; unchecked: number }>(
    app.db,
    `select case when category = 'level' then 'level' else pipeline end pipeline, count(*) audited, sum(verdict = 'ok') ok, sum(verdict = 'style') style, sum(verdict = 'wrong') wrong, sum(verdict = 'unchecked') unchecked
     from quality_audits where at > ? group by case when category = 'level' then 'level' else pipeline end order by audited desc`,
    await statsSince(app, at),
  )).map((r) => {
    const judged = r.ok + r.style + r.wrong;
    return { ...r, accuracy: judged ? (r.ok + r.style) / judged : null, flagged: r.pipeline !== "level" && flagged.has(r.pipeline) };
  });
}

/** Flags follow the figures: on below the threshold, off once back at it, both only with enough judged pages. */
export async function updateFlags(app: App, at = Date.now()): Promise<{ flagged: string[]; added: PipelineStats[]; cleared: PipelineStats[] }> {
  const cfg = app.config.quality.audit;
  const before = new Set(await flaggedPipelines(app));
  const after = new Set(before);
  const added: PipelineStats[] = [];
  const cleared: PipelineStats[] = [];
  for (const s of await pipelineStats(app, at)) {
    // The audit only sees selected exceptions from wiki-write, so it cannot flag the whole pipeline.
    if (s.pipeline === "level" || s.pipeline === "wiki-write") continue;
    if (s.accuracy === null || s.ok + s.style + s.wrong < cfg.minSamples) continue;
    if (s.accuracy < cfg.threshold && !before.has(s.pipeline)) after.add(s.pipeline), added.push(s);
    if (s.accuracy >= cfg.threshold && before.has(s.pipeline)) after.delete(s.pipeline), cleared.push(s);
  }
  const flagged = [...after].sort();
  await run(app.db, "insert into kv(key,value) values(?, ?) on conflict(key) do update set value = excluded.value", FLAGGED, JSON.stringify(flagged));
  return { flagged, added, cleared };
}

// ------------------------------------------------------------------ the run

export type AuditRow = {
  category?: "page" | "level";
  suggestedLevel?: string | null;
  reviewReason?: string | null;
  id: string;
  at: string;
  pipeline: string;
  spaceId: string;
  target: string;
  writtenAt: string;
  writerRun: string | null;
  writerAi: string;
  checkerAi: string;
  auditRun: string | null;
  verdict: Verdict;
  wrong: number;
  style: number;
  findings: Finding[];
  why: string;
  fixRun: string | null;
};

type Row = { id: string; at: string; pipeline: string; space_id: string; target: string; written_at: string; writer_run: string | null; writer_ai: string | null; checker_ai: string | null; audit_run: string | null; verdict: string; wrong: number; style: number; findings: string; why: string; fix_run: string | null; category: "page" | "level"; suggested_level: string | null; review_reason: string | null };
const toAudit = (r: Row): AuditRow => ({
  category: r.category, suggestedLevel: r.suggested_level, reviewReason: r.review_reason,
  id: r.id, at: r.at, pipeline: r.pipeline, spaceId: r.space_id, target: r.target, writtenAt: r.written_at, writerRun: r.writer_run, writerAi: r.writer_ai ?? "", checkerAi: r.checker_ai ?? "",
  auditRun: r.audit_run, verdict: r.verdict as Verdict, wrong: r.wrong, style: r.style, findings: json<Finding[]>(r.findings, []), why: r.why, fixRun: r.fix_run,
});

export async function recentAudits(app: App, limit = 60): Promise<AuditRow[]> {
  return (await all<Row>(app.db, "select * from quality_audits order by at desc limit ?", Math.max(1, Math.min(limit, 500)))).map(toAudit);
}

/** An audit as the page shows it: the writer's and the checker's AI by name beside the IDs it keeps. */
const shownAudit = async (a: AuditRow) => ({ ...a, writerAiLabel: await aiTextLabel(a.writerAi), checkerAiLabel: await aiTextLabel(a.checkerAi) });

/** What the quality page shows. */
export async function qualityOverview(app: App) {
  const spaces = await accessibleSpaces(app, (await hostAccount(app)).userId);
  return { settings: app.config.quality.audit, pipelines: await pipelineStats(app), random: await randomStats(app), flagged: await flaggedPipelines(app), recent: await seqMap(await recentAudits(app), shownAudit), waiting: (await auditCandidates(app, Date.now(), spaces)).length };
}

export async function auditUnderway(app: App) {
  const { userId } = await hostAccount(app);
  return !!await one(app.db, "select 1 from runs where kind='quality-audit' and status in ('queued','running') and coalesce(user_id,?)=? limit 1", userId, userId);
}

/** The installation authorizes the audit. A sampled writer is provenance, never the auditor. */
export async function scheduleAudit(app: App, caller?: string, writerRuns?: string[]) {
  if (!app.config.quality.audit.enabled) return null;
  const { userId, spaceId } = caller === undefined ? await hostAccount(app) : await requireHostAccount(app, caller);
  if (await auditUnderway(app)) return null;
  const spaces = await accessibleSpaces(app, userId);
  if (writerRuns) {
    const pending = await auditCandidates(app, Date.now(), spaces, writerRuns);
    if (!pending.length) return null;
    return createRun(app, { kind: "quality-audit", userId, spaceId, title: `补核 Wiki 页面（${pending.length} 页）`,
      input: { writerRuns: pending.map(c => c.runId) } });
  }
  if (!(await auditCandidates(app, Date.now(), spaces)).length && !(await randomPages(app, app.config.quality.audit.random, spaces)).length && !(await levelCandidates(app, Math.min(1, app.config.quality.audit.levels), spaces)).length) return null;
  return createRun(app, { kind: "quality-audit", userId, spaceId, title: "抽检页面与定级" });
}

// A queued or resumed check must not publish findings or queue a rewrite against a replacement page.
async function currentPage(app: App, spaceId: string, slug: string, at: string, writer: string | null) {
  const row = await one<{ at: string; actor: string; run_id: string | null }>(app.db,
    "select at, actor, run_id from page_writes where space_id=? and slug=? order by id desc limit 1", spaceId, slug);
  return row?.actor === "agent" && row.at === at && row.run_id === writer;
}

registerHandler("quality-audit", async (ctx: RunContext) => {
  if (ctx.run.input.personalTask) return personalLevelCheck(ctx);
  const app = ctx.app;
  const { userId } = await requireHostAccount(app, await runUser(app, ctx.run.id));
  const spaces = await runSpaceLimit(app, ctx.run.id);
  const cfg = app.config.quality.audit;
  const { writerRuns } = (ctx.run.input ?? {}) as { writerRuns?: string[] };
  const { picks, levels } = await stageResult(ctx, "audit/samples", "抽检样本", async () => writerRuns ? {
    picks: await auditCandidates(app, Date.now(), spaces, writerRuns), levels: [],
  } : await (async () => {
    // The first audit that tells a wrong statement from a reference beside it starts the figures over.
    await withinTx(app.db, async () => { if ((await run(app.db, "insert into kv(key,value) values(?, ?) on conflict(key) do nothing", SINCE, now())).changes) await run(app.db, "delete from kv where key = ?", FLAGGED); });
    const picks = pickSamples(await auditCandidates(app, Date.now(), spaces), { max: cfg.max, perPipeline: cfg.perPipeline, strictMax: cfg.strictMax, flagged: new Set(await flaggedPipelines(app)) });
    return { picks: [...picks, ...await randomPages(app, cfg.random, spaces, picks)], levels: await levelCandidates(app, cfg.levels, spaces) };
  })());
  if (!picks.length && !levels.length) return { quiet: true, summary: "没有要抽检的页面或定级" };
  const done: AuditRow[] = [];
  for (const c of picks) {
    ctx.signal.throwIfAborted();
    await requireHostAccount(app, await runUser(app, ctx.run.id));
    const scope = await runReadScope(app, ctx.run.id, [c.spaceId, ...await relatedIds(app, c.spaceId)]);
    if (!scope.includes(c.spaceId) || !await currentPage(app, c.spaceId, c.slug, c.writtenAt, c.runId)) continue;
    const row = await stageResult(ctx, `audit/page/${c.spaceId}/${c.slug}`, `《${c.slug}》抽检`, async () => {
      let page;
      try {
        page = await readPage(app, c.spaceId, c.slug);
      } catch {
        return null;
      }
      ctx.event("status", { text: `抽检 ${c.spaceId}/${c.slug}（${c.pipeline} 写的；${c.why}）` });
      let got: Awaited<ReturnType<typeof checkPublished>> = null;
      try {
        got = await checkPublished(ctx, c.spaceId, { slug: page.slug, title: page.meta.title, summary: page.meta.summary ?? "", kind: page.meta.kind ?? "page", body: page.body }, scope);
      } catch (e) {
        if (ctx.signal.aborted || e instanceof ResumeRunAt) throw e;
        ctx.event("status", { text: `这一页没核完：${truncate((e as Error).message, 160)}` });
      }
      ctx.signal.throwIfAborted();
      await requireHostAccount(app, await runUser(app, ctx.run.id));
      if (!(await runReadScope(app, ctx.run.id, [c.spaceId])).length || !await currentPage(app, c.spaceId, c.slug, c.writtenAt, c.runId)) return null;
      const v = verdictOf(got?.findings ?? null);
      const row: AuditRow = {
        id: newId("qa"), at: now(), pipeline: c.pipeline, spaceId: c.spaceId, target: page.slug, writtenAt: c.writtenAt, writerRun: c.runId, writerAi: c.ai, checkerAi: got?.ai ?? "",
        auditRun: ctx.run.id, verdict: v.verdict, wrong: v.wrong, style: v.style, findings: got?.findings ?? [], why: c.why, fixRun: null,
      };
      await run(
        app.db,
        "insert into quality_audits(id, at, pipeline, space_id, target, written_at, writer_run, writer_ai, checker_ai, audit_run, verdict, wrong, style, findings, why) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        row.id, row.at, row.pipeline, row.spaceId, row.target, row.writtenAt, row.writerRun, row.writerAi, row.checkerAi, row.auditRun, row.verdict, row.wrong, row.style, JSON.stringify(row.findings), row.why,
      );
      ctx.event("status", { text: v.verdict === "ok" ? "没有问题" : v.verdict === "unchecked" ? "没核完" : `${v.wrong} 处写错，${v.style} 处小问题` });
      return row;
    });
    if (row) done.push(row);
  }
  const levelDone = [];
  for (const c of levels) {
    ctx.signal.throwIfAborted();
    if (!(await runReadScope(app, ctx.run.id, [c.spaceId])).length) continue;
    ctx.event("status", { text: `抽检定级 ${c.spaceId}/${c.key}` });
    const checked = await stageResult(ctx, `audit/level/${c.spaceId}/${c.key}`, `《${c.key}》定级抽检`, () => auditLevel(ctx, c));
    if (checked) levelDone.push(checked);
  }
  const levelResult = { audited: levelDone.length, wrong: levelDone.filter((r) => r.verdict === "wrong").length, unchecked: levelDone.filter((r) => r.verdict === "unchecked").length };
  const fixing = cfg.fix === "off" || !wikiWritesItself(app) ? [] : await stageResult(ctx, "audit/fixes", "抽检修改批次", () => sendBack(ctx, done.filter((r) => r.verdict === "wrong" || (cfg.fix === "all" && r.verdict === "style"))));
  await requireHostAccount(app, await runUser(app, ctx.run.id));
  const flags = await updateFlags(app);
  const text = await reportText(app, done, fixing.length, flags, levelResult);
  const count = (v: Verdict) => done.filter((r) => r.verdict === v).length;
  try {
    await notify(app, {
      userId,
      title: levelResult.audited ? `抽检 ${done.length} 页、${levelResult.audited} 条定级，${count("wrong")} 页有写错的、${levelResult.wrong} 条定级不对` : count("wrong") ? `抽检 ${done.length} 页，${count("wrong")} 页有写错的` : `抽检 ${done.length} 页，没有写错的`,
      body: text,
      link: "#/quality",
      runId: ctx.run.id,
      // Nothing wrong and no flag changed: on the web only.
      urgency: count("wrong") || levelResult.wrong || flags.added.length || flags.cleared.length ? "normal" : "silent",
    });
  } catch (e) {
    console.warn(`[omem] 抽检报告发送失败：${(e as Error).message}`);
  }
  return { summary: text, audited: done.length, ok: count("ok"), style: count("style"), wrong: count("wrong"), unchecked: count("unchecked"), levels: levelResult, fixing: fixing.length, flagged: flags.flagged };
});

/** Wrong pages go back to a writer with what was found, a space at a time (one generation, one report). */
async function sendBack(ctx: RunContext, rows: AuditRow[]): Promise<AuditRow[]> {
  const app = ctx.app;
  const { sendPagesBack } = await import("../../wiki/generate.ts");
  const sent: AuditRow[] = [];
  for (const spaceId of new Set(rows.map((r) => r.spaceId))) {
    const space = await findSpace(app, spaceId);
    if (!space || !allowsPageWriting(space)) continue;
    const { userId } = await requireHostAccount(app, await runUser(app, ctx.run.id));
    const readable = await runReadScope(app, ctx.run.id, [spaceId, ...await relatedIds(app, spaceId)]);
    if (!readable.includes(spaceId)) continue;
    const focus = "夜间抽检在下面几页里发现了问题。你负责的是任务开头写的那一页，只处理它名下列出的这些；别的页不用管。";
    // 篇幅要拆页，改几处解决不了；写法问题只在设置要改时才交。
    const toFix = (f: Finding) => f.kind !== "length" && (app.config.quality.audit.fix === "all" || FACT_KINDS.has(f.kind));
    const here = await seqFilter(rows, async r => r.spaceId === spaceId && r.findings.some(toFix) && await currentPage(app, spaceId, r.target, r.writtenAt, r.writerRun));
    if (!here.length) continue;
    try {
      const g = await sendPagesBack(app, { spaceId, userId, readable, pages: here.map((r) => ({ slug: r.target, findings: r.findings.filter(toFix) })), focus, parentId: ctx.run.id });
      await seqEach(here, async (r, i) => {
        r.fixRun = g.writeRuns?.[i] ?? null;
        await run(app.db, "update quality_audits set fix_run = ? where id = ?", r.fixRun, r.id);
      });
      sent.push(...here);
    } catch (e) {
      ctx.event("status", { text: `空间 ${spaceId} 的页面没能交回修改：${truncate((e as Error).message, 160)}` });
    }
  }
  return sent;
}

const pct = (x: number | null) => (x === null ? "—" : `${Math.round(x * 100)}%`);

export async function reportText(app: App, done: AuditRow[], fixing: number, flags: { added: PipelineStats[]; cleared: PipelineStats[] }, levels = { audited: 0, wrong: 0 }) {
  const cfg = app.config.quality.audit;
  const n = (v: Verdict) => done.filter((r) => r.verdict === v).length;
  const lines = [
    `定级：抽了 ${levels.audited} 个，${levels.wrong} 个不对（见材料 → 待复核）`,
    `抽检了 ${done.length} 页：${n("wrong")} 页有写错的${fixing ? `（${fixing} 页已交回，只改指出的几处）` : ""}，${n("style")} 页只有小问题（引用没对准、少写条件、写法），${n("ok")} 页没有问题${n("unchecked") ? `，${n("unchecked")} 页没核完` : ""}。`,
    ...done.filter((r) => r.verdict === "wrong").map((r) => `- [[${r.spaceId}:${r.target}]]（${r.pipeline} 写的）：${truncate(r.findings.find(isWrong)?.problem ?? "", 120)}`),
  ];
  const stats = (await pipelineStats(app)).filter((s) => s.pipeline !== "level" && s.accuracy !== null);
  if (stats.length) lines.push(`近 ${cfg.days} 天没有写错的比例：${stats.map((s) => `${s.pipeline} ${pct(s.accuracy)}（${s.ok + s.style + s.wrong} 页）`).join("，")}。`);
  const drawn = await randomStats(app);
  if (drawn.judged) lines.push(`其中随机抽的 ${drawn.judged} 页里 ${drawn.wrong} 页有写错的；别的是先挑可疑的看，比例会偏低。`);
  for (const s of flags.added) lines.push(`${s.pipeline} 写的页面近 ${cfg.days} 天 ${s.ok + s.style + s.wrong} 页里 ${s.wrong} 页有写错的，低于 ${pct(cfg.threshold)}：从现在起它写的每一页都核（每晚最多 ${cfg.strictMax} 页），回到 ${pct(cfg.threshold)} 以上再恢复抽检。`);
  for (const s of flags.cleared) lines.push(`${s.pipeline} 写的页面回到 ${pct(s.accuracy)}，恢复抽检。`);
  return lines.join("\n");
}
