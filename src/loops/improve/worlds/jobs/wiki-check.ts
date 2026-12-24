import { all, one, run } from "../../../../core/db.ts";
import { json, now } from "../../../../core/util.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { createRun, getRun, type RunContext } from "../../../../kernel/agent/run/runs.ts";
import { scheduleAudit, type Verdict } from "../../../../context/sources/quality/audit.ts";
import { firstExam } from "../../../../context/wiki/outline/exam.ts";
import { readPage, writePage, type Page } from "../../../../context/wiki/store.ts";
import { recordCheck, type Draft, type Finding, type PageBrief } from "../../../../context/wiki/verify.ts";
import type { World } from "../inside.ts";

/** A page to check: with `body` in place of its text, or as it is. The same page may come several times. */
export type CheckPage = { spaceId: string; slug: string; body?: string };
export type CheckParams = { pages: CheckPage[] };
export type CheckedPage = { spaceId: string; slug: string; /** null: the audit did not take the page (仅私下, a list page). */ verdict: Verdict | null; findings: Finding[]; exam: Exam };
type Exam = Awaited<ReturnType<typeof firstExam>>;

/** The brief a page was last written from; a page nobody planned is asked what its summary says it answers. */
function briefOf({ app }: World, { spaceId, slug, meta }: Page): PageBrief {
  const last = one<{ input: string }>(app.db, `select r.input from page_writes w join runs r on r.id = w.run_id
    where w.space_id = ? and w.slug = ? and r.kind = 'wiki-write' order by w.id desc limit 1`, spaceId, slug);
  return json<{ brief?: PageBrief }>(last?.input, {}).brief ?? { slug, title: meta.title, kind: meta.kind ?? "page", question: meta.summary || meta.title, outline: "", entry_points: [] };
}

/** Published as a writing run whose check did not finish would have left it: that is what the nightly audit takes up. */
function publish({ app }: World, page: Page, body: string, brief: PageBrief) {
  const { spaceId, slug, meta } = page, { userId } = hostAccount(app);
  const writer = createRun(app, { kind: "wiki-write", spaceId, userId, title: `待核对：${meta.title}`, input: { brief } });
  const draft: Draft = { slug, title: meta.title, summary: meta.summary ?? "", kind: meta.kind ?? "page", section: meta.section, body };
  // Ended before the queue sees it: this run writes nothing.
  run(app.db, "update runs set status = 'done', finished_at = ?, output = ? where id = ?", now(), JSON.stringify({ draft }), writer.id);
  writePage(app, spaceId, slug, { meta, body }, { actor: "agent", runId: writer.id });
  recordCheck(app, spaceId, slug, { runId: writer.id, at: now(), status: "unchecked", rounds: 0, fixed: 0, rejected: 0, restored: 0, open: [], notes: [], history: [] });
  return writer.id;
}

/** Only the checking: each page is examined with its questions (when there is a decision model) and read by the checker, nothing is rewritten. */
export async function wikiCheck(world: World, { pages }: CheckParams) {
  const { app, signal } = world, left = pages.map((p, at) => ({ ...p, at })), checked: CheckedPage[] = [];
  // Wrong pages would go back to a writer.
  app.config.quality.audit = { ...app.config.quality.audit, enabled: true, fix: "off" };
  while (left.length) {
    // A page has one text at a time: its next variant waits for the next round.
    const round = left.filter((p, i) => left.findIndex(q => q.spaceId === p.spaceId && q.slug === p.slug) === i);
    const originals = round.map(p => readPage(app, p.spaceId, p.slug)), briefs = originals.map(p => briefOf(world, p));
    const writers = round.map((p, i) => publish(world, originals[i], p.body ?? originals[i].body, briefs[i]));
    const audit = scheduleAudit(app, hostAccount(app).userId, writers);
    if (audit) await world.done(audit);
    const rows = audit ? all<{ writer_run: string; verdict: Verdict; findings: string }>(app.db, "select writer_run, verdict, findings from quality_audits where audit_run = ?", audit.id) : [];
    for (const [i, { at, spaceId, slug }] of round.entries()) {
      const row = rows.find(r => r.writer_run === writers[i]);
      const ctx: RunContext = { app, signal, run: getRun(app, writers[i]), event: (_type, data) => console.log("[omem] 考页面：", data), output: () => {} };
      checked[at] = { spaceId, slug, verdict: row?.verdict ?? null, findings: json<Finding[]>(row?.findings, []), exam: await firstExam(ctx, briefs[i]) };
      writePage(app, spaceId, slug, { meta: originals[i].meta, body: originals[i].body }, { actor: "user" });
      left.splice(left.findIndex(p => p.at === at), 1);
    }
  }
  return { pages: checked };
}
