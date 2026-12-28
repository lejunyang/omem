import { withoutLiveEvidence } from "../../../kernel/peers/live-output.ts";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { json, now } from "../../../core/util.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import type { TapeFile } from "./tape-files.ts";
import { redactRecordedJwts } from "../../../adapters/remote/recording/redact.ts";

/**
 * The recording of what a question-answering run called (docs/v2/loops/evals.md “工具录像”): every omem
 * tool call with its full arguments, and every command that went through the command gate with what
 * it printed. It is written next to the run (`runs/<run>/tape.jsonl`, kept KEEP_DAYS) so that a run
 * collected into the evaluation set later has something to freeze; run_events only keep the end of
 * an output (3000 characters) and, on some backends, no arguments at all.
 *
 * What an evaluation re-run needs differs by tool:
 * - library reads (LIVE_TOOLS) are done again on today's library as of the question's time, so only
 *   the arguments and the beginning of the result are kept (what the run looked at, not a copy of it);
 * - everything else that reads (Feishu as the owner, plugins, commands with a login…) cannot be asked
 *   again for what it said then: the whole result is kept, and a re-run is answered from it;
 * - writes are kept for the record (arguments and the beginning of the result) and never replayed.
 */
export type TapeEntry = {
  at: string;
  /** The original turn (1-based) in a session case. */
  turn?: number;
  t: "tool" | "command";
  /** The tool's name, or the command's (without its directory). */
  name: string;
  /** A tool's arguments object; a command's argv (without the command itself). */
  args: unknown;
  /** What the tool returned, or what the command printed on stdout. */
  text: string;
  stderr?: string;
  /** Files named in argv and created or changed during the command. */
  files?: TapeFile[];
  /** A command's exit code. */
  code?: number;
  isError?: boolean;
  ms?: number;
  /** Only the beginning of the result was kept; this is its full length. */
  cut?: number;
  /** A library read: re-runs do it again, the result here is only its beginning. */
  live?: true;
  write?: true;
  /** Rebuilt from the run's events (a run older than recordings): the end of the output at most. */
  partial?: true;
};

/** Run kinds whose calls are recorded: the ones that can become cases. */
export const TAPED_KINDS = new Set(["ask"]);
/** The library reads an evaluation arm does itself (the same as a replay arm's tools, test/loops/improve/evals.test.ts checks). */
export const LIVE_TOOLS = new Set(["list_spaces", "search", "scan", "read_source", "source_outline", "list_sources", "find_symbol", "list_pages", "read_page", "recall", "list_items", "list_skills", "read_skill"]);
/** Characters of one result kept in full (an outside read); longer ones are cut and marked. */
export const ENTRY_MAX = 200_000;
/** Characters kept of a result that is not replayed (library reads, writes). */
export const HEAD_KEEP = 2000;
/** Bytes of one run's recording; calls after that keep their arguments only. */
export const RUN_MAX = 8 * 1024 * 1024;
/** Days a run's recording stays next to it; a case holds its own copy. */
export const KEEP_DAYS = 14;

export const tapePath = (app: App, runId: string) => join(app.runsDir, runId, "tape.jsonl");

const taped = new Map<string, boolean>();
const sizes = new Map<string, number>();

/** Whether this run's calls are recorded (an owner's or member's question to the assistant). Nothing is while the module is off: no case can be collected, and no nightly collection sweeps old recordings. */
export async function isTaped(app: App, runId: string | null | undefined): Promise<boolean> {
  if (!runId || !moduleEnabled("improve")) return false;
  let yes = taped.get(runId);
  if (yes === undefined) {
    yes = TAPED_KINDS.has((await one<{ kind: string }>(app.db, "select kind from runs where id = ?", runId))?.kind ?? "");
    if (taped.size > 2000) taped.clear();
    taped.set(runId, yes);
  }
  return yes;
}

