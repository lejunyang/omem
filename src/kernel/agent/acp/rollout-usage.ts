import { createReadStream } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentProfile } from "../../../core/config.ts";
import type { TokenCounts, TokenEvent } from "../types.ts";
import { keyedHome } from "../ai/ai-keys.ts";
import { cliTokens } from "../backends/cli.ts";
import { addTokenCounts } from "../runs/run-tokens.ts";
import { entryForProfile } from "../backends/catalog.ts";
import { accountOf } from "../sandbox/sandbox.ts";

const whole = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
export function rolloutCounts(value: unknown): TokenCounts | undefined {
  if (!value || typeof value !== "object") return;
  const { input_tokens: input, output_tokens: output, cached_input_tokens: cached, total_tokens: total } = value as Record<string, unknown>;
  if (!whole(input) || !whole(output) || !whole(total) || input + output !== total || (cached != null && (!whole(cached) || cached > input))) return;
  return { input, output, ...(cached != null ? { cached } : {}) };
}

export function sameCounts(a: TokenCounts, b: TokenCounts) {
  return a.input === b.input && a.output === b.output && (a.cached === undefined || b.cached === undefined || a.cached === b.cached);
}

/** readline also splits on U+2028/U+2029, which are legal inside JSON strings. */
export async function* jsonLines(path: string) {
  let rest = "";
  for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    yield* lines;
  }
  if (rest) yield rest;
}

/** One provider request may write several assistant blocks with the same usage. Reject
 * conflicting copies and never count a subagent's messages as the parent session's. */
export async function claudeRequests(path: string, id: string) {
  const requests = new Map<string, { start: number; end: number; counts: TokenCounts }>();
  for await (const line of jsonLines(path)) {
    if (!line.includes('"assistant"')) continue;
    const row = JSON.parse(line);
    if (row.type !== "assistant" || row.isSidechain || row.sessionId !== id || row.message?.model === "<synthetic>") continue;
    const usage = row.message?.usage, key = row.requestId, at = Date.parse(row.timestamp);
    if (typeof key !== "string" || !key || !Number.isFinite(at) || !usage) return [];
    if ([usage.cache_read_input_tokens, usage.cache_creation_input_tokens].some(n => n != null && !whole(n))) return [];
    const counts = cliTokens({ type: "result", usage });
    if (!counts || !whole(counts.input) || counts.input + counts.output === 0) return [];
    const seen = requests.get(key);
    if (seen) {
      if (!sameCounts(seen.counts, counts) || seen.counts.cached !== counts.cached) return [];
      seen.start = Math.min(seen.start, at);
      seen.end = Math.max(seen.end, at);
    } else requests.set(key, { start: at, end: at, counts });
  }
  return [...requests.values()];
}

const sessionId = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
/** The live file is in sessions/YYYY/MM/DD by the UUIDv7 creation time in the agent's timezone.
 * Never walk history or try another account. An unavailable file just leaves the protocol report. */
async function liveFile(root: string, id: string) {
  const dir = join(root, "sessions");
  const dirs = [dir];
  if (id[14] === "7") {
    const date = parseInt(id.slice(0, 13).replace("-", ""), 16);
    for (const offset of [0, -1, 1]) dirs.push(join(dir, ...new Date(date + offset * 86400_000).toISOString().slice(0, 10).split("-")));
  }
  for (const folder of dirs) {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    const matches = entries.filter(e => e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith("-" + id + ".jsonl"));
    if (matches.length) return matches.length === 1 ? join(folder, matches[0].name) : undefined;
  }
}

/** A request records two independent totals. Read the last one written during this prompt,
 * even when a cancellation left no task_complete. Repeated context updates carry neither. */
export async function lastRolloutUsage(path: string, id: string, start: number, end: number) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, 512 * 1024);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, size - length);
    if (bytesRead !== length) return;
    const lines = buffer.toString().split("\n");
    let completed: string | undefined;
    for (let i = lines.length - 1; i >= (size > length ? 1 : 0); i--) {
      const line = lines[i];
      if (!/"(?:token_usage_record|task_started|task_complete|turn_aborted)"/.test(line)) continue;
      const { type, payload, timestamp } = JSON.parse(line);
      if (type === "event_msg" && payload?.type === "task_started") return;
      if (type === "event_msg" && (payload?.type === "task_complete" || payload?.type === "turn_aborted")) {
        if (completed || !payload.turn_id) return;
        completed = payload.turn_id;
      }
      if (type !== "token_usage_record") continue;
      if (completed && payload?.turn_id !== completed) return;
      const at = Date.parse(timestamp);
      if (!(start <= at && at <= end) || payload?.thread_id !== id || !payload.turn_id) return;
      const turn = rolloutCounts(payload.turn_token_usage), thread = rolloutCounts(payload.thread_token_usage);
      if (turn && thread && turn.input <= thread.input && turn.output <= thread.output && turn.input + turn.output > 0) return { turn, thread };
      return;
    }
  } finally { await file.close(); }
}

export function rolloutReader(profile: AgentProfile, cwd: string, id: string, env: Record<string, string>) {
  if (profile.peer || !sessionId.test(id)) return;
  const entry = entryForProfile(profile);
  const history = entry?.tokenHistory ?? profile.sessionHistory ?? entry?.sessionHistory;
  if (!history || entry?.promptUsage !== "turn") return;
  const account = accountOf(profile), keyed = keyedHome(profile);
  const key = history.env;
  const configured = (key && (account ? account.env[key] : keyed?.name === key ? keyed.dir : env[key] ?? process.env[key])) || history.root;
  const base = configured.startsWith("~/") ? join(account?.home ?? homedir(), configured.slice(2)) : configured;
  const root = resolve(cwd, base, "subdir" in history ? history.subdir : "");
  let path: string | undefined;
  return async (start: number, reported: TokenCounts | null): Promise<TokenEvent | undefined> => {
    const end = Date.now();
    try {
      if (history.format === "claude-project") {
        if (reported) return;
        const log = join(root, cwd.replace(/[^a-zA-Z0-9]/g, "-"), id + ".jsonl");
        const info = await lstat(log);
        if (!info.isFile() || info.size > 32 * 1024 * 1024) return;
        let total: TokenCounts | null = null;
        for (const request of await claudeRequests(log, id)) {
          if (request.start >= start && request.end <= end) total = addTokenCounts(total, request.counts);
        }
        if (total) return { type: "tokens", source: "rollout", ...total };
        return;
      }
      path ??= await liveFile(root, id);
      if (!path) return;
      const usage = await lastRolloutUsage(path, id, start, end);
      if (!usage || (reported && (!sameCounts(reported, usage.thread) || sameCounts(reported, usage.turn)))) return;
      return { type: "tokens", source: "rollout", ...usage.turn };
    } catch { return; } // Archived, unavailable or still being written. Never fail an answer for accounting.
  };
}
