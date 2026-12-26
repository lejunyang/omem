/**
 * Numbers of the interface-design work for the data page (docs/v2/loops/ui-design.md §15): how the briefs
 * were judged and how long they took, how prototypes went (by carrier, versions to confirmation, time
 * to confirmation, how far they got after), and what the checks caught (source checks that held up a
 * delivery or let it through after three tries, findings of page and comparison checks, ignored ones
 * and the exceptions proposed for them).
 *
 * Read only, per space by the tables' space indexes, each read capped. A business space counts with its
 * repositories (as the design pages list them); without a space, every space the person may read.
 * Days are UTC days of the rows' ISO times.
 */
import { seqReduce } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { childSpaces, findSpace, listSpaces } from "../../core/spaces.ts";
import { accessibleSpaces } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";

/** At most this many rows of each kind are read per space; past it the numbers say they were cut. */
export const STATS_CAP = 2000;

export type UiDesignStats = {
  from: string;
  to: string;
  spaces: string[];
  /** Some space had more rows than were read: the numbers are of the newest ones. */
  capped: boolean;
  briefs: {
    total: number;
    covered: { yes: number; choice: number; no: number };
    /** From the question to the brief, the middle one (ms); null with none timed. */
    leadMedianMs: number | null;
    timed: number;
    /** Covered by the spec, and of those the designer said “不对，我来看”. */
    overturned: number;
    overturnRate: number | null;
  };
  protos: {
    total: number;
    carriers: { repo: number; page: number; figma: number };
    dropped: number;
    confirmed: number;
    /** The version that was confirmed first, averaged over the confirmed ones. */
    versionsToConfirm: number | null;
    /** From starting it to the first confirmation, the middle one (ms). */
    confirmMedianMs: number | null;
    /** How many reached each completion stage (a later stage counts for the earlier ones). */
    stages: { confirmed: number; migrated: number; integrated: number; gated: number };
  };
  checks: {
    source: { total: number; blocked: number; released: number };
    page: { total: number; findings: number };
    compare: { total: number; findings: number };
    /** Findings set to ignored in the period, and the exceptions proposed from checks. */
    ignored: number;
    exceptions: { total: number; accepted: number; pending: number; rejected: number };
  };
};

const STAGE_ORDER = ["confirmed", "migrated", "integrated", "gated"] as const;

/** The middle value (the mean of the two middle ones for an even count); null for none. */
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const DAY = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The period: `from` / `to` (YYYY-MM-DD, both kept) or the last `days` days up to today. */
export function statsPeriod(q: { days?: number; from?: string; to?: string }, nowMs = Date.now()): { from: string; to: string } {
  const to = q.to ?? isoDay(nowMs);
  const from = q.from ?? isoDay(Date.parse(`${to}T00:00:00Z`) - ((q.days ?? 30) - 1) * DAY);
  if (from > to) throw new HttpError(400, "from 要早于 to");
  return { from, to };
}

/** The spaces counted: a business space with its repositories, a repository alone; none given: all the person reads. */
async function statsSpaces(app: App, userId: string, space?: string): Promise<string[]> {
  const readable = await accessibleSpaces(app, userId);
  if (space) {
    const s = await findSpace(app, space);
    if (!s || (readable && !readable.includes(s.id))) throw new HttpError(403, "不能看这个空间");
    const family = [s.id, ...(s.kind === "repo" ? [] : (await childSpaces(app, s.id)).filter((c) => c.kind === "repo").map((c) => c.id))];
    return family.filter((id) => !readable || readable.includes(id));
  }
  return readable ?? (await listSpaces(app)).map((s) => s.id);
}

type BriefRow = { covered: string; overturned: number; lead_ms: number | null };
type ProtoRow = { carrier: string; status: string; confirmed_version: number | null; stage: string | null; stages: string | null; created_at: string };
type CheckRow = { id: string; kind: string; outcome: string };