function append(app: App, runId: string, entry: TapeEntry) {
  const file = tapePath(app, runId);
  try {
    let size = sizes.get(runId);
    if (size === undefined) size = existsSync(file) ? statSync(file).size : 0;
    let e = entry;
    // Over the run's budget: the call is still listed, its result is not kept.
    if (size >= RUN_MAX && (e.text || e.stderr || e.files?.length)) {
      e = { ...e, cut: e.cut ?? Math.max(1, e.text.length), text: "", stderr: undefined, files: undefined };
    }
    const line = JSON.stringify(e) + "\n";
    if (!size) {
      mkdirSync(join(app.runsDir, runId), { recursive: true });
      appendFileSync(file, line, { mode: 0o600 });
      try { chmodSync(file, 0o600); } catch {}
    } else appendFileSync(file, line);
    if (sizes.size > 2000) sizes.clear();
    sizes.set(runId, size + Buffer.byteLength(line));
  } catch (e) {
    console.warn(`[omem] 工具录像没写进去（运行 ${runId}）：${(e as Error).message}`);
  }
}

const head = (text: string, max: number) => (text.length > max ? { text: text.slice(0, max), cut: text.length } : { text });

/** An omem tool call of a recorded run. `write`: the tool changes something (never replayed). */
export function recordTool(app: App, runId: string, name: string, args: unknown, result: { text: string; isError: boolean }, ms: number, write: boolean) {
  const live = LIVE_TOOLS.has(name);
  append(app, runId, {
    at: now(), t: "tool", name, args: args ?? {},
    ...head(withoutLiveEvidence(String(result.text ?? "")), live || write ? HEAD_KEEP : ENTRY_MAX),
    ...(result.isError ? { isError: true } : {}),
    ms,
    ...(live ? { live: true as const } : {}),
    ...(write ? { write: true as const } : {}),
  });
}

/** A command that went through the command gate, as its wrapper reports it when it ends. */
export function recordCommand(app: App, runId: string, c: { command: string; args: string[]; code: number; stdout: string; stderr: string; files?: TapeFile[]; cut?: boolean; ms?: number }) {
  // Inspect before truncating. A secret-bearing call has no usable recording, including its files.
  const containsJwt = (s: string) => s !== redactRecordedJwts(s) || s !== withoutLiveEvidence(s);
  if ([...c.args, c.stdout, c.stderr].some(containsJwt) || c.files?.some(f => containsJwt(f.path) || containsJwt(f.encoding === "utf8" ? f.data : Buffer.from(f.data, "base64").toString("latin1")))) {
    append(app, runId, { at: now(), t: "command", name: basename(c.command), args: c.args.map(redactRecordedJwts),
      text: "", code: c.code, partial: true, cut: 1 });
    return;
  }
  const out = head(c.stdout, ENTRY_MAX);
  append(app, runId, {
    at: now(), t: "command", name: basename(c.command), args: c.args, text: out.text, code: c.code,
    ...(c.stderr ? { stderr: c.stderr.slice(0, ENTRY_MAX) } : {}),
    ...(c.files?.length ? { files: c.files } : {}),
    // The wrapper keeps the beginning of a very long output; its exact length is not known then.
    ...(out.cut ? { cut: out.cut } : c.cut ? { cut: c.stdout.length + 1 } : {}),
    ...(c.ms !== undefined ? { ms: c.ms } : {}),
  });
}

export function parseTape(text: string): TapeEntry[] {
  const out: TapeEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as TapeEntry;
      if (e && (e.t === "tool" || e.t === "command") && typeof e.name === "string") out.push(e);
    } catch {}
  }
  return out;
}

/** A run's recording, or null when it has none (older than recordings, or already swept). */
export function readTape(app: App, runId: string): TapeEntry[] | null {
  const file = tapePath(app, runId);
  if (!existsSync(file)) return null;
  return parseTape(readFileSync(file, "utf8"));
}

