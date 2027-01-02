import { seqEvery, seqFilter, seqMap } from "../../../core/seq.ts";
import { can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { runSubjects } from "../../../kernel/identity/run-subjects.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { isToolOwner } from "../../../kernel/identity/tools.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx, withinTx } from "../../../core/db.ts";
import { HttpError, json, newId, now, sha256, truncate } from "../../../core/util.ts";
import { canonicalSourceId } from "../../../context/sources/links/duplicates.ts";
import { sourceText } from "../../../context/sources/store.ts";
import { gatePaths } from "../../../kernel/agent/commands/command-gate.ts";
import { questionOf, signalOf, SIGNAL_LABEL } from "../replay.ts";
import { exampleReader, exampleRun, type HistoryRow } from "../study-user.ts";
import { TIME_CUT_KINDS, visibleLines } from "../replay-view.ts";
import { toolList } from "../../../agents/tools.ts";
import { addressOf, linesAsked } from "../../../context/shared/addresses/address.ts";
import { citedPages } from "./page-refs.ts";
import { pageAsOf, readPage } from "../../../context/wiki/store.ts";
import { answerMessageIds, caseQuestions, originalTurn, resolveCaseRun, type CaseRange, type EvalTurn, type Original } from "./turns.ts";
import { FrozenPack, type FrozenMemory, type FrozenPage, type FrozenSource } from "./frozen.ts";
import { parseTape, readTape, replayable, sweepTapes, tapeFromEvents, unreplayable, type TapeEntry } from "./tape.ts";
import { privatelyHeld } from "../../../kernel/identity/visibility/private.ts";

/**
 * The evaluation set's cases (docs/v2/loops/evals.md): a question the owner asked the assistant, kept with
 * what a later re-run cannot get back by itself.
 *
 * A case is one row (eval_cases: the question, the conversation before it, the reference answer and
 * rubric, where it came from) and one folder, `<home>/evals/<case id>/`:
 * - `case.json`: the row as a file (what an export starts from);
 * - `sources/<id>.json`, `memories.json`, `pages/<n>.json`: the evidence — what the original answer
 *   cited (the question's standard evidence) and what the run read, as they were when collected;
 * - `tape.jsonl`: every tool call and guarded command of the original run (evals/tape.ts).
 *
 * A re-run reads today's library as of the question's time. The folder only supplies what that
 * cannot: outside reads are answered from the tape, and a piece of evidence that is gone or was
 * rewritten is read from its frozen copy. Before each evaluation `caseHealth` says how the case
 * stands: stable, standing on frozen copies, or drifted (not scored).
 */

export type RubricPoint = { id: number; text: string };
type Evidence = { kind: "source" | "memory" | "page"; id: string; space: string };
export type Materials = {
  /** Recheck saved copies against the live permissions before showing any part of a member's case. */
  access?: Evidence[];
  /** Where the recording came from: the run's own (`recorded`), rebuilt from its events (`events`), or nothing was left. */
  tape: "recorded" | "events" | "none";
  calls: { live: number; outside: number; commands: number; writes: number; lost: number };
  sources: number;
  memories: number;
  pages: number;
  /** The standard evidence: what the original answer cited. */
  gold: { sources: { id: string; ranges: [number, number][] }[]; memories: string[]; pages: string[] };
};
export type EvalCase = {
  id: string;
  kind: string;
  status: "active" | "stale" | "retired" | "deleted";
  userId: string;
  spaceId: string;
  title: string;
  question: string;
  context: string;
  asOf: string;
  baseRunId: string | null;
  replayId: string | null;
  evolutionId: string | null;
  original: Original;
  turns: EvalTurn[];
  reference: string;
  referenceFrom: string | null;
  rubric: RubricPoint[];
  tags: string[];
  addedBy: "owner" | "assistant";
  signal: string | null;
  complete: boolean;
  missing: string[];
  materials: Materials;
  driftStreak: number;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
};

type Row = {
  id: string; kind: string; status: string; user_id: string; space_id: string; title: string; question: string; context: string; as_of: string;
  base_run_id: string | null; replay_id: string | null; evolution_id: string | null; original: string; turns: string; reference: string; reference_from: string | null;
  rubric: string; tags: string; added_by: string; signal: string | null; complete: number; missing: string; materials: string; drift_streak: number; pinned: number;
  created_at: string; updated_at: string;
};
const EMPTY: Materials = { tape: "none", calls: { live: 0, outside: 0, commands: 0, writes: 0, lost: 0 }, sources: 0, memories: 0, pages: 0, gold: { sources: [], memories: [], pages: [] } };
const toCase = (r: Row): EvalCase => ({
  id: r.id, kind: r.kind, status: r.status as EvalCase["status"], userId: r.user_id, spaceId: r.space_id, title: r.title, question: r.question, context: r.context, asOf: r.as_of,
  baseRunId: r.base_run_id, replayId: r.replay_id, evolutionId: r.evolution_id, original: json<EvalCase["original"]>(r.original, { answer: "" }), reference: r.reference, referenceFrom: r.reference_from, turns: json<EvalTurn[]>(r.turns, []),
  rubric: json<RubricPoint[]>(r.rubric, []), tags: json<string[]>(r.tags, []), addedBy: r.added_by === "assistant" ? "assistant" : "owner", signal: r.signal, complete: !!r.complete,
  missing: json<string[]>(r.missing, []), materials: { ...EMPTY, ...json<Partial<Materials>>(r.materials, {}) }, driftStreak: r.drift_streak, pinned: !!r.pinned, createdAt: r.created_at, updatedAt: r.updated_at,
});

/** A source kept whole up to this many characters; a longer one keeps the lines around what was cited or read. */
const WHOLE_MAX = 300_000;
const WINDOW_LINES = 80;
/** Sources frozen for one case: all it cited, then the ones it read until this many. */
const MAX_SOURCES = 40;
const MAX_CHARS = 6_000_000;
/** Drifted this many evaluations in a row: the case leaves the default set (the owner can pin it). */
export const STALE_AFTER = 3;
/** What the assistant collects by itself: a few a night, and no more than this many kept. */
export const NIGHTLY_MAX = 3;
export const AUTO_KEEP = 150;