export async function uidesignStats(app: App, userId: string, q: { space?: string; days?: number; from?: string; to?: string }): Promise<UiDesignStats> {
  const { from, to } = statsPeriod(q);
  const since = from, until = `${to}￿`;
  const spaces = await statsSpaces(app, userId, q.space);
  let capped = false;
  // One more than the cap is read, so a space with more says so.
  const n = STATS_CAP + 1;
  const cap = <T>(rows: T[]): T[] => {
    if (rows.length > STATS_CAP) capped = true;
    return rows.slice(0, STATS_CAP);
  };

  const briefs: BriefRow[] = [], protos: ProtoRow[] = [], checks: CheckRow[] = [];
  let ignored = 0;
  const exceptions = { total: 0, accepted: 0, pending: 0, rejected: 0 };
  for (const s of spaces) {
    briefs.push(...cap(await all<BriefRow>(app.db, "select covered, overturned, lead_ms from uidesign_briefs where space_id = ? and created_at >= ? and created_at <= ? order by created_at desc limit ?", s, since, until, n)));
    protos.push(...cap(await all<ProtoRow>(app.db, "select carrier, status, confirmed_version, stage, stages, created_at from uidesign_protos where space_id = ? and created_at >= ? and created_at <= ? order by created_at desc limit ?", s, since, until, n)));
    checks.push(...cap(await all<CheckRow>(app.db, "select id, kind, outcome from uidesign_checks where space_id = ? and created_at >= ? and created_at <= ? order by created_at desc limit ?", s, since, until, n)));
    ignored += (await one<{ n: number }>(app.db, "select count(*) as n from uidesign_findings where space_id = ? and status = 'ignored' and updated_at >= ? and updated_at <= ?", s, since, until))?.n ?? 0;
    for (const p of cap(await all<{ status: string }>(app.db, "select status from uidesign_spec_proposals where space_id = ? and kind = 'exception' and created_at >= ? and created_at <= ? and evidence like '%uidesign-check:%' order by created_at desc limit ?", s, since, until, n))) {
      exceptions.total++;
      if (p.status === "accepted" || p.status === "pending" || p.status === "rejected") exceptions[p.status]++;
    }
  }

  const covered = { yes: 0, choice: 0, no: 0 };
  for (const b of briefs) if (b.covered === "yes" || b.covered === "choice" || b.covered === "no") covered[b.covered]++;
  const leads = briefs.map((b) => b.lead_ms).filter((x): x is number => typeof x === "number" && x >= 0);
  const overturned = briefs.filter((b) => b.covered === "yes" && b.overturned).length;

  const carriers = { repo: 0, page: 0, figma: 0 };
  const stages = { confirmed: 0, migrated: 0, integrated: 0, gated: 0 };
  const versions: number[] = [], waits: number[] = [];
  for (const p of protos) {
    if (p.carrier === "repo" || p.carrier === "page" || p.carrier === "figma") carriers[p.carrier]++;
    const reached = p.stage ? STAGE_ORDER.indexOf(p.stage as (typeof STAGE_ORDER)[number]) : -1;
    for (let i = 0; i <= reached; i++) stages[STAGE_ORDER[i]]++;
    let records: { stage?: string; at?: string; version?: number }[] = [];
    try { records = p.stages ? JSON.parse(p.stages) : []; } catch { /* an unreadable record: counted by its columns only */ }
    const first = records.find((r) => r.stage === "confirmed");
    const version = first?.version ?? p.confirmed_version;
    if (typeof version === "number" && version > 0) versions.push(version);
    if (first?.at) {
      const ms = Date.parse(first.at) - Date.parse(p.created_at);
      if (Number.isFinite(ms) && ms >= 0) waits.push(ms);
    }
  }

  const count = (kind: string) => checks.filter((c) => c.kind === kind);
  const findingsOf = (list: CheckRow[]) => seqReduce(list, async (n, c) => n + ((await one<{ n: number }>(app.db, "select count(*) as n from uidesign_findings where check_id = ?", c.id))?.n ?? 0), 0);
  const source = count("source"), page = count("page"), compare = count("compare");

  return {
    from, to, spaces, capped,
    briefs: {
      total: briefs.length, covered, leadMedianMs: median(leads), timed: leads.length,
      overturned, overturnRate: covered.yes ? overturned / covered.yes : null,
    },
    protos: {
      total: protos.length, carriers, dropped: protos.filter((p) => p.status === "dropped").length,
      confirmed: versions.length,
      versionsToConfirm: versions.length ? versions.reduce((a, b) => a + b, 0) / versions.length : null,
      confirmMedianMs: median(waits), stages,
    },
    checks: {
      source: { total: source.length, blocked: source.filter((c) => c.outcome === "blocked").length, released: source.filter((c) => c.outcome === "released").length },
      page: { total: page.length, findings: await findingsOf(page) },
      compare: { total: compare.length, findings: await findingsOf(compare) },
      ignored, exceptions,
    },
  };
}