/** Recordings older than KEEP_DAYS are removed (the nightly collection calls this). */
export function sweepTapes(app: App, days = KEEP_DAYS, at = Date.now()) {
  let removed = 0;
  let dirs: string[] = [];
  try { dirs = readdirSync(app.runsDir); } catch { return 0; }
  for (const d of dirs) {
    const file = join(app.runsDir, d, "tape.jsonl");
    try {
      if (at - statSync(file).mtimeMs < days * 86400_000) continue;
      rmSync(file, { force: true });
      removed++;
    } catch {}
  }
  return removed;
}

// ------------------------------------------------------------------ a recording from run events

const toolName = (title: string) => title.replace(/^mcp__\w+?__/, "").replace(/^omem[._ ·:：]+\s*/i, "").split(/[\s(:：]/)[0];
const OMEM_TITLE = /^(?:mcp__omem\w*__|omem[._ ·:：]+\s*)\w+/i;

/** Words of a plain command line (quotes honoured); null when the shell does more than run one command. */
export function plainCommand(line: string): string[] | null {
  const s = line.trim();
  const words: string[] = [];
  let cur = "";
  let open = false;
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < s.length) cur += s[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      open = true;
      continue;
    }
    if (c === "\n" || "|;&<>`".includes(c) || (c === "$" && s[i + 1] === "(")) return null;
    if (/\s/.test(c)) {
      if (open) words.push(cur);
      cur = "";
      open = false;
      continue;
    }
    if (c === "\\" && i + 1 < s.length) cur += s[++i];
    else cur += c;
    open = true;
  }
  if (quote) return null;
  if (open) words.push(cur);
  return words.length ? words : null;
}

/**
 * What the run's events still say about its calls, for a run that has no recording: omem tools by
 * their title and arguments, commands the gate guards by their command line. Outputs are the end of
 * what was printed (the events keep 3000 characters), so each entry is `partial`; one whose output
 * was cut, or whose command line is more than a single command, cannot answer a re-run.
 */
export async function tapeFromEvents(app: App, runId: string, guarded: ReadonlySet<string>, isWrite: (tool: string) => boolean | undefined): Promise<TapeEntry[]> {
  type Ev = { id?: string; title?: string; kind?: string; status?: string; input?: unknown; output?: string; ms?: number };
  const starts = new Map<string, { at: string; e: Ev }>();
  const out: TapeEntry[] = [];
  for (const row of await all<{ at: string; data: string }>(app.db, "select at, data from run_events where run_id = ? and type = 'tool' order by seq", runId)) {
    const e = json<Ev>(row.data, {});
    if (!e.id) continue;
    if (e.status !== "completed" && e.status !== "failed") {
      const prev = starts.get(e.id);
      starts.set(e.id, { at: prev?.at ?? row.at, e: { ...prev?.e, ...e, input: hasKeys(e.input) ? e.input : prev?.e.input } });
      continue;
    }
    const start = starts.get(e.id);
    starts.delete(e.id);
    const title = String(e.title ?? start?.e.title ?? "");
    const output = String(e.output ?? "");
    const cutOff = output.startsWith("…") || output.length >= 3000;
    const input = hasKeys(start?.e.input) ? start!.e.input : typeof start?.e.input === "string" ? json<unknown>(start.e.input, undefined) : undefined;
    if (OMEM_TITLE.test(title)) {
      let name = toolName(title);
      let args = (input ?? null) as Record<string, unknown> | null;
      if (name === "omem_call" && args && typeof args.tool === "string") [name, args] = [args.tool, (args.args ?? {}) as Record<string, unknown>];
      if (name === "omem_help" || name === "omem_call") continue;
      const write = isWrite(name);
      if (write === undefined) continue;
      const live = LIVE_TOOLS.has(name);
      out.push({ at: start?.at ?? row.at, t: "tool", name, args: args ?? {}, text: live || write ? output.slice(0, HEAD_KEEP) : output, ...(e.status === "failed" ? { isError: true } : {}), ...(e.ms ? { ms: e.ms } : {}), ...(live ? { live: true as const } : {}), ...(write ? { write: true as const } : {}), partial: true, ...(cutOff || args === null ? { cut: output.length + 1 } : {}) });
      continue;
    }
    const kind = e.kind ?? start?.e.kind;
    if (kind !== "execute") continue;
    const cmd = typeof (input as { command?: unknown } | undefined)?.command === "string" ? String((input as { command: string }).command) : Array.isArray((input as { command?: unknown } | undefined)?.command) ? ((input as { command: string[] }).command).join(" ") : title;
    const words = plainCommand(cmd);
    if (words && guarded.has(basename(words[0]))) {
      out.push({ at: start?.at ?? row.at, t: "command", name: basename(words[0]), args: words.slice(1), text: output, ...(e.status === "failed" ? { code: 1 } : { code: 0 }), ...(e.ms ? { ms: e.ms } : {}), partial: true, ...(cutOff ? { cut: output.length + 1 } : {}) });
    } else {
      // A pipeline or a script that runs a guarded command: it was used, what it returned cannot be told apart.
      const named = [...guarded].find((g) => new RegExp(`(^|[\\s;&|(])${g.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`).test(cmd));
      if (named) out.push({ at: start?.at ?? row.at, t: "command", name: named, args: [cmd], text: "", partial: true, cut: output.length + 1 });
    }
  }
  return out;
}

