import type { App } from "../../core/app.ts";
import { all, run } from "../../core/db.ts";
import { stableJson } from "../../core/util.ts";
import { runDataSince } from "../../kernel/base/retention.ts";
import type { ScriptArgs } from "../../kernel/runs/script-watch.ts";
import type { Check, Judged } from "./script-judge.ts";

/**
 * What the checks of the watched scripts printed (`script_checks`, docs/v2/loops/script-wake.md): kept by script,
 * arguments and saved version, so that another condition can be tried on them after the watch that made them is over.
 * An output is kept whole (a script prints 20 000 characters at most): cut short, its JSON could not be judged again.
 */
export type Series = { userId: string; script: string; args: ScriptArgs; version: string };
/** `runId`: the watch it was made for, or the run of a check that started none. */
export type KeptCheck = Series & Check & { judged: Judged; runId: string };

/** The newest checks kept of one series: a day and a half at five minutes. */
const KEEP = 500;
const keyOf = (s: Series) => [s.userId, s.script, stableJson(s.args), s.version];

export async function keepCheck(app: App, c: KeptCheck) {
  const key = keyOf(c);
  await run(app.db, "insert into script_checks(user_id, script, args, version, at, every_ms, run_id, judged, ok, output) values(?,?,?,?,?,?,?,?,?,?)", ...key, c.at, c.everyMs, c.runId, c.judged, Number(c.ok), c.output);
  await run(app.db, `delete from script_checks where user_id = ? and script = ? and args = ? and version = ?
    and at <= (select at from script_checks where user_id = ? and script = ? and args = ? and version = ? order by at desc limit 1 offset ?)`, ...key, ...key, KEEP);
}

/** All that is kept of a series, oldest first. */
export async function seriesChecks(app: App, s: Series): Promise<Check[]> {
  return (await all<{ at: string; every_ms: number; ok: number; output: string }>(app.db, "select at, every_ms, ok, output from script_checks where user_id = ? and script = ? and args = ? and version = ? order by at", ...keyOf(s)))
    .map((r) => ({ at: r.at, everyMs: r.every_ms, ok: !!r.ok, output: r.output }));
}

/** The last checks of one watch, newest first, for reading: only the beginning of each output. */
export async function watchChecks(app: App, runId: string, limit: number) {
  return (await all<{ at: string; judged: Judged; ok: number; text: string }>(app.db, "select at, judged, ok, substr(output, 1, 300) text from script_checks where run_id = ? order by at desc limit ?", runId, limit))
    .map((r) => ({
      at: r.at, ok: r.judged !== "failed", ...(r.judged === "met" || r.judged === "unmet" ? { met: r.judged === "met" } : {}), ...(r.judged === "thin" ? { thin: true } : {}),
      ...(r.judged === "repeat" || r.judged === "late" ? { old: r.judged } : {}), text: `${r.judged === "failed" && r.ok ? "没有要看的值：" : ""}${r.text || "（没有输出）"}`,
    }));
}

/** Every hour: what is older than the records of what the service did. */
export async function pruneScriptChecks(app: App, at = Date.now()) {
  await run(app.db, "delete from script_checks where at < ?", runDataSince(at));
}
