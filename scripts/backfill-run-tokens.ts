// Recover split counts from local rollout files. Never use a context-window snapshot or
// assign the entire session to the last run. By default only print the aggregate comparison.
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { all, one, openSqliteFile, tx, type Db } from "../src/core/db.ts";
import { loadConfig, omemHome } from "../src/core/config.ts";
import type { App } from "../src/core/app.ts";
import type { TokenCounts } from "../src/kernel/agent/types.ts";

type Turn = { start: number; end: number; counts?: TokenCounts };
const whole = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Each task's delta of the cumulative counters. Repeated token_count and compaction events
 * may carry the last request again, or only the context size. Only the final total matters. */
export async function rolloutTurns(path: string, session: string): Promise<Turn[]> {
  const turns: Turn[] = [];
  const file = createReadStream(path);
  const lines = createInterface({ input: file, crlfDelay: Infinity });
  let verified = false;
  let prev: TokenCounts = { input: 0, output: 0, cached: 0 };
  let active: { id: string; start: number; last?: TokenCounts } | undefined;
  try {
    for await (const line of lines) {
      if (!line.includes('"event_msg"') && !line.includes('"session_meta"')) continue;
      const { type, payload: p, timestamp } = JSON.parse(line);
      if (type === "session_meta") {
        if (verified || p.id !== session || p.forked_from_id) return [];
        verified = true;
        continue;
      }
      if (type !== "event_msg" || !verified) continue;
      const at = Date.parse(timestamp);
      if (p.type === "task_started") {
        if (active || !p.turn_id || !Number.isFinite(at)) return [];
        active = { id: p.turn_id, start: at };
      } else if (p.type === "token_count" && p.info?.total_token_usage) {
        const { input_tokens: input, output_tokens: output, cached_input_tokens: cached, total_tokens: total } = p.info.total_token_usage;
        if (!whole(input) || !whole(output) || input + output !== total || (cached != null && (!whole(cached) || cached > input))) return [];
        const counts = { input, output, cached: cached ?? undefined };
        if (active) active.last = counts;
        else prev = counts;
      } else if (p.type === "task_complete" || p.type === "turn_aborted") {
        if (!active || active.id !== p.turn_id || !(at >= active.start)) return [];
        const { last, start } = active;
        const turn: Turn = { start, end: at };
        if (last) {
          const input = last.input - prev.input, output = last.output - prev.output;
          const cached = last.cached != null && prev.cached != null ? last.cached - prev.cached : undefined;
          if (input < 0 || output < 0 || (cached != null && (cached < 0 || cached > input))) return [];
          if (input + output > 0) turn.counts = { input, output, ...(cached != null ? { cached } : {}) };
          prev = last;
        }
        turns.push(turn);
        active = undefined;
      }
    }
    return turns;
  } finally { file.destroy(); }
}

type Window = { id: string; start: number; end: number; previous?: TokenCounts };
/** Accept only complete tasks contained in exactly one run for this session. */
export function matchTurns(turns: Turn[], runs: Window[]) {
  const matches = new Map<Window, TokenCounts[]>();
  for (const t of turns) {
    const overlap = runs.filter(r => t.start <= r.end && t.end >= r.start);
    const r = overlap[0];
    if (!t.counts || overlap.length !== 1 || t.start < r.start || t.end > r.end) continue;
    const list = matches.get(r) ?? [];
    list.push(t.counts);
    matches.set(r, list);
  }
  return matches;
}

const lastUsage = `select data from run_events indexed by progress_tokens where run_id=? and type='usage'
  and json_type(data,'$.input')='integer' and json_type(data,'$.output')='integer' order by seq desc limit 1`;
function previous(db: Db, id: string): TokenCounts | undefined {
  const row = one<{ data: string }>(db, lastUsage, id);
  return row && JSON.parse(row.data);
}

