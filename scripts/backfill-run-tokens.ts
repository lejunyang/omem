// Recover split counts from local rollout files. Never use a context-window snapshot or
// assign the entire session to the last run. By default only print the aggregate comparison.
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { all, one, openSqliteFile, run, tx, type Db } from "../src/core/db.ts";
import { loadConfig, omemHome } from "../src/core/config.ts";
import type { App } from "../src/core/app.ts";
import type { TokenCounts } from "../src/kernel/agent/types.ts";
import { claudeRequests, jsonLines, rolloutCounts, sameCounts } from "../src/kernel/agent/acp/rollout-usage.ts";
import { addTokenCounts } from "../src/kernel/agent/runs/run-tokens.ts";

type Turn = { start: number; end: number; counts?: TokenCounts; thread?: TokenCounts };

/** Use the explicit turn total if present. Older files only have cumulative counters.
 * Context snapshots can repeat a request, so take one delta per complete task. */
export async function rolloutTurns(path: string, session: string): Promise<Turn[]> {
  const turns: Turn[] = [];
  let verified = false;
  let prev: TokenCounts = { input: 0, output: 0, cached: 0 };
  let active: { id: string; start: number; last?: TokenCounts; record?: { turn: TokenCounts; thread: TokenCounts } } | undefined;
  for await (const line of jsonLines(path)) {
    if (!line.includes('"event_msg"') && !line.includes('"session_meta"') && !line.includes('"token_usage_record"')) continue;
    const { type, payload: p, timestamp } = JSON.parse(line);
    if (type === "session_meta") {
      if (verified || p.id !== session || p.forked_from_id) return [];
      verified = true;
      continue;
    }
    if (!verified) continue;
    const at = Date.parse(timestamp);
    if (type === "token_usage_record") {
      if (!active || p.thread_id !== session || p.turn_id !== active.id || !(at >= active.start)) return [];
      const turn = rolloutCounts(p.turn_token_usage), thread = rolloutCounts(p.thread_token_usage);
      if (!turn || !thread || turn.input > thread.input || turn.output > thread.output) return [];
      active.record = { turn, thread };
      continue;
    }
    if (type !== "event_msg") continue;
    if (p.type === "task_started") {
      if (active || !p.turn_id || !Number.isFinite(at)) return [];
      active = { id: p.turn_id, start: at };
    } else if (p.type === "token_count" && p.info?.total_token_usage) {
      const counts = rolloutCounts(p.info.total_token_usage);
      if (!counts) return [];
      if (active) active.last = counts;
      else prev = counts;
    } else if (p.type === "task_complete" || p.type === "turn_aborted") {
      if (!active || active.id !== p.turn_id || !(at >= active.start)) return [];
      const { last, start, record } = active;
      const turn: Turn = { start, end: at };
      if (record) {
        // Compaction can reset the context snapshot's baseline without resetting the
        // independent request ledger. Only compare counters from the same source.
        if (record.turn.input + record.turn.output > 0) {
          turn.counts = record.turn;
          turn.thread = record.thread;
        }
        prev = last ?? record.thread;
      } else if (last) {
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
  // A later prompt may still be running. Only the previously closed tasks are in turns.
  return turns;
}

type Report = { seq: number; at: string; data: string };
type Window = { id: string; start: number; end: number };
type Counted = Turn & { counts: TokenCounts };
/** Accept only complete tasks contained in exactly one run for this session. */
export function matchTurns(turns: Turn[], runs: Window[]) {
  const matches = new Map<Window, Counted[]>();
  for (const t of turns) {
    const overlap = runs.filter(r => t.start <= r.end && t.end >= r.start);
    const r = overlap[0];
    if (!t.counts || overlap.length !== 1 || t.start < r.start || t.end > r.end) continue;
    const list = matches.get(r) ?? [];
    list.push({ ...t, counts: t.counts });
    matches.set(r, list);
  }
  return matches;
}

const usageSql = `select seq,at,data from run_events indexed by progress_tokens where run_id=? and type='usage'
  and json_type(data,'$.input')='integer' and json_type(data,'$.output')='integer' order by seq`;

/** A repair can replace a demonstrable session total, or fill a missing turn. Every existing
 * event must have a unique match. Never distribute an unexplained difference over the run. */
export function planRepair(reports: Report[], turns: Counted[], end = Infinity) {
  const left = [...turns];
  const updates: Report[] = [];
  let total: TokenCounts | null = null;
  let before: TokenCounts | null = null;
  for (const report of reports) {
    const data = JSON.parse(report.data);
    const old: TokenCounts = data.turn;
    if (!old) return;
    before = addTokenCounts(before, old);
    if (!sameCounts(before, data) || before.cached !== data.cached) return;
    const candidates = left.filter(t => sameCounts(t.counts, old) ||
      (t.thread && !data.source && sameCounts(t.thread, old) && Math.abs(t.end - Date.parse(report.at)) <= 5000));
    if (candidates.length !== 1) return;
    const t = candidates[0];
    left.splice(left.indexOf(t), 1);
    const corrected = !sameCounts(t.counts, old);
    if (corrected) {
      data.reportedTurn = old;
      data.turn = t.counts;
      data.source = "rollout";
    }
    total = addTokenCounts(total, data.turn);
    const late = data.source === "rollout" && Date.parse(report.at) > end;
    if (late) data.recoveredAt = report.at;
    if (late || corrected || !sameCounts(total, data) || total.cached !== data.cached) {
      delete data.cached;
      updates.push({ seq: report.seq, at: late ? new Date(t.end).toISOString() : report.at, data: JSON.stringify({ ...data, ...total }) });
    }
  }
  if (reports.length && left.some(t => !t.thread)) return;
  return { updates, missing: left.sort((a, b) => a.end - b.end) };
}

export async function recover(db: Db, from: string, to: string, roots: string[], app?: App, repair = false) {
  const sessions = new Map<string, Window[]>();
  const collected = new Map<Window, { remaining: number; turns: Counted[]; reports: Report[]; started: string }>();
  const rows = await all<{ id: string; started_at: string; finished_at: string }>(db,
    "select id,started_at,finished_at from runs where created_at>=? and created_at<? and status in ('done','failed','cancelled') and started_at is not null and finished_at is not null", from, to);
  for (const r of rows) {
    // A restart replaces started_at. The first recorded session or prompt still marks the earlier attempt.
    const events = await all<{ type: string; at: string; sid: string | null }>(db,
      "select type,at,json_extract(data,'$.sessionId') sid from run_events where run_id=? and type in ('session','prompt')", r.id);
    const ids = new Set(events.filter(e => e.type === "session").map(e => e.sid));
    if (!ids.size) continue;
    const window = { id: r.id, start: Math.min(Date.parse(r.started_at), ...events.map(e => Date.parse(e.at))), end: Date.parse(r.finished_at) };
    collected.set(window, { remaining: ids.size, turns: [], reports: await all<Report>(db, usageSql, r.id), started: r.started_at });
    for (const id of ids) {
      if (!id) continue;
      const runs = sessions.get(id) ?? [];
      runs.push(window);
      sessions.set(id, runs);
    }
  }
  const files = new Map<string, string | null>();
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && (/^\d{2,4}$/.test(entry.name) || entry.name.startsWith("-"))) await walk(path);
      const id = entry.name.match(/^(?:rollout-.*-)?([\da-f-]{36})\.jsonl$/i)?.[1];
      if (entry.isFile() && id && sessions.has(id)) files.set(id, files.has(id) ? null : path);
    }
  }
  for (const dir of roots) await walk(dir);
  const stats = { matched: 0, different: 0, unreadable: 0, recoverable: 0, repairable: 0, retimed: 0, corrected: 0, added: 0, input: 0, output: 0, applied: 0 };
  const pending = new Map<Window, NonNullable<ReturnType<typeof planRepair>>>();
  for (const [id, path] of files) {
    if (!path) continue;
    let turns: Turn[];
    try { turns = basename(path) === id + ".jsonl" ? await claudeRequests(path, id) : await rolloutTurns(path, id); } catch { stats.unreadable++; continue; }
    for (const [r, counts] of matchTurns(turns, sessions.get(id)!)) {
      const group = collected.get(r)!;
      group.remaining--;
      group.turns.push(...counts);
    }
  }
  for (const [r, { remaining, turns, reports }] of collected) {
    if (remaining) continue;
    const total = turns.reduce<TokenCounts | null>((prev, t) => addTokenCounts(prev, t.counts), null)!;
    const previous: TokenCounts | undefined = reports.length ? JSON.parse(reports.at(-1)!.data) : undefined;
    const late = reports.some(e => Date.parse(e.at) > r.end && JSON.parse(e.data).source === "rollout");
    if (!late && previous && sameCounts(previous, total)) {
      stats.matched++;
      continue;
    }
    const plan = planRepair(reports, turns, r.end);
    if (!plan) { stats.different++; continue; }
    if (previous) {
      stats.repairable++;
      stats.retimed += plan.updates.filter(u => JSON.parse(u.data).recoveredAt).length;
      stats.corrected += plan.updates.filter(u => JSON.parse(u.data).reportedTurn).length;
      if (!repair) continue;
    } else stats.recoverable++;
    stats.added += plan.missing.length;
    stats.input += total.input - (previous?.input ?? 0);
    stats.output += total.output - (previous?.output ?? 0);
    pending.set(r, plan);
  }
  if (app && pending.size) {
    const { recoverRunTokens, forgetRunSequence } = await import("../src/kernel/agent/runs/events.ts");
    const { refreshTokenDays } = await import("../src/context/metrics/omem-usage.ts");
    await tx(db, async () => {
      const created = new Set<string>();
      for (const [r, plan] of pending) {
        const { started, reports } = collected.get(r)!;
        const row = await one<{ created_at: string }>(db, "select created_at from runs where id=? and started_at=? and finished_at=? and status in ('done','failed','cancelled')", r.id, started, new Date(r.end).toISOString());
        if (!row || JSON.stringify(reports) !== JSON.stringify(await all<Report>(db, usageSql, r.id))) continue;
        created.add(row.created_at);
        for (const update of plan.updates) await run(db, "update run_events set at=?,data=? where run_id=? and seq=?", update.at, update.data, r.id, update.seq);
        forgetRunSequence(r.id);
        for (const t of plan.missing) await recoverRunTokens(app, r.id, t.counts, new Date(t.end).toISOString());
        stats.applied++;
      }
      await refreshTokenDays(app, created);
    }, { mode: "immediate" });
  }
  return stats;
}

if (import.meta.main) {
  const { values: { from, to, apply, repair }, positionals } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" }, apply: { type: "boolean" }, repair: { type: "boolean" } }, allowPositionals: true });
  if (!from || !to || !(Date.parse(from) < Date.parse(to)) || !positionals.length) throw new Error("用法：node scripts/backfill-run-tokens.ts --from 起始时间 --to 截止时间 [--apply] [--repair] 会话目录…");
  const home = omemHome();
  const db = openSqliteFile(join(home, "omem.db"), { readOnly: !apply, timeout: 5000 });
  try {
    const app = apply ? new (await import("../src/core/app.ts")).App(home, loadConfig(home), db) : undefined;
    console.log(await recover(db, new Date(from).toISOString(), new Date(to).toISOString(), positionals, app, repair));
  } finally { db.close(); }
}
