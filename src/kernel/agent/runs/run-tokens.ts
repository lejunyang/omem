import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import type { TokenCounts } from "../types.ts";

const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

/**
 * A backend turn's `tokens` event as the run's running total, the shape every token reader takes: a
 * `usage` event with whole `input` and `output` (and `cached` when known), the last one of the run
 * (index progress_tokens) counting all its turns so far. A run's turns come one after another or side
 * by side (a review's checks), each reporting only its own tokens: adding each to the run's last total
 * as it is recorded counts every one of them once. `cached` stays while every turn reported it; `turn`
 * keeps this turn's own counts. Null when the counts are not whole numbers: nothing is recorded.
 */
export async function runTokenUsage(app: App, runId: string, data: unknown): Promise<Record<string, unknown> | null> {
  const { type: _type, input, output, cached, ...tags } = data as Record<string, unknown>;
  const turn: TokenCounts | null = count(input) !== undefined && count(output) !== undefined
    ? { input: input as number, output: output as number, ...(count(cached) !== undefined ? { cached: cached as number } : {}) } : null;
  if (!turn) return null;
  const last = await one<{ data: string }>(app.db, `select data from run_events indexed by progress_tokens where run_id=? and type='usage'
    and json_type(data,'$.input')='integer' and json_type(data,'$.output')='integer' order by seq desc limit 1`, runId);
  const before = last ? JSON.parse(last.data) as TokenCounts : null;
  return { ...tags, type: "usage", ...addTokenCounts(before, turn), turn };
}

export function addTokenCounts(before: TokenCounts | null, turn: TokenCounts): TokenCounts {
  const total: TokenCounts = before ? { input: before.input + turn.input, output: before.output + turn.output } : { input: turn.input, output: turn.output };
  const cachedTotal = !before ? turn.cached : before.cached !== undefined && turn.cached !== undefined ? before.cached + turn.cached : undefined;
  if (cachedTotal !== undefined) total.cached = cachedTotal;
  return total;
}