export async function recover(db: Db, from: string, to: string, roots: string[], app?: App) {
  const sessions = new Map<string, Window[]>();
  const collected = new Map<Window, { remaining: number; counts: TokenCounts[] }>();
  const rows = all<{ id: string; started_at: string; finished_at: string }>(db,
    "select id,started_at,finished_at from runs where created_at>=? and created_at<? and status in ('done','failed','cancelled') and started_at is not null and finished_at is not null", from, to);
  for (const r of rows) {
    const ids = new Set(all<{ data: string }>(db, "select data from run_events where run_id=? and type='session'", r.id).map(x => JSON.parse(x.data).sessionId as unknown));
    if (!ids.size) continue;
    const window = { id: r.id, start: Date.parse(r.started_at), end: Date.parse(r.finished_at), previous: previous(db, r.id) };
    collected.set(window, { remaining: ids.size, counts: [] });
    for (const id of ids) {
      if (typeof id !== "string") continue;
      const runs = sessions.get(id) ?? [];
      runs.push(window);
      sessions.set(id, runs);
    }
  }
  const files = new Map<string, string | null>();
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && /^\d{2,4}$/.test(entry.name)) await walk(path);
      const id = entry.name.match(/^rollout-.*-([\da-f-]{36})\.jsonl$/i)?.[1];
      if (entry.isFile() && id && sessions.has(id)) files.set(id, files.has(id) ? null : path);
    }
  }
  for (const dir of roots) await walk(dir);
  const stats = { matched: 0, different: 0, unreadable: 0, recoverable: 0, input: 0, output: 0, applied: 0 };
  const pending = new Map<Window, TokenCounts[]>();
  for (const [id, path] of files) {
    if (!path) continue;
    let turns: Turn[];
    try { turns = await rolloutTurns(path, id); } catch { stats.unreadable++; continue; }
    for (const [r, counts] of matchTurns(turns, sessions.get(id)!)) {
      const group = collected.get(r)!;
      group.remaining--;
      group.counts.push(...counts);
    }
  }
  // A run may use several sessions in parallel. Never write a partial set of
  // sessions, since a later pass cannot fill in the rest of an existing total.
  for (const [r, { remaining, counts }] of collected) {
    if (remaining) continue;
    const input = counts.reduce((a, t) => a + t.input, 0), output = counts.reduce((a, t) => a + t.output, 0);
    if (r.previous) {
      const cached = counts.every(t => t.cached != null) ? counts.reduce((a, t) => a + t.cached!, 0) : undefined;
      if (r.previous.input === input && r.previous.output === output && (r.previous.cached == null || r.previous.cached === cached)) stats.matched++;
      else stats.different++;
    } else {
      stats.recoverable++;
      stats.input += input;
      stats.output += output;
      pending.set(r, counts);
    }
  }
  if (app && pending.size) {
    const { addRunEvent } = await import("../src/kernel/agent/runs/events.ts");
    const { refreshTokenDays } = await import("../src/context/metrics/omem-usage.ts");
    tx(db, () => {
      const created = new Set<string>();
      for (const [r, counts] of pending) {
        const row = one<{ created_at: string }>(db, "select created_at from runs where id=? and started_at=? and finished_at=? and status in ('done','failed','cancelled')", r.id, new Date(r.start).toISOString(), new Date(r.end).toISOString());
        if (!row || previous(db, r.id)) continue;
        created.add(row.created_at);
        for (const t of counts) addRunEvent(app, r.id, "tokens", { ...t, source: "rollout" });
        stats.applied++;
      }
      refreshTokenDays(app, created);
    }, { mode: "immediate" });
  }
  return stats;
}

if (import.meta.main) {
  const { values: { from, to, apply }, positionals } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" }, apply: { type: "boolean" } }, allowPositionals: true });
  if (!from || !to || !(Date.parse(from) < Date.parse(to)) || !positionals.length) throw new Error("用法：node scripts/backfill-run-tokens.ts --from 起始时间 --to 截止时间 [--apply] 会话目录…");
  const home = omemHome();
  const db = openSqliteFile(join(home, "omem.db"), { readOnly: !apply, timeout: 5000 });
  try {
    const app = apply ? new (await import("../src/core/app.ts")).App(home, loadConfig(home), db) : undefined;
    console.log(await recover(db, new Date(from).toISOString(), new Date(to).toISOString(), positionals, app));
  } finally { db.close(); }
}