export const evalsDir = (app: App) => join(app.home, "evals");
export const caseDir = (app: App, id: string) => {
  if (!/^ec[0-9a-z]{6,40}$/.test(id)) throw new HttpError(400, `不是评测题的 id：${id}`);
  return join(evalsDir(app), id);
};
const writeJson = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value, null, 1), { mode: 0o600 });

// ------------------------------------------------------------------ what the original run cited and read

type Ranges = Map<string, [number, number][]>;
const addRange = (m: Ranges, id: string, from?: number, to?: number) => {
  const list = m.get(id) ?? [];
  if (from && from > 0) list.push([from, Math.max(from, to ?? from)]);
  m.set(id, list);
};

/** The references of an answer: sources with their line ranges, memories, Wiki pages. */
export async function citedIn(app: App, answer: string, spaceId: string) {
  const sources: Ranges = new Map();
  const memories = new Set<string>();
  const pages = citedPages(answer, spaceId);
  for (const m of answer.matchAll(/src:([\w-]+)(?:#L(\d+)(?:-L?(\d+))?)?/g)) addRange(sources, await canonicalSourceId(app, m[1]), m[2] ? Number(m[2]) : undefined, m[3] ? Number(m[3]) : undefined);
  for (const m of answer.matchAll(/mem:(m[0-9a-z]{8,})/g)) memories.add(m[1]);
  return { sources, memories, pages };
}

/** What the recorded calls read: sources (with the lines asked for), memories, pages. */
async function readIn(app: App, tape: TapeEntry[], spaceId: string) {
  const sources: Ranges = new Map();
  const memories = new Set<string>();
  const pages = new Set<string>();
  for (const e of tape) {
    if (e.t !== "tool" || !e.args || typeof e.args !== "object") continue;
    const a = e.args as Record<string, unknown>;
    if (e.name === "read_source" && typeof a.source === "string") {
      const ref = a.source.replace(/^src:/, "").replace(/#.*$/, "");
      if (ref.startsWith("mem:")) memories.add(ref.slice(4));
      else if (!ref.startsWith("msg:")) {
        const { from = 1, to = from + 399 } = linesAsked({ source: a.source, from: a.from, to: a.to });
        addRange(sources, await canonicalSourceId(app, ref), from, to);
      }
    }
    if (e.name === "recall") for (const m of e.text.matchAll(/mem:(m[0-9a-z]{8,})/g)) memories.add(m[1]);
    if (e.name === "read_page" && !e.isError && typeof a.page === "string") {
      const from = typeof a.from_page === "string" ? a.from_page : undefined;
      if (from || a.page.startsWith("omem:") || /^\.\.?\//.test(a.page)) {
        const target = addressOf(a.page, from ? { space: typeof a.space === "string" ? a.space : spaceId, slug: from } : undefined);
        if (target?.kind === "wiki" && (!a.space || a.space === target.space)) pages.add(`${target.space}/${target.path}`);
        continue;
      }
      const slug = a.page.replace(/^wiki:/, "");
      const sp = typeof a.space === "string" ? a.space : slug.includes("/") && await one(app.db, "select 1 from spaces where id = ?", slug.split("/")[0]) ? slug.split("/")[0] : spaceId;
      pages.add(`${sp}/${typeof a.space !== "string" && slug.startsWith(sp + "/") ? slug.slice(sp.length + 1) : slug}`);
    }
  }
  return { sources, memories, pages };
}

async function freezeSource(app: App, id: string, ranges: [number, number][], role: "cited" | "read", asOf: string, citedAt: string, cuts: string[], hideMessages?: ReadonlySet<string>): Promise<FrozenSource | string> {
  const row = await one<{ id: string; space_id: string; kind: string; uri: string; title: string; hash: string; captured_at: string; updated_at: string; deleted_at: string | null }>(
    app.db, "select id, space_id, kind, uri, title, hash, captured_at, updated_at, deleted_at from sources where id = ?", id);
  if (!row) return `引用的材料 ${id} 已经找不到了，没有冻结到`;
  if (row.deleted_at) return `材料《${row.title || row.uri}》已经移除，没有冻结到`;
  // A case keeps its own copy, for whoever keeps the evaluation set: nothing 仅私下 goes into one.
  if ((await privatelyHeld(app, "source", [id])).size) return `引用的材料 ${id} 设成了仅私下，没有冻结`;
  const body = await sourceText(app, id);
  let lines = body.split("\n");
  let hiddenLines: FrozenSource["hiddenLines"];
  if (TIME_CUT_KINDS.has(row.kind)) {
    // A chat or conversation keeps what had been said by the question's time.
    const vis = await visibleLines(app, { asOf, hideMessages }, id, body);
    const last = vis.lastIndexOf(true);
    if (cuts.length) hiddenLines = Object.fromEntries(await seqMap(cuts, async (at) => {
      const flags = at === asOf ? vis : await visibleLines(app, { asOf: at, hideMessages }, id, body);
      const ranges: [number, number][] = [];
      for (let i = 0; i <= last; i++) {
        if (flags[i] && vis[i]) continue;
        const prev = ranges.at(-1);
        if (prev?.[1] === i) prev[1] = i + 1;
        else ranges.push([i + 1, i + 1]);
      }
      return [at, ranges];
    }));
    lines = lines.slice(0, last + 1).map((l, i) => (vis[i] ? l : ""));
  }
  const text = lines.join("\n");
  const merged = mergeRanges(ranges, lines.length);
  let segments: FrozenSource["segments"];
  let whole = true;
  if (text.length <= WHOLE_MAX) segments = [{ from: 1, text }];
  else {
    whole = false;
    const windows = mergeRanges((merged.length ? merged : [[1, 200] as [number, number]]).map(([a, b]) => [Math.max(1, a - WINDOW_LINES), Math.min(lines.length, b + WINDOW_LINES)]), lines.length);
    segments = windows.map(([a, b]) => ({ from: a, text: lines.slice(a - 1, b).join("\n") }));
  }
  return {
    id, spaceId: row.space_id, uri: row.uri, title: row.title, kind: row.kind, hash: row.hash, updatedAt: row.updated_at, capturedAt: row.captured_at, lines: lines.length, role, ranges: merged, segments, whole,
    ...(hiddenLines ? { hiddenLines } : {}),
    ...(!TIME_CUT_KINDS.has(row.kind) && row.updated_at > citedAt ? { changedBeforeFreeze: true } : {}),
  };
}

function mergeRanges(ranges: [number, number][], max: number): [number, number][] {
  const sorted = ranges.map(([a, b]) => [Math.max(1, a), Math.min(max, Math.max(a, b))] as [number, number]).filter(([a]) => a <= max).sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}

async function freezePage(app: App, id: string, role: "cited" | "read", asOf: string): Promise<FrozenPage | string> {
  const [spaceId, ...rest] = id.split("/");
  try {
    const p = await readPage(app, spaceId, rest.join("/"));
    if (p.meta.visibility === "private") return `引用的页面 ${id} 设成了仅私下，没有冻结`;
    const row = await one<{ hash: string; updated_at: string }>(app.db, "select hash, updated_at from pages where id = ?", p.id);
    const updatedAt = row?.updated_at ?? p.updatedAt;
    // Rewritten after the question (often from this very conversation): freeze the version it had then.
    const then = updatedAt > asOf ? await pageAsOf(app, spaceId, p.slug, asOf) : null;
    if (then) return { id: p.id, spaceId, slug: p.slug, title: String(then.meta.title ?? p.slug), summary: String(then.meta.summary ?? ""), body: then.body, hash: `git:${then.hash}`, updatedAt: then.at, role };
    return { id: p.id, spaceId, slug: p.slug, title: String(p.meta.title ?? p.slug), summary: String(p.meta.summary ?? ""), body: p.body, hash: row?.hash ?? sha256(p.body), updatedAt, role, ...(updatedAt > asOf ? { changedBeforeFreeze: true } : {}) };
  } catch {
    return `Wiki 页面 ${id} 已经不在了，没有冻结到`;
  }
}

/** The names the command gate guards on this machine (the wrappers it wrote). */
function guardedNames(app: App): Set<string> {
  try { return new Set(readdirSync(gatePaths(app.home).guarded).map((n) => n.replace(/\.(cmd|bat|exe)$/i, ""))); } catch { return new Set(); }
}

// ------------------------------------------------------------------ collecting

export type CollectInput = CaseRange & { spaces?: string[] | null; by: "owner" | "assistant"; userId: string; reference?: string; rubric?: string[]; tags?: string[]; replayId?: string; evolutionId?: string; signal?: string };

export class CaseAlreadyCollected extends HttpError {
  readonly caseId: string;
  constructor(caseId: string) {
    super(409, `这次问答已经在评测集里了（${caseId}）`);
    this.caseId = caseId;
  }
}

export async function collectCase(app: App, runId: string, input: CollectInput): Promise<EvalCase> {
  return judgeOriginal(app, await saveCase(app, runId, input));
}

/** Save the original turns, evidence and recordings before asking the judge. */
async function saveCase(app: App, runId: string, input: CollectInput): Promise<EvalCase> {
  const userId = input.userId, member = !isToolOwner(userId);
  await requirePerm(app, userId, "improve.cases.edit");
  if (member && (input.replayId || input.evolutionId)) throw new HttpError(403, "个人题库不能关联实例复盘");
  const inScope = (id: string) => !input.spaces || input.spaces.includes(id);
  const { anchor, questions } = await caseQuestions(app, runId, input, userId);
  if (questions.some(turn => !inScope(turn.spaceId))) throw new HttpError(403, "原问答超出本次范围");
  const q = questions[0];
  const turns = await seqMap(questions, (turn) => originalTurn(app, turn));
  const session = turns.length > 1;
  const kind = session ? "session" : "ask";
  const baseRunId = turns.some((t) => t.runId === anchor.run.id) ? anchor.run.id : q.run.id;
  const selectedIds = JSON.stringify(turns.map((t) => t.runId));
  const checkDuplicate = async () => {
    const dup = await one<{ id: string }>(app.db, `select c.id from eval_cases c where c.user_id = ? and (c.status != 'deleted' or ? = 'assistant') and (
      (c.kind = 'session' and exists (select 1 from json_each(c.turns) t where json_extract(t.value, '$.runId') in (select value from json_each(?))))
      or (c.kind = 'ask' and ? = 'ask' and c.base_run_id = ?)
      or (c.status = 'deleted' and c.base_run_id in (select value from json_each(?)))) order by c.kind = 'session' desc limit 1`,
      userId, input.by, selectedIds, kind, baseRunId, selectedIds);
    if (dup) throw new CaseAlreadyCollected(dup.id);
  };
  await checkDuplicate();

  const missing: string[] = [];
  const writes = new Map(toolList().map((t) => [t.name, !!t.write]));
  let tapeFrom: Materials["tape"] = "none";
  const tape: TapeEntry[] = [];
  const evidence = () => ({ sources: new Map() as Ranges, memories: new Set<string>(), pages: new Set<string>() });
  const cited = evidence(), read = evidence();
  const firstCited = new Map<string, string>();
  const merge = (dest: typeof cited, part: typeof cited, asOf?: string) => {
    for (const [id, ranges] of part.sources) dest.sources.set(id, [...(dest.sources.get(id) ?? []), ...ranges]);
    for (const id of part.memories) dest.memories.add(id);
    for (const id of part.pages) dest.pages.add(id);
    if (asOf) for (const id of [...part.sources.keys(), ...part.pages]) if (!firstCited.has(id)) firstCited.set(id, asOf);
  };
  const guarded = guardedNames(app);
  for (const [i, turn] of questions.entries()) {
    const id = turn.run.id;
    if (member) {
      // A personal exercise needs the cited material. It never inherits command output,
      // tool recordings, or the instance's ability to replay another person's calls.
      merge(cited, await citedIn(app, turn.answer, turn.spaceId), turn.asOf);
      delete turns[i].original.said;
      delete turns[i].original.emoji;
      continue;
    }
    const recorded = readTape(app, id);
    const entries = recorded ?? await tapeFromEvents(app, id, guarded, (name) => writes.get(name));
    if (!recorded && entries.length) tapeFrom = "events";
    else if (recorded && tapeFrom === "none") tapeFrom = "recorded";
    tape.push(...(session ? entries.map((e) => ({ ...e, turn: i + 1 })) : entries));
    const lost = entries.filter(unreplayable);
    if (lost.length) {
      const names = [...new Set(lost.map((e) => e.name))].slice(0, 6).join("、");
      const reason = recorded ? `有 ${lost.length} 次外部查询的返回太长，录像没留全（${names}）` : `这次问答早于工具录像，有 ${lost.length} 次外部查询只剩运行记录里的结尾，重跑时查不回来（${names}）`;
      missing.push(session ? `第 ${i + 1} 轮：${reason}` : reason);
    }
    merge(cited, await citedIn(app, turn.answer, turn.spaceId), turn.asOf);
    merge(read, await readIn(app, entries, turn.spaceId));
    for (const m of await all<{ memory_id: string }>(app.db, "select distinct memory_id from memory_recalls where run_id = ?", id)) read.memories.add(m.memory_id);
  }
  const lastAsOf = turns.at(-1)!.asOf;
  const cuts = session ? [...new Set(turns.map((t) => t.asOf))] : [];
  const hideMessages = session ? await answerMessageIds(app, turns.map((t) => t.runId)) : undefined;

  const sources: FrozenSource[] = [];
  let chars = 0;
  const take = async (id: string, ranges: [number, number][], role: "cited" | "read") => {
    if (sources.some((s) => s.id === id)) return;
    if (sources.length >= MAX_SOURCES || chars > MAX_CHARS) {
      if (role === "cited") missing.push(`引用的材料太多，${id} 没有冻结`);
      return;
    }
    if (member) {
      const src = await one<{ space_id: string }>(app.db, "select space_id from sources where id=? and deleted_at is null", id);
      if (!src || !inScope(src.space_id) || !await availableEvidence(app, userId, { kind: "source", id, space: src.space_id })) {
        if (role === "cited") missing.push("有引用的材料不在可读范围内，没有冻结");
        return;
      }
    }
    const f = await freezeSource(app, id, ranges, role, lastAsOf, firstCited.get(id) ?? lastAsOf, cuts, hideMessages);
    if (typeof f === "string") {
      // A source the run read and then did not use is not worth a note.
      if (role === "cited") missing.push(f);
      return;
    }
    if (f.capturedAt > lastAsOf) return;
    if (f.changedBeforeFreeze && role === "cited") missing.push(`材料《${f.title || f.uri}》在提问之后改过，冻结的是现在的版本，不一定是当时看到的`);
    chars += f.segments.reduce((n, s) => n + s.text.length, 0);
    sources.push(f);
  };
  for (const [id, ranges] of cited.sources) await take(id, [...ranges, ...(read.sources.get(id) ?? [])], "cited");
  for (const [id, ranges] of [...read.sources].reverse()) await take(id, ranges, "read");

  const memories: FrozenMemory[] = [];
  const memIds = [...new Set([...cited.memories, ...read.memories])];
  if (memIds.length)
    for (const m of await all<{ id: string; space_id: string; kind: string; subject: string | null; content: string; created_at: string }>(app.db, "select id, space_id, kind, subject, content, created_at from memories where visibility <> 'private' and id in (select value from json_each(?))", JSON.stringify(memIds))) {
      if (m.created_at > lastAsOf || member && (!inScope(m.space_id) || !await can(app, userId, "memories.view", m.space_id))) continue;
      memories.push({ id: m.id, spaceId: m.space_id, kind: m.kind, subject: m.subject ?? "", content: m.content.replace(/\n（撤回原因：[\s\S]*$/, ""), createdAt: m.created_at, role: cited.memories.has(m.id) ? "cited" : "read" });
    }
  for (const id of cited.memories) if (!memories.some((m) => m.id === id)) missing.push(`引用的记忆 ${id} 已经找不到了`);

  const pages: FrozenPage[] = [];
  for (const id of new Set([...cited.pages, ...read.pages])) {
    const role = cited.pages.has(id) ? "cited" : "read";
    const spaceId = id.split("/")[0];
    if (member && (!inScope(spaceId) || !await can(app, userId, "wiki.view", spaceId))) {
      if (role === "cited") missing.push("有引用的知识页不在可读范围内，没有冻结");
      continue;
    }
    const f = await freezePage(app, id, role, firstCited.get(id) ?? lastAsOf);
    if (typeof f === "string") {
      if (role === "cited" && await one(app.db, "select 1 from spaces where id = ?", id.split("/")[0])) missing.push(f);
      continue;
    }
    if (f.changedBeforeFreeze) missing.push(`Wiki 页面「${f.title}」在提问之后改过，冻结的是现在的版本`);
    if (!pages.some((p) => p.id === f.id)) pages.push(f);
  }

  const materials: Materials = {
    ...(member && { access: [
      ...sources.map(s => ({ kind: "source" as const, id: s.id, space: s.spaceId })),
      ...memories.map(m => ({ kind: "memory" as const, id: m.id, space: m.spaceId })),
      ...pages.map(p => ({ kind: "page" as const, id: p.id, space: p.spaceId })),
    ] }),
    tape: tapeFrom,
    calls: {
      live: tape.filter((e) => e.live).length,
      outside: tape.filter((e) => e.t === "tool" && !e.live && !e.write).length,
      commands: tape.filter((e) => e.t === "command").length,
      writes: tape.filter((e) => e.write).length,
      lost: tape.filter(unreplayable).length,
    },
    sources: sources.length, memories: memories.length, pages: pages.length,
    gold: {
      sources: sources.filter((s) => s.role === "cited").map((s) => ({ id: s.id, ranges: mergeRanges(cited.sources.get(s.id) ?? [], s.lines) })),
      memories: memories.filter((m) => m.role === "cited").map((m) => m.id),
      pages: pages.filter((p) => p.role === "cited").map((p) => p.id),
    },
  };

  const id = newId("ec");
  const at = now();
  const rubric = (input.rubric ?? []).map((t) => t.trim()).filter(Boolean).map((text, i) => ({ id: i + 1, text }));
  const reference = (input.reference ?? "").trim();
  const original = turns.at(-1)!.original;
  const dir = caseDir(app, id);
  try {
    await tx(app.db, async () => {
      await checkDuplicate();
      mkdirSync(join(dir, "sources"), { recursive: true, mode: 0o700 });
      mkdirSync(join(dir, "pages"), { recursive: true, mode: 0o700 });
      for (const s of sources) writeJson(join(dir, "sources", `${s.id}.json`), s);
      pages.forEach((p, i) => writeJson(join(dir, "pages", `${i + 1}.json`), p));
      writeJson(join(dir, "memories.json"), memories);
      writeFileSync(join(dir, "tape.jsonl"), tape.map((e) => JSON.stringify(e)).join("\n") + (tape.length ? "\n" : ""), { mode: 0o600 });
      await run(app.db,
        `insert into eval_cases(id, kind, status, user_id, space_id, title, question, context, as_of, base_run_id, replay_id, evolution_id, original, turns, reference, reference_from, rubric, tags, added_by, signal, complete, missing, materials, created_at, updated_at)
         values(?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, kind, userId, q.spaceId, truncate(q.question.replace(/\s+/g, " "), 80), q.question, q.context, q.asOf, baseRunId, input.replayId ?? null, input.evolutionId ?? null, JSON.stringify(original), JSON.stringify(turns), reference, reference ? "owner" : null,
        JSON.stringify(rubric), JSON.stringify(cleanTags(input.tags)), input.by, input.signal ?? null, missing.length ? 0 : 1, JSON.stringify(missing), JSON.stringify(materials), at, at,
      );
      writeJson(join(dir, "case.json"), await getCase(app, id, userId));
    });
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return getCase(app, id, userId);
}

const cleanTags = (tags?: string[]) => [...new Set((tags ?? []).map((t) => t.trim().replace(/\s+/g, " ").slice(0, 30)).filter(Boolean))].slice(0, 12);

// ------------------------------------------------------------------ reading and editing

async function availableEvidence(app: App, userId: string, ref: Evidence) {
  const { id, space } = ref;
  if ((await privatelyHeld(app, ref.kind, [id])).size) return false;
  if (ref.kind === "source") return await can(app, userId, "sources.view", space) && await sourceVisible(app, userId, id) === true &&
    !!await one(app.db, "select 1 from sources where id=? and space_id=? and deleted_at is null", id, space);
  if (ref.kind === "page") return await can(app, userId, "wiki.view", space) &&
    !!await one(app.db, "select 1 from pages where id=? and space_id=?", id, space);
  return await can(app, userId, "memories.view", space) && !!await one(app.db, "select 1 from memories where id=? and space_id=?", id, space);
}

async function visibleCase(app: App, c: EvalCase) {
  if (isToolOwner(c.userId)) return true;
  if (!c.materials.access || !await can(app, c.userId, "improve.cases.edit") || !await can(app, c.userId, "space.read", c.spaceId)) return false;
  for (const id of new Set([c.baseRunId, ...c.turns.map(t => t.runId)])) {
    if (!id) return false;
    try {
      await exampleRun(app, id, c.userId);
      if ((await runSubjects(app, id)).identityId !== c.userId) return false;
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return false;
      throw e;
    }
  }
  return seqEvery(c.materials.access, ref => availableEvidence(app, c.userId, ref));
}

export async function getCase(app: App, id: string, userId: string): Promise<EvalCase> {
  const r = await one<Row>(app.db, "select * from eval_cases where id = ? and user_id = ?", id, userId);
  if (!r || r.status === "deleted" || !await visibleCase(app, toCase(r))) throw new HttpError(404, `没有这道评测题：${id}`);
  return toCase(r);
}

export type CaseFilter = { userId: string; status?: "active" | "stale" | "retired" | "all"; tag?: string; q?: string; runId?: string; addedBy?: "owner" | "assistant"; limit?: number };
const containsRun = "(base_run_id = ? or exists (select 1 from json_each(eval_cases.turns) t where json_extract(t.value, '$.runId') = ?))";
export const removedCaseFor = (app: App, user: string, runId: string) =>
  one(app.db, `select 1 from eval_cases where user_id=? and status='deleted' and ${containsRun} limit 1`, user, runId, runId);

export async function listCases(app: App, f: CaseFilter): Promise<EvalCase[]> {
  const where = ["user_id = ?", "status != 'deleted'"];
  const params: (string | number)[] = [f.userId];
  if (f.status && f.status !== "all") {
    where.push("status = ?");
    params.push(f.status);
  }
  if (f.addedBy) {
    where.push("added_by = ?");
    params.push(f.addedBy);
  }
  if (f.tag) {
    where.push("exists (select 1 from json_each(eval_cases.tags) where value = ?)");
    params.push(f.tag);
  }
  if (f.runId) {
    const userId = f.userId;
    let id = f.runId;
    try { id = (await resolveCaseRun(app, id, userId)).id; } catch (e) { if (!(e instanceof HttpError && e.status === 404)) throw e; }
    where.push(containsRun);
    params.push(id, id);
  }
  if (f.q?.trim()) {
    where.push("(question like ? or title like ? or reference like ?)");
    const like = `%${f.q.trim().replace(/[%_]/g, " ")}%`;
    params.push(like, like, like);
  }
  const rows = (await all<Row>(app.db, `select * from eval_cases where ${where.join(" and ")} order by created_at desc limit ?`, ...params, Math.min(f.limit ?? 2000, 5000))).map(toCase);
  return isToolOwner(f.userId) ? rows : seqFilter(rows, c => visibleCase(app, c));
}

/** The cases an evaluation runs when nothing else is said: active ones (stale ones only when pinned). */
export async function defaultSet(app: App, userId: string) {
  const cases = (await all<Row>(app.db, "select * from eval_cases where user_id = ? and kind <> 'knowledge' and (status = 'active' or (status = 'stale' and pinned = 1)) order by created_at", userId)).map(toCase);
  return isToolOwner(userId) ? cases : seqFilter(cases, c => visibleCase(app, c));
}

/** `default`, `all`, `tag:<标签>`, or case ids separated by commas. */
export async function resolveSet(app: App, spec: string | string[], userId: string): Promise<EvalCase[]> {
  if (Array.isArray(spec)) return seqMap(new Set(spec), async id => {
    const c = await getCase(app, id, userId);
    if (c.kind === "knowledge") throw new HttpError(409, "知识候选只用于独立检索评测，请先核实预期");
    return c;
  });
  const s = spec.trim();
  if (!s || s === "default") return defaultSet(app, userId);
  if (s === "all") return (await listCases(app, { userId, status: "all" })).filter((c) => c.status !== "retired" && c.kind !== "knowledge").reverse();
  if (s.startsWith("tag:")) return (await defaultSet(app, userId)).filter((c) => c.tags.includes(s.slice(4).trim()));
  return resolveSet(app, s.split(/[,\s]+/).filter(Boolean), userId);
}

export type CasePatch = { reference?: string; rubric?: string[]; tags?: string[]; pinned?: boolean; status?: "active" };
export async function updateCase(app: App, id: string, patch: CasePatch, userId: string): Promise<EvalCase> {
  const c = await getCase(app, id, userId);
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  const reference = patch.reference?.trim();
  if (reference !== undefined && reference !== c.reference) {
    const { resolvedAt: _old, ...original } = c.original;
    sets.push("reference = ?", "reference_from = ?", "original = ?");
    params.push(reference, reference ? "owner" : null, JSON.stringify(original));
  }
  if (patch.rubric !== undefined) {
    sets.push("rubric = ?");
    params.push(JSON.stringify(patch.rubric.map((t) => t.trim()).filter(Boolean).slice(0, 20).map((text, i) => ({ id: i + 1, text }))));
  }
  if (patch.tags !== undefined) {
    sets.push("tags = ?");
    params.push(JSON.stringify(cleanTags(patch.tags)));
  }
  if (patch.pinned !== undefined) {
    sets.push("pinned = ?");
    params.push(patch.pinned ? 1 : 0);
  }
  // Putting a stale or retired case back: it counts again from zero.
  if (patch.status === "active" && c.status !== "active") {
    if (c.status === "retired" && !existsSync(join(caseDir(app, id), "tape.jsonl"))) throw new HttpError(400, "这道题淘汰时冻结的材料已经清掉了，放不回来；可以从原来那次问答重新收");
    sets.push("status = 'active'", "drift_streak = 0");
  }
  if (sets.length) await run(app.db, `update eval_cases set ${sets.join(", ")}, updated_at = ? where id = ?`, ...params, now(), id);
  const next = await getCase(app, id, userId);
  if (sets.length) writeCaseFile(app, next);
  return patch.reference !== undefined ? judgeOriginal(app, next) : next;
}

function writeCaseFile(app: App, c: EvalCase) {
  try { writeJson(join(caseDir(app, c.id), "case.json"), c); } catch {}
}

async function judgeOriginal(app: App, c: EvalCase): Promise<EvalCase> {
  if (!isToolOwner(c.userId) || c.kind !== "session" || !c.reference || c.original.resolvedAt !== undefined) return c;
  const { originalResolution } = await import("./run.ts");
  const resolvedAt = await originalResolution(app, c);
  if (resolvedAt === undefined) return getCase(app, c.id, c.userId);
  // A second edit may have replaced the reference while the judge was running.
  await run(app.db, `update eval_cases set original = ?, updated_at = ? where id = ? and reference = ? and status != 'deleted' and json_type(original, '$.resolvedAt') is null`,
    JSON.stringify({ ...c.original, resolvedAt }), now(), c.id, c.reference);
  const next = await getCase(app, c.id, c.userId);
  writeCaseFile(app, next);
  return next;
}

/** Removes a case: its frozen files go, the row stays (as deleted) so earlier results still name it. */
export async function deleteCase(app: App, id: string, userId: string) {
  await requirePerm(app, userId, "improve.cases.edit");
  const { forgetLabels } = await import("./knowledge/expectations.ts");
  await withinTx(app.db, async () => {
    const result = await run(app.db, "update eval_cases set status = 'deleted', updated_at = ? where id = ? and user_id = ? and status != 'deleted'", now(), id, userId);
    if (!result.changes) throw new HttpError(404, "没有这道评测题");
    await forgetLabels(app, userId, id);
    await run(app.db, "update eval_leads set state='dismissed',question='',gap='',note='',updated_at=? where user_id=? and case_id=?", now(), userId, id);
  });
  rmSync(caseDir(app, id), { recursive: true, force: true });
}

/** A case's frozen files: the evidence pack and the recording. */
export function loadFrozen(app: App, id: string): { pack: FrozenPack; tape: TapeEntry[] } {
  const dir = caseDir(app, id);
  const read = <T>(file: string, fallback: T): T => {
    try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return fallback; }
  };
  const list = (sub: string) => {
    try { return readdirSync(join(dir, sub)).filter((f) => f.endsWith(".json")).sort(); } catch { return []; }
  };
  const sources = list("sources").map((f) => read<FrozenSource | null>(join(dir, "sources", f), null)).filter((s): s is FrozenSource => !!s?.id);
  const pages = list("pages").map((f) => read<FrozenPage | null>(join(dir, "pages", f), null)).filter((p): p is FrozenPage => !!p?.id);
  const memories = read<FrozenMemory[]>(join(dir, "memories.json"), []);
  let tape: TapeEntry[] = [];
  try { tape = parseTape(readFileSync(join(dir, "tape.jsonl"), "utf8")); } catch {}
  return { pack: new FrozenPack({ sources, memories, pages }), tape };
}

/** What the page shows of a case's frozen material: each piece with how it stands today, each call with whether a re-run can be answered from it. */
export async function caseMaterials(app: App, id: string, userId: string) {
  const c = await getCase(app, id, userId);
  const { pack, tape } = loadFrozen(app, id);
  return {
    case: c,
    health: await caseHealth(app, c, pack, tape),
    sources: await seqMap([...pack.sources.values()], async (s) => ({ id: s.id, title: s.title || s.uri, uri: s.uri, kind: s.kind, role: s.role, lines: s.lines, whole: s.whole, ranges: s.ranges, updatedAt: s.updatedAt, changedBeforeFreeze: !!s.changedBeforeFreeze, standing: await pack.sourceStanding(app, s.id), chars: s.segments.reduce((n, x) => n + x.text.length, 0) })),
    memories: await seqMap([...pack.memories.values()], async (m) => ({ id: m.id, kind: m.kind, subject: m.subject, content: truncate(m.content, 300), role: m.role, standing: await pack.memoryStanding(app, m.id) })),
    pages: await seqMap([...pack.pages.values()], async (p) => ({ id: p.id, title: p.title, role: p.role, updatedAt: p.updatedAt, changedBeforeFreeze: !!p.changedBeforeFreeze, standing: await pack.pageStanding(app, p.id) })),
    calls: tape.map((e) => ({ at: e.at, turn: e.turn, t: e.t, name: e.name, args: truncate(e.t === "command" ? (Array.isArray(e.args) ? (e.args as string[]).join(" ") : "") : JSON.stringify(e.args ?? {}), 400), size: e.cut ?? e.text.length, preview: truncate(e.text, 300), how: e.write ? "write" : e.live ? "live" : replayable(e) ? "replay" : "lost", ...(e.isError || (e.code ?? 0) !== 0 ? { failed: true } : {}) })),
  };
}

/** One frozen piece in full, for the page: a source's kept lines, a page's body, or what a recorded call returned. */
export async function frozenPiece(app: App, id: string, kind: "source" | "page" | "call", ref: string, userId: string): Promise<{ title: string; text: string; note: string }> {
  await getCase(app, id, userId);
  const { pack, tape } = loadFrozen(app, id);
  if (kind === "source") {
    const s = pack.sources.get(ref);
    if (!s) throw new HttpError(404, "这道题没有冻结这份材料");
    const text = s.segments.map((seg) => (s.whole ? seg.text : `（第 ${seg.from} 行起）\n${seg.text}`)).join("\n\n……\n\n");
    return { title: s.title || s.uri, text, note: s.whole ? `全文 ${s.lines} 行` : `只留了引用和读过的段落（材料共 ${s.lines} 行）` };
  }
  if (kind === "page") {
    const p = pack.pages.get(ref);
    if (!p) throw new HttpError(404, "这道题没有冻结这个页面");
    return { title: p.title, text: p.body, note: `更新于 ${p.updatedAt.slice(0, 10)}` };
  }
  const e = tape[Number(ref)];
  if (!e || !/^\d+$/.test(ref)) throw new HttpError(404, "没有这次调用");
  const args = e.t === "command" ? (Array.isArray(e.args) ? (e.args as string[]).join(" ") : "") : JSON.stringify(e.args ?? {}, null, 1);
  return { title: e.t === "command" ? `${e.name} ${truncate(args, 80)}` : e.name, text: `${e.t === "command" ? `$ ${e.name} ${args}` : args}\n\n${e.text}${e.stderr ? `\n\n（错误输出）\n${e.stderr}` : ""}`, note: e.cut ? `当时的返回共 ${e.cut} 字，这里留了前 ${e.text.length} 字` : e.t === "command" ? `退出码 ${e.code ?? 0}` : "" };
}

// ------------------------------------------------------------------ how a case stands today

export type Health = { health: "stable" | "frozen" | "drifted"; notes: string[] };

/**
 * Before an evaluation: can this case still be answered on the same footing as when it was asked?
 * `stable`: its standard evidence is in the library as it was frozen and its outside calls are all
 * recorded. `frozen`: some evidence is gone or was rewritten and the frozen copy stands in. `drifted`:
 * evidence is gone with no copy, or outside calls the answer relied on cannot be answered — the
 * case is not scored this time.
 */
export async function caseHealth(app: App, c: EvalCase, pack: FrozenPack, tape: TapeEntry[]): Promise<Health> {
  const notes: string[] = [];
  let frozen = false;
  let drifted = false;
  const name = (id: string) => pack.sources.get(id)?.title || pack.sources.get(id)?.uri || id;
  for (const g of c.materials.gold.sources) {
    const st = await pack.sourceStanding(app, g.id);
    if (st === "frozen") {
      frozen = true;
      notes.push(`材料《${name(g.id)}》在收题后改过或已移除，用冻结的副本`);
    } else if (st === "gone") {
      drifted = true;
      notes.push(`材料《${name(g.id)}》已经不在了，也没有冻结到`);
    }
  }
  for (const id of c.materials.gold.pages) {
    const st = await pack.pageStanding(app, id);
    if (st === "frozen") {
      frozen = true;
      notes.push(`Wiki 页面「${pack.pages.get(id)?.title ?? id}」在收题后改过，用冻结的副本`);
    } else if (st === "gone") {
      drifted = true;
      notes.push(`Wiki 页面 ${id} 已经不在了，也没有冻结到`);
    }
  }
  for (const id of c.materials.gold.memories) {
    const st = await pack.memoryStanding(app, id);
    if (st === "frozen") {
      frozen = true;
      notes.push(`引用的一条记忆已经不在库里，用冻结的副本`);
    } else if (st === "gone") {
      drifted = true;
      notes.push(`引用的一条记忆已经不在了，也没有冻结到`);
    }
  }
  const lost = tape.filter(unreplayable).length;
  if (lost) {
    drifted = true;
    notes.push(`有 ${lost} 次外部查询当时没有录全，重跑时查不回来`);
  }
  if (c.materials.tape === "none" && !c.materials.gold.sources.length && !c.materials.gold.memories.length && !c.materials.gold.pages.length && c.original.answer.trim()) notes.push("原回答没有引用，也没有留下工具记录：只能比回答本身");
  return { health: drifted ? "drifted" : frozen ? "frozen" : "stable", notes };
}

/** After an evaluation: a case that drifted again counts up, and leaves the default set at STALE_AFTER unless pinned. */
export async function noteHealth(app: App, c: EvalCase, health: Health["health"]) {
  if (health !== "drifted") {
    if (c.driftStreak) await run(app.db, "update eval_cases set drift_streak = 0 where id = ?", c.id);
    return;
  }
  const streak = c.driftStreak + 1;
  await run(app.db, "update eval_cases set drift_streak = ?, status = case when ? >= ? and pinned = 0 and status = 'active' then 'stale' else status end, updated_at = ? where id = ?", streak, streak, STALE_AFTER, now(), c.id);
}

// ------------------------------------------------------------------ the assistant's own picks

/**
 * Every night: the questions of the last days the owner corrected or reacted badly to (the signals
 * the nightly replay picks by) are collected as cases marked “助手挑的” — at most NIGHTLY_MAX a
 * night. Nothing is asked: the owner deletes or edits them on the page. When more than AUTO_KEEP of
 * them are kept, the oldest the owner never touched (no reference, no rubric, not pinned) are
 * retired and their files removed. Old recordings are swept on the way.
 */
export async function collectNightly(app: App, opts: { now?: Date; max?: number } = {}) {
  const since = new Date((opts.now ?? new Date()).getTime() - app.config.replay.days * 86400_000).toISOString();
  const userId = (await hostAccount(app)).userId;
  const { collecting, collectLeads } = await import("./knowledge/leads.ts");
  if (!await collecting(app)) return { at: now(), added: [] as string[], retired: 0, swept: 0 };
  const added = await collectLeads(app, userId, since, opts.now ?? new Date(), opts.max ?? NIGHTLY_MAX);
  const rows = await all<HistoryRow>(
    app.db,
    `select id, kind, user_id, beneficiary_id, space_id, status, input, output, ai, error, created_at, started_at, finished_at from runs
      where kind = 'ask' and status = 'done' and quiet = 0 and created_at > ? and coalesce(user_id, 'owner') = 'owner'
        and id not in (select run_id from eval_leads)
        and id not in (select base_run_id from eval_cases where base_run_id is not null)
        and id not in (select json_extract(t.value, '$.runId') from eval_cases c, json_each(c.turns) t where c.kind in ('session','knowledge'))
      order by created_at desc limit 300`,
    since,
  );
  const picked: { runId: string; signal: "negative" | "correction" }[] = [];
  const readable = await exampleReader(app, userId);
  for (const r of rows) {
    if (!await readable(r)) continue;
    const q = await questionOf(app, r, userId);
    if (!q || !q.answer.trim()) continue;
    const signal = await signalOf(app, q, null);
    if (signal === "negative" || signal === "correction") picked.push({ runId: r.id, signal });
  }
  // Negative reactions first, then corrections; the newest of each.
  picked.sort((a, b) => (a.signal === b.signal ? 0 : a.signal === "negative" ? -1 : 1));
  for (const p of picked) {
    if (added.length >= (opts.max ?? NIGHTLY_MAX)) break;
    try { added.push(await saveCase(app, p.runId, { userId, by: "assistant", signal: p.signal, tags: [SIGNAL_LABEL[p.signal]] })); }
    catch (e) { if (!(e instanceof CaseAlreadyCollected)) console.warn(`[omem] 评测集：没能收进 ${p.runId}：${(e as Error).message}`); }
  }
  const extra = await all<{ id: string }>(
    app.db,
    `select id from eval_cases where user_id=? and added_by = 'assistant' and kind <> 'knowledge' and status in ('active', 'stale') and pinned = 0 and reference = '' and rubric = '[]'
      order by created_at desc limit -1 offset ?`,
    userId, AUTO_KEEP,
  );
  for (const e of extra) {
    await run(app.db, "update eval_cases set status = 'retired', updated_at = ? where id = ?", now(), e.id);
    rmSync(caseDir(app, e.id), { recursive: true, force: true });
  }
  const swept = sweepTapes(app);
  const result = { at: now(), added: added.map((c) => c.id), retired: extra.length, swept };
  await run(app.db, "insert into kv(key, value) values('eval_collect_last', ?) on conflict(key) do update set value = excluded.value", JSON.stringify(result));
  return result;
}

export async function collectStatus(app: App) {
  return json<{ at: string; added: string[]; retired: number; swept: number } | null>((await one<{ value: string }>(app.db, "select value from kv where key = 'eval_collect_last'"))?.value, null);
}
