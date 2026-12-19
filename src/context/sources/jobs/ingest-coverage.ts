import type { App } from "../../../core/app.ts";
import { all, one, setKv, tx } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { json, sha256 } from "../../../core/util.ts";
import type { RunContext } from "../../../kernel/agent/run/runs.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { sourceRoute } from "../intake/archive.ts";
import { docReadFor } from "../intake/doc-copies.ts";
import { getSource, ingestTextRevision, sourceLineCount } from "../store.ts";

type Coverage = { slot: string; stamp: string; revision: string };
type Candidate = { id: string; key: Coverage };

/** Never use old ingest_to, old ingest_read or a tool call's argument as evidence of completion. */
export function coverageKey(ctx: RunContext, user: string, id: string, note: string, spaces: string[]): Coverage | null {
  // An optimization may miss an opportunity, never fail an ordinary run.
  try { return coverageKeyOrThrow(ctx, user, id, note, spaces); } catch { return null; }
}
function coverageKeyOrThrow(ctx: RunContext, user: string, id: string, note: string, spaces: string[]): Coverage | null {
  const { app, run } = ctx;
  if (run.parentId || !run.spaceId || !spaces.includes(run.spaceId) || app.config.memory.compare.length) return null;
  const s = getSource(app, id);
  const revision = ingestTextRevision(s);
  if (!revision || s.id !== id || s.spaceId !== run.spaceId || s.deletedAt || closedClassOf("sources", s) ||
      s.meta.original || typeof s.meta.appendedFrom === "number" || sourceVisible(app, user, id) !== true) return null;
  // New routing, new annotator instructions, shared reading and intentional focus always run.
  if ((s.level && s.level.level !== "normal") || sourceRoute(app, id)?.pending || docReadFor(app, id, user) ||
      one(app.db, "select 1 from source_notes where source_id=? and status<>'rejected' limit 1", id)) return null;
  const slot = `ingest_coverage:${id}:${sha256(JSON.stringify([user, run.spaceId]))}`;
  const enabled = ["items", "lines", "pages", "memory", "definitions", "search"].map(kind => contextActive(kind));
  const stamp = sha256(JSON.stringify([revision, user, note, [...new Set(spaces)].sort(), enabled, findSpace(app, run.spaceId)?.settings, s.meta, s.level, s.visibility]));
  return { slot, stamp, revision };
}

/** Short-lived: this coalesces duplicate captures, not a permanent "never inspect again". */
export function previouslyCovered(app: App, key: Coverage, runId: string) {
  try {
    const row = one<{ value: string }>(app.db, "select value from kv where key=?", key.slot);
    const seen = json<{ stamp?: string; runId?: string }>(row?.value ?? "", {});
    if (seen.stamp !== key.stamp || !seen.runId || seen.runId === runId) return false;
    const since = new Date(Date.now() - 86_400_000).toISOString();
    return !!one(app.db, "select 1 from runs where id=? and kind='ingest' and status='done' and finished_at>=?", seen.runId, since);
  } catch { return false; }
}

export const readEventBoundary = (app: App, runId: string) =>
  one<{ seq: number }>(app.db, "select coalesce(max(seq), 0) seq from run_events where run_id=?", runId)?.seq ?? 0;

export function saveCoverage(ctx: RunContext, user: string, candidates: Candidate[], after: number) {
  if (!candidates.length) return;
  const { app, run } = ctx;
  // No interrupted/failed attempt, nor failure suppressed by the backend after stay_quiet.
  // Reuse only explicit end-of-turn no-change conclusions emitted by this attempt's host tool.
  const events = all<{ type: string; data: string }>(app.db,
    "select type, data from run_events where run_id=? and type in ('source-read','tool','tool-write','status','ingest-tool-error') and seq>?", run.id, after);
  const outcome = events.filter(e => e.type === "status").map(e => json<Record<string, unknown>>(e.data, {}));
  if (outcome.filter(e => e.ingestQuiet !== undefined).at(-1)?.ingestQuiet !== "nothing-new" || outcome.some(e => e.recoveredError === true || e.failover) ||
      events.some(e => e.type === "ingest-tool-error" || e.type === "tool-write" || (e.type === "tool" && json<{ status?: string }>(e.data, {}).status === "failed"))) return;
  const byId = new Map<string, { from: number; to: number }[]>();
  const expected = new Map(candidates.map(c => [c.id, c.key.revision]));
  for (const e of events) {
    if (e.type !== "source-read") continue;
    const d = json<{ source?: string; from?: number; to?: number; revision?: string }>(e.data, {});
    if (!d.source || !d.revision || expected.get(d.source) !== d.revision ||
        typeof d.from !== "number" || typeof d.to !== "number" || !Number.isSafeInteger(d.from) || !Number.isSafeInteger(d.to) ||
        d.from < 1 || d.to < d.from) continue;
    const ranges = byId.get(d.source) ?? [];
    ranges.push({ from: d.from, to: d.to });
    byId.set(d.source, ranges);
  }
  tx(app.db, () => {
    for (const { id, key } of candidates) {
      const s = getSource(app, id);
      if (s.deletedAt || ingestTextRevision(s) !== key.revision || sourceVisible(app, user, id) !== true) continue;
      let end = 0;
      for (const r of (byId.get(id) ?? []).sort((a, b) => a.from - b.from)) {
        if (r.from > end + 1) break;
        end = Math.max(end, r.to);
      }
      if (end > 0 && end === sourceLineCount(app, id)) setKv(app.db, key.slot, JSON.stringify({ stamp: key.stamp, runId: run.id }));
    }
  });
}