const hasKeys = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && Object.keys(v as object).length > 0;

// ------------------------------------------------------------------ matching

/**
 * Tool arguments in the form two calls are compared in: object keys sorted, strings trimmed with runs
 * of whitespace collapsed, and null, undefined, "" , [] and {} left out (an argument not given and one
 * given empty are the same call). The order of an array is kept: it can matter.
 */
export function canonical(v: unknown): unknown {
  if (typeof v === "string") return v.trim().replace(/\s+/g, " ");
  if (Array.isArray(v)) return v.map(canonical).filter((x) => x !== undefined);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort()) {
      const c = canonical((v as Record<string, unknown>)[k]);
      if (c === undefined || c === null || c === "" || (Array.isArray(c) && !c.length) || (typeof c === "object" && !Array.isArray(c) && !Object.keys(c as object).length)) continue;
      out[k] = c;
    }
    return out;
  }
  return v === null ? undefined : v;
}
export const toolKey = (name: string, args: unknown) => `${name} ${JSON.stringify(canonical(args) ?? {})}`;

/**
 * A command line in the form two calls are compared in: the words that are not options keep their
 * order (sub-commands, operands); options are compared as a set, each with the word after it as its
 * value when that word is not an option itself; `--a=1` equals `--a 1`; whitespace inside a word is
 * collapsed. So `tool logs --env prod --since 1h` equals `tool logs --since=1h --env prod`, and
 * differs from `tool logs --env boe --since 1h`. An option without a value followed by an operand
 * reads as that option's value in both recordings, so the same line always gives the same key; two
 * lines that differ only in where such an operand stands may not match, and then count as a miss.
 */
export function commandKey(name: string, args: string[], ignoreOptions: readonly string[] = []): string {
  const ignore = new Set(ignoreOptions);
  const words = args.map((a) => String(a).trim().replace(/\s+/g, " ")).filter(Boolean);
  const operands: string[] = [];
  const options: [string, string][] = [];
  const isOption = (w: string) => w.length > 1 && w.startsWith("-") && !/^-\d/.test(w);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === "--") {
      operands.push(...words.slice(i));
      break;
    }
    if (!isOption(w)) {
      operands.push(w);
      continue;
    }
    const eq = w.indexOf("=");
    const flag = eq > 1 ? w.slice(0, eq) : w;
    if (eq > (w.startsWith("--") ? 2 : 1) && (w.startsWith("--") || ignore.has(flag))) {
      if (!ignore.has(flag)) options.push([flag, w.slice(eq + 1)]);
    } else {
      const value = i + 1 < words.length && !isOption(words[i + 1]) && words[i + 1] !== "--" ? words[++i] : "";
      if (!ignore.has(w)) options.push([w, value]);
    }
  }
  options.sort((a, b) => (a[0] + "\0" + a[1] < b[0] + "\0" + b[1] ? -1 : 1));
  return JSON.stringify([basename(name), operands, options]);
}

