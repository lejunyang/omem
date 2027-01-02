import { seqEvery, seqFilter, seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { HttpError, json, newId, now } from "../../core/util.ts";
import { requireReadable, sourceVisible } from "../../kernel/identity/visibility.ts";
import { itemAccess } from "../items/access.ts";
import { validateItemRefs } from "../items/work/evidence.ts";
import { findItem } from "../items/store.ts";
import { canWrite } from "../../core/users.ts";
import { anchorHolder } from "./links/cite-anchors.ts";
import { reindexFindings } from "./rows/findings.ts";
import { linesAsked } from "../shared/addresses/address.ts";

/**
 * 整理结果 (docs/v2/context/source-findings.md): what a few lines of one source said, written once by the
 * 整理 run that read them, so other runs read these instead of the whole batch again. Each one cites
 * its lines (`src:<id>#L起-L止`), checked when written; a reader sees one only when every cited
 * source is one they may see. The chat and thread come from the cited lines (lark_messages), never
 * from the model. A correction is a new row (`revises`), the old one marked superseded; marking one
 * wrong is a row with `retracted = 1`, so the chain keeps who said what and why.
 */

/** `definition`: what a data object is or how it is counted. Kept for rows recorded before 整理 nominated these itself (wiki/distill.ts nominate): RECORDED_KINDS leaves it out. */
export const FINDING_KINDS = ["progress", "decision", "deadline", "blocker", "result", "ask", "owner_reply", "info", "definition"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];
export const RECORDED_KINDS = FINDING_KINDS.filter(k => k !== "definition");
export const FINDING_KIND_LABELS: Record<FindingKind, string> = {
  progress: "进展", decision: "决定", deadline: "改期", blocker: "阻塞", result: "结果", ask: "有人要本人做或答", owner_reply: "本人回复 / 办了", info: "背景", definition: "数据口径",
};
export const PERSON_ROLES = ["driver", "asker", "decider", "helper"] as const;
export type PersonRole = (typeof PERSON_ROLES)[number];
export type FindingPerson = { id: string; name: string; role: PersonRole };

/** As the HTTP API and the tools give it (field names fixed by the API). */
export type Finding = {
  id: string; sourceId: string; chatId: string | null; threadId: string | null; kind: FindingKind;
  itemId: string | null; itemTitle: string | null; topic: string | null; summary: string; refs: string[];
  people: FindingPerson[]; createdAt: string; by: string; revises: string | null;
};
/** A finding with what only the revision chain shows. */
export type FindingRevision = Finding & { retracted: boolean; reason: string | null; supersededAt: string | null; supersededBy: string | null; runId: string | null };

type Row = {
  id: string; source_id: string; chat_id: string | null; thread_id: string | null; kind: string; item_id: string | null; topic: string | null;
  summary: string; refs: string; people: string; run_id: string | null; by: string; reason: string | null; retracted: number;
  revises: string | null; superseded_at: string | null; superseded_by: string | null; created_at: string; updated_at: string;
};

/**
 * Who wrote it: the run's profile or role, or `user:<id>` for a person (the owner, a member). `scope`:
 * the spaces its references may cite; `itemScope`: the spaces it may find items in, when wider (整理
 * finds the owner's items in every space they may read, agents/runner.ts itemDiscoverySpaces).
 */
export type Writer = { userId: string; runId: string | null; by: string; scope?: string[] | null; itemScope?: string[] | null };
export type SourceReaders = string | readonly string[];
export const readerIds = (readers: SourceReaders) => typeof readers === "string" ? [readers] : readers;

// ------------------------------------------------------------------ references

export type LineRef = { ref: string; sourceId: string; from: number; to: number };

const LINE_REF = /^src:([A-Za-z0-9_-]+)#L([1-9]\d*)(?:-L([1-9]\d*))?$/;
/** `src:<id>#L3-L5` (or `#L3`) as its parts; null for anything else. */
export function parseLineRef(ref: string): LineRef | null {
  const m = LINE_REF.exec(ref.trim());
  if (!m) return null;
  const from = Number(m[2]);
  const to = Number(m[3] ?? m[2]);
  return to < from ? null : { ref: `src:${m[1]}#L${from}-L${to}`, sourceId: m[1], from, to };
}

/**
 * The references of a finding or a profile fact, checked as the writer: at least one; every one a
 * line range of a source that exists, has those lines, lies in the writer's spaces (and the run's) and
 * that the writer may read (restricted sources, Feishu's own access check). Returns them normalized.
 */
export async function checkLineRefs(app: App, refs: string[], w: Pick<Writer, "userId" | "scope">): Promise<LineRef[]> {
  const parsed: LineRef[] = [];
  for (const r of refs) {
    const p = parseLineRef(r);
    if (!p) throw new HttpError(400, `引用要写成 src:<材料id>#L起-L止：${r}`);
    parsed.push(p);
  }
  if (!parsed.length) throw new HttpError(400, "至少要一条引用（src:<材料id>#L起-L止）");
  const unique = [...new Map(parsed.map((p) => [p.ref, p])).values()];
  await validateItemRefs(app, unique.map((p) => p.ref), w.userId, w.scope ?? null);
  for (const id of new Set(unique.map((p) => p.sourceId))) await requireReadable(app, w.userId, id);
  return unique;
}

/**
 * Whether a reader may see everything these references cite: each source exists, is not deleted, lies
 * in the run's scope (when given) and is visible to the reader now. A Feishu document whose access is
 * not known yet counts as not visible here (search shows it by title; a profile or finding does not).
 */
export async function refsVisible(app: App, readers: SourceReaders, refs: string[], scope: string[] | null = null, cache = new Map<string, boolean>()) {
  const users = readerIds(readers);
  if (!users.length) return false;
  for (const r of refs) {
    const id = /^src:([A-Za-z0-9_-]+)/.exec(r)?.[1];
    if (!id) return false;
    let ok = cache.get(id);
    if (ok === undefined) {
      const s = await one<{ space_id: string }>(app.db, "select space_id from sources where id = ? and deleted_at is null", id);
      ok = !!s && (!scope || scope.includes(s.space_id)) && await seqEvery(users, async user => await sourceVisible(app, user, id) === true);
      cache.set(id, ok);
    }
    if (!ok) return false;
  }
  return refs.length > 0;
}

/**
 * The chat and thread of a source's lines, from the captured messages on them: the chat of the
 * first one (else the chat a `lark:oc_…` source is), the thread when every message there is in the same one.
 */
export async function chatOfLines(app: App, sourceId: string, from: number, to: number): Promise<{ chatId: string | null; threadId: string | null }> {
  const rows = await all<{ chat_id: string; thread_id: string | null }>(app.db, "select chat_id, thread_id from lark_messages where source_id = ? and line between ? and ? order by line", sourceId, from, to);
  const uri = await one<{ uri: string; kind: string }>(app.db, "select uri, kind from sources where id = ?", sourceId);
  const chatId = rows[0]?.chat_id ?? (uri?.kind === "chat" ? /^lark:(oc_[\w-]+)/.exec(uri.uri)?.[1] ?? null : null);
  const threads = new Set(rows.map((r) => r.thread_id));
  const threadId = rows.length && threads.size === 1 ? [...threads][0] : null;
  return { chatId, threadId };
}

// ------------------------------------------------------------------ the people in one

/** Names of Feishu people by any of their ids (lark-cli open_id, the bot's, user_id), else as they signed their messages. */
export async function larkNames(app: App, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const list = JSON.stringify([...new Set(ids)]);
  for (const r of await all<{ cli_open_id: string | null; bot_open_id: string | null; user_id: string | null; name: string }>(app.db,
    "select cli_open_id, bot_open_id, user_id, name from lark_people where name != '' and (cli_open_id in (select value from json_each(?1)) or bot_open_id in (select value from json_each(?1)) or user_id in (select value from json_each(?1)))", list))
    for (const id of [r.cli_open_id, r.bot_open_id, r.user_id]) if (id && !out.has(id)) out.set(id, r.name);
  for (const r of await all<{ sender_id: string; name: string }>(app.db,
    "select sender_id, max(sender_name) name from lark_messages where sender_id in (select value from json_each(?)) and sender_name != '' group by sender_id", list))
    if (!out.has(r.sender_id)) out.set(r.sender_id, r.name);
  return out;
}

async function people(app: App, given: { id: string; name?: string; role: PersonRole }[]): Promise<FindingPerson[]> {
  const names = await larkNames(app, given.map((p) => p.id));
  const seen = new Set<string>();
  const out: FindingPerson[] = [];
  for (const p of given) {
    const id = p.id.trim();
    if (!id || seen.has(`${id}:${p.role}`)) continue;
    seen.add(`${id}:${p.role}`);
    out.push({ id, name: names.get(id) ?? p.name?.trim() ?? "", role: p.role });
  }
  return out;
}

// ------------------------------------------------------------------ writing

export type FindingInput = {
  kind: FindingKind;
  summary: string;
  refs: string[];
  itemId?: string | null;
  topic?: string | null;
  people?: { id: string; name?: string; role: PersonRole }[];
};

/** An item a finding may point at: one the writer may read, in the spaces the run may find items in. */
async function checkItem(app: App, itemId: string, w: Writer) {
  const item = await findItem(app, itemId);
  const spaces = w.itemScope !== undefined ? w.itemScope : w.scope;
  if (!item || !await itemAccess(app, w.userId, item, "read") || (spaces && !spaces.includes(item.spaceId))) throw new HttpError(404, `事项不存在或这次不能读：${itemId}`);
  return item;
}

async function insertRow(app: App, input: FindingInput, refs: LineRef[], w: Writer, extra: { revises?: string | null; reason?: string | null; retracted?: boolean } = {}) {
  const id = newId("sf");
  const first = refs[0];
  const { chatId, threadId } = await chatOfLines(app, first.sourceId, first.from, first.to);
  const at = now();
  await run(app.db, `insert into source_findings(id,source_id,chat_id,thread_id,kind,item_id,topic,summary,refs,people,run_id,"by",reason,retracted,revises,created_at,updated_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, first.sourceId, chatId, threadId, input.kind, input.itemId ?? null, input.topic?.trim() || null, input.summary.trim(),
    JSON.stringify(refs.map((r) => r.ref)), JSON.stringify(await people(app, input.people ?? [])), w.runId, w.by, extra.reason ?? null, extra.retracted ? 1 : 0, extra.revises ?? null, at, at);
  await anchorHolder(app, `sf:${id}`);
  await reindexFindings(app, id);
  return id;
}

/** Record one finding (references checked as the writer). Returns its id; the caller puts it on an item's timeline. */
export async function recordFinding(app: App, input: FindingInput, w: Writer): Promise<string> {
  if (!FINDING_KINDS.includes(input.kind)) throw new HttpError(400, `kind 不对：${input.kind}`);
  if (!input.summary.trim()) throw new HttpError(400, "summary 不能为空");
  const refs = await checkLineRefs(app, input.refs, w);
  if (input.itemId) await checkItem(app, input.itemId, w);
  return insertRow(app, input, refs, w);
}

async function rowOf(app: App, id: string) {
  return one<Row>(app.db, 'select * from source_findings where id = ?', id);
}

/** The finding as it stands, for one who may see it (404 otherwise, and for one already corrected or retracted). */
export async function currentFinding(app: App, id: string, userId: string, scope: string[] | null = null): Promise<Row> {
  const r = await rowOf(app, id);
  if (!r || !await refsVisible(app, userId, json<string[]>(r.refs, []), scope)) throw new HttpError(404, `没有整理结果 ${id}`);
  if (r.superseded_at) throw new HttpError(409, `整理结果 ${id} 已被 ${r.superseded_by ?? "新的一条"} 修订，改最新那条`);
  if (r.retracted) throw new HttpError(409, `整理结果 ${id} 已标为有误`);
  return r;
}

export type FindingPatch = { kind?: FindingKind; summary?: string; refs?: string[]; itemId?: string | null; topic?: string | null };

/**
 * A correction: a new row with the patch over the old one, the old one superseded. `retract`: the old
 * one was wrong altogether, recorded as a row that keeps its content and says why.
 */
export async function reviseFinding(app: App, id: string, change: { patch?: FindingPatch; retract?: boolean; reason: string }, w: Writer): Promise<string> {
  if (!change.reason.trim()) throw new HttpError(400, "要写依据（reason）");
  const old = await currentFinding(app, id, w.userId, w.scope ?? null);
  const p = change.patch ?? {};
  const input: FindingInput = {
    kind: (p.kind ?? old.kind) as FindingKind,
    summary: p.summary ?? old.summary,
    refs: p.refs ?? json<string[]>(old.refs, []),
    itemId: p.itemId === undefined ? old.item_id : p.itemId,
    topic: p.topic === undefined ? old.topic : p.topic,
    people: json<FindingPerson[]>(old.people, []),
  };
  if (!change.retract && p.kind === undefined && p.summary === undefined && p.refs === undefined && p.itemId === undefined && p.topic === undefined)
    throw new HttpError(400, "没有要改的：给 kind / summary / refs / item_id / topic，或标为误判");
  // Old references stay as they were cited; new ones are checked as the reviser.
  const refs = p.refs ? await checkLineRefs(app, p.refs, w) : json<string[]>(old.refs, []).map((r) => parseLineRef(r)!).filter(Boolean);
  if (!refs.length) throw new HttpError(400, "原来的引用已经读不出行号，修订时给 refs");
  if (p.itemId && p.itemId !== old.item_id) await checkItem(app, p.itemId, w);
  return tx(app.db, async () => {
    const fresh = await insertRow(app, input, refs, w, { revises: old.id, reason: change.reason.trim(), retracted: !!change.retract });
    const at = now();
    const done = await run(app.db, "update source_findings set superseded_at = ?, superseded_by = ?, updated_at = ? where id = ? and superseded_at is null", at, fresh, at, old.id);
    if (!Number(done.changes)) throw new HttpError(409, `整理结果 ${id} 刚被别人修订过，重读后再改`);
    await reindexFindings(app, old.id);
    return fresh;
  });
}

// ------------------------------------------------------------------ reading

/** An attached item's title and id have their own permissions, independent of the cited sources. */
export async function visibleFindingItem(app: App, id: string | null, readers: SourceReaders, scope?: string[] | null) {
  if (!id) return null;
  const users = readerIds(readers);
  const item = await findItem(app, id);
  if (!item || !users.length || (users.length > 1 && scope && !scope.includes(item.spaceId))) return null;
  return await seqEvery(users, user => itemAccess(app, user, item, "read")) ? item : null;
}

async function toFinding(app: App, r: Row, readers: SourceReaders, scope?: string[] | null): Promise<Finding> {
  const item = await visibleFindingItem(app, r.item_id, readers, scope);
  return {
    id: r.id, sourceId: r.source_id, chatId: r.chat_id, threadId: r.thread_id, kind: r.kind as FindingKind, itemId: item?.id ?? null, itemTitle: item?.title ?? null,
    topic: r.topic, summary: r.summary, refs: json<string[]>(r.refs, []), people: json<FindingPerson[]>(r.people, []),
    createdAt: r.created_at, by: r.by, revises: r.revises,
  };
}

export type FindingQuery = {
  item?: string; source?: string; chat?: string;
  /** Only those written before this time (ISO), for paging. */
  before?: string;
  /** Only those written since this time (ISO). */
  since?: string;
  limit?: number;
  /** The run's spaces, when narrower than the reader's. */
  scope?: string[] | null;
};

/** Findings as a reader may see them, newest first: current ones only (not corrected, not retracted). */
export async function listFindings(app: App, readers: SourceReaders, q: FindingQuery): Promise<Finding[]> {
  const limit = Math.min(Math.max(1, q.limit ?? 50), 200);
  const where = ["superseded_at is null", "retracted = 0", "not exists(select 1 from cite_anchors a where a.holder = 'sf:' || source_findings.id and a.origin='recalled' and a.state='changed')"];
  const params: (string | number)[] = [];
  if (q.item) { where.push("item_id = ?"); params.push(q.item); }
  if (q.source) { where.push("source_id = ?"); params.push(q.source); }
  if (q.chat) { where.push("chat_id = ?"); params.push(q.chat); }
  if (q.since) { where.push("created_at >= ?"); params.push(q.since); }
  if (q.item && !await visibleFindingItem(app, q.item, readers, q.scope)) return [];
  const cache = new Map<string, boolean>();
  const out: Finding[] = [];
  // Read in pages (rows hidden from this reader are skipped), by (created_at, id) so equal times are not lost.
  let cursor: { at: string; id: string } | null = q.before ? { at: q.before, id: "" } : null;
  const batch = limit * 2;
  for (let page = 0; out.length < limit && page < 20; page++) {
    const rows = await all<Row>(app.db, `select * from source_findings where ${where.join(" and ")}${cursor ? " and (created_at < ? or (created_at = ? and id < ?))" : ""} order by created_at desc, id desc limit ?`,
      ...params, ...(cursor ? [cursor.at, cursor.at, cursor.id] : []), batch);
    for (const r of rows) if (out.length < limit && await refsVisible(app, readers, json<string[]>(r.refs, []), q.scope ?? null, cache)) out.push(await toFinding(app, r, readers, q.scope));
    if (rows.length < batch) break;
    const last = rows[rows.length - 1];
    cursor = { at: last.created_at, id: last.id };
  }
  return out;
}

/** One finding and the chain it is in (older to newer), as far as the reader may see each. */
export async function findingChain(app: App, id: string, readers: SourceReaders, scope: string[] | null = null): Promise<FindingRevision[]> {
  let start = await rowOf(app, id);
  if (!start) return [];
  const seen = new Set<string>();
  while (start.revises && !seen.has(start.revises)) {
    seen.add(start.revises);
    const prev = await rowOf(app, start.revises);
    if (!prev) break;
    start = prev;
  }
  const chain: Row[] = [];
  for (let r: Row | undefined = start; r && chain.length < 50; r = r.superseded_by ? await rowOf(app, r.superseded_by) : undefined) chain.push(r);
  const cache = new Map<string, boolean>();
  return seqMap(await seqFilter(chain, (r) => refsVisible(app, readers, json<string[]>(r.refs, []), scope, cache)), async (r) => ({
    ...await toFinding(app, r, readers, scope), retracted: !!r.retracted, reason: r.reason, supersededAt: r.superseded_at, supersededBy: r.superseded_by, runId: r.run_id,
  }));
}

/**
 * A person marks a finding wrong (the web page's “这条整理有误”): one who sees it and may write the
 * space of its source. Recorded as a retraction by them; nothing is deleted.
 */
export async function retractFindingAs(app: App, id: string, userId: string, reason: string) {
  const r = await currentFinding(app, id, userId);
  const s = await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", r.source_id);
  if (!s || !await canWrite(app, userId, s.space_id)) throw new HttpError(403, "没有这份材料所在空间的写权限");
  return reviseFinding(app, id, { retract: true, reason }, { userId, runId: null, by: `user:${userId}` });
}

// ------------------------------------------------------------------ what a run has read

/**
 * A correction must come from reading the source again, not from the finding itself
 * (docs/v2/context/source-findings.md): the host checks that this run read the cited lines with read_source.
 * read_source notes each read on its run (`source-read` run events, agents/tools.ts); a `tool` event
 * of the agent's own that shows a read_source call with its arguments counts too. A call with no run
 * (`omem mcp` or `omem tool` on this machine) is remembered in this process for a while instead, so
 * one `omem mcp` session can read and then correct; a one-off `omem tool` cannot.
 */
export type ReadRange = { sourceId: string; from: number; to: number };
const LOCAL_READS_MS = 2 * 3600_000;
const localReads = new Map<string, (ReadRange & { at: number })[]>();

export function noteLocalRead(userId: string, r: ReadRange) {
  const list = (localReads.get(userId) ?? []).filter((x) => Date.now() - x.at < LOCAL_READS_MS).slice(-500);
  list.push({ ...r, at: Date.now() });
  localReads.set(userId, list);
}

function readArgs(input: unknown): ReadRange | null {
  let a = input;
  if (typeof a === "string") a = json<unknown>(a, null);
  if (!a || typeof a !== "object") return null;
  const o = a as Record<string, unknown>;
  if (o.tool === "read_source" && o.args && typeof o.args === "object") return readArgs(o.args);
  const source = typeof o.source === "string" ? o.source.replace(/^src:/, "").replace(/#.*$/, "") : null;
  if (!source) return null;
  const { from = 1, to = from + 399 } = linesAsked({ source: String(o.source), from: o.from, to: o.to });
  return { sourceId: source, from, to: Math.min(to, from + 399) };
}

/** What this run (or, with no run, this person in this process) has read with read_source. */
export async function readsOf(app: App, runId: string | null, userId: string): Promise<ReadRange[]> {
  if (!runId) return (localReads.get(userId) ?? []).filter((x) => Date.now() - x.at < LOCAL_READS_MS);
  const out: ReadRange[] = [];
  for (const e of await all<{ type: string; data: string }>(app.db, "select type, data from run_events where run_id = ? and type in ('source-read','tool') and instr(data, ?) > 0 order by seq", runId, "source")) {
    const d = json<Record<string, unknown>>(e.data, {});
    if (e.type === "source-read") {
      if (typeof d.source === "string" && typeof d.from === "number" && typeof d.to === "number") out.push({ sourceId: d.source, from: d.from, to: d.to });
      continue;
    }
    const title = String(d.title ?? "");
    if (!/read_source|omem_call/.test(title) || d.status === "failed") continue;
    const r = readArgs(d.input);
    if (r && (/read_source/.test(title) || (d.input && typeof d.input === "object" && (d.input as { tool?: unknown }).tool === "read_source"))) out.push(r);
  }
  return out;
}

/** Whether some read covers part of these lines. */
export function wasRead(reads: ReadRange[], ref: LineRef) {
  return reads.some((r) => r.sourceId === ref.sourceId && r.from <= ref.to && r.to >= ref.from);
}

/**
 * The check before a correction: `cited` (the old finding's or fact's references) at least one read
 * in this run, `added` (new references) every one read.
 */
export async function requireReadBefore(app: App, runId: string | null, userId: string, cited: string[], added: string[] = []) {
  const reads = await readsOf(app, runId, userId);
  const old = cited.map(parseLineRef).filter((r): r is LineRef => !!r);
  const how = runId ? "这次运行里" : "这个会话里（没有运行的一次性 omem tool 调用改不了，在网页上标有误）";
  if (old.length && !old.some((r) => wasRead(reads, r))) throw new HttpError(409, `先用 read_source 读材料再改：${how}还没读过 ${old.map((r) => r.ref).join("、")} 的任何一处`);
  const unread = added.map(parseLineRef).filter((r): r is LineRef => !!r && !wasRead(reads, r));
  if (unread.length) throw new HttpError(409, `新的引用要先用 read_source 读过：${unread.map((r) => r.ref).join("、")}`);
}
