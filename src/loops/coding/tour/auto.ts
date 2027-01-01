import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import { isBranchReview, worktreesOf } from "../code.ts";
import { lastRound, workOwner } from "../tasks/code-tasks.ts";
import { fileChanges, hostSkim } from "./changes.ts";
import { tourMode } from "./mode.ts";
import { savedTour } from "./store.ts";
import { goneOn, requestTour, theChange } from "./tour.ts";

/**
 * Tours nobody had to ask for (docs/v2/loops/coding/code-tour.md §2): with the switch on `auto`, a change too large to take in
 * from its diff gets one once its reviews and fixes are over. Looked for every few minutes and not at the end of
 * a round, where the next one may be a moment away. Each work is looked at once for every round it ends on,
 * whatever the switch says then: turning it on later does not write tours for everything done before.
 */
/** A round that just ended may still be followed by the next, or by the owner's own words. */
const WAIT_MS = 3 * 60_000;
const LOOK_BACK_MS = 7 * 24 * 3600_000;

/** Reviews and fixes are over: nothing runs, and nothing waits for the owner or the assistant. A branch review changes no code, so what it found does not matter. */
async function settled(app: App, root: Run, last: Run): Promise<boolean> {
  if (last.status !== "done" || !(isBranchReview(root) ? ["approved", "changes-requested"] : ["approved"]).includes(String(last.output.verdict))) return false;
  return !await one(app.db, "select 1 from runs where kind = 'review' and status in ('queued', 'running') and json_extract(input, '$.codeRunId') = ?", last.id);
}

/** What someone would have to read: lines and files of the change, without what the host sets aside by itself. */
export async function changeSize(app: App, rootId: string, userId: string) {
  const files = fileChanges((await theChange(app, rootId, await worktreesOf(app, rootId), userId)).patches), aside = hostSkim(files);
  const read = files.filter((f) => !aside.some((a) => a.space === f.space && a.file === f.path));
  return { lines: read.reduce((n, f) => n + f.add + f.rm, 0), files: read.length };
}

/** Queue the tours that are due; the runs started. */
export async function writeDueTours(app: App, at = Date.now()): Promise<string[]> {
  const rows = await all<{ id: string; root: string }>(app.db, `select id, coalesce(json_extract(input, '$.continueFrom'), id) root from runs
    where kind = 'code' and status = 'done' and finished_at > ? and finished_at <= ? and json_extract(output, '$.tourAuto') is null order by finished_at`,
    new Date(at - LOOK_BACK_MS).toISOString(), new Date(at - WAIT_MS).toISOString());
  const started: string[] = [];
  for (const rootId of new Set(rows.map((r) => r.root))) {
    const root = await getRun(app, rootId), last = await lastRound(app, rootId);
    if (!rows.some((r) => r.id === last.id) || !await settled(app, root, last)) continue;
    const seen = await look(app, root).catch((e) => {
      if (!(e instanceof HttpError)) console.warn(`[omem] 没能给 ${rootId} 自动写代码导读`, e);
      return { why: (e as Error).message };
    });
    // Marked also when nothing came of it: the next look is at the next round.
    await setRunOutput(app, last.id, { tourAuto: seen });
    if ("run" in seen && seen.run) started.push(seen.run);
  }
  return started;
}
async function look(app: App, root: Run): Promise<{ lines?: number; files?: number; run?: string; why?: string }> {
  const mode = await tourMode(app, root);
  if (mode !== "auto") return { why: mode };
  if (root.output.discardedAt) return { why: "discarded" };
  const saved = savedTour(app, root.id);
  if (saved && !await goneOn(app, root.id, saved)) return { why: "written" };
  const userId = await workOwner(app, root.id), size = await changeSize(app, root.id, userId);
  const { minLines, minFiles } = app.config.agents.tour;
  // Asked for with this very work: its size does not matter.
  if (!size.files || (root.input.tour !== "auto" && size.lines <= minLines && size.files <= minFiles)) return size;
  return { ...size, run: (await requestTour(app, root.id, { userId })).id };
}