export type TapeMiss = { t: "tool" | "command"; name: string; args: unknown; at: string };
export type TapeCommandResult = { stdout: string; stderr: string; code: number; files?: TapeFile[] };
export type TapeLiveCall = { name: string; args: string[]; at: string; code: number };
export const NO_DATA = "当时没有这份数据";

/**
 * A case's recording as an evaluation arm is answered from it: the same tool with the same arguments
 * (toolKey / commandKey) gets what was returned then. The caller can first try a plugin-approved
 * live query for an unmatched command before reporting a miss. A call recorded several times is answered in the
 * order it was made, the last answer repeating.
 */
export class TapeReplay {
  private readonly ignore: (name: string, args: string[]) => readonly string[];
  private readonly answers = new Map<string, { list: TapeEntry[]; next: number }>();
  readonly misses: TapeMiss[] = [];
  readonly live: TapeLiveCall[] = [];
  hits = 0;

  constructor(entries: TapeEntry[], ignore: (name: string, args: string[]) => readonly string[] = () => []) {
    this.ignore = ignore;
    for (const e of entries) {
      if (!replayable(e)) continue;
      const key = e.t === "tool" ? toolKey(e.name, e.args) : this.commandKey(e.name, Array.isArray(e.args) ? (e.args as string[]) : []);
      const slot = this.answers.get("" + e.t + ":" + key) ?? { list: [], next: 0 };
      slot.list.push(e);
      this.answers.set("" + e.t + ":" + key, slot);
    }
  }

  private commandKey(name: string, args: string[]) {
    return commandKey(name, args, this.ignore(name, args));
  }

  private miss(t: "tool" | "command", name: string, args: unknown) {
    if (this.misses.length < 200) this.misses.push({ t, name, args, at: now() });
  }

  private take(t: "tool" | "command", key: string): TapeEntry | null {
    const slot = this.answers.get(t + ":" + key);
    if (!slot) return null;
    this.hits++;
    const e = slot.list[Math.min(slot.next, slot.list.length - 1)];
    slot.next++;
    return e;
  }

  tool(name: string, args: unknown): { text: string; isError: boolean } {
    const e = this.take("tool", toolKey(name, args));
    if (!e) {
      this.miss("tool", name, args);
      return { text: `${NO_DATA}：原来那次回答没有用这组参数调用过 ${name}，这次重答不会现查。按手头已有的材料回答，缺了什么就如实说明。`, isError: true };
    }
    return { text: e.text + (e.cut ? `\n（当时的返回共 ${e.cut} 字，录像只留了前 ${e.text.length} 字）` : ""), isError: !!e.isError };
  }

  recordedCommand(name: string, args: string[]): TapeCommandResult | null {
    const e = this.take("command", this.commandKey(name, args));
    return e && { stdout: e.text, stderr: (e.stderr ?? "") + (e.cut ? `[omem] 当时的输出更长，录像只留了前 ${e.text.length} 字。\n` : ""), code: e.code ?? 0, ...(e.files?.length ? { files: e.files } : {}) };
  }

  missedCommand(name: string, args: string[]): TapeCommandResult {
    this.miss("command", basename(name), args);
    return { stdout: "", stderr: `[omem] ${NO_DATA}：原来那次回答没有这样执行过 ${basename(name)}，这次重答不会真的执行。按手头已有的材料回答，缺了什么就如实说明。\n`, code: 1 };
  }

  command(name: string, args: string[]): TapeCommandResult {
    return this.recordedCommand(name, args) ?? this.missedCommand(name, args);
  }
}

/** Whether a re-run can be answered from this entry: an outside read whose result was kept. */
export function replayable(e: TapeEntry) {
  if (e.live || e.write) return false;
  // Rebuilt from events and cut: the end of an output is not the output.
  if (e.partial && e.cut) return false;
  return true;
}
/** An entry a re-run would need and cannot be answered from. */
export const unreplayable = (e: TapeEntry) => !e.live && !e.write && !replayable(e);
