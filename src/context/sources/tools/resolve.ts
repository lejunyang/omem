import type { ToolContext } from "../../../kernel/tools/context.ts";
import { one, all } from "../../../core/db.ts";
import { seqEvery, seqFilter, seqMap } from "../../../core/seq.ts";
import { HttpError, json } from "../../../core/util.ts";
import { recordReadMessages } from "../../../kernel/base/message-origins.ts";
import { citeText, anchorsOf, citedPassage } from "../links/cite-anchors.ts";
import { INLINE_REF } from "../links/inline.ts";
import { canReadConversation, scopeFor } from "../../../core/users.ts";
import { canRead, space, runThread } from "../../../kernel/tools/scope.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { readableSourceQuery, requireReadable, sourceReadable } from "../../../kernel/identity/visibility.ts";
import { hiddenPrivateFor } from "../../../kernel/identity/visibility/readers.ts";
import { readerAccess, readerSeesLines } from "../../../kernel/identity/chat-readers.ts";
import { readerOf } from "../../../kernel/tools/turn.ts";
import { inAnsweredChat } from "../../items/work/evidence.ts";
import { can, resourceSpace, spacePredicate } from "../../../kernel/identity/permissions.ts";
import { canonicalSourceId } from "../links/duplicates.ts";
import { readProcess } from "../../search/read-process.ts";
import { type ReadRange, noteLocalRead, refsVisible, visibleFindingItem } from "../findings.ts";
import { flagNote, sourceFlags } from "../guard.ts";
import { addRunEvent } from "../../../kernel/agent/run/runs.ts";
import { mergePassages } from "../../../kernel/agent/runs/events.ts";
import { getEntry } from "../shared/entries.ts";
import { readEntry, resolveEntry, type EntryView } from "../shared/access.ts";
import { ENTRY_REVOKED, ORIGINAL_GONE } from "../shared/cites.ts";
import { requireContextOpen, requireOpenClass } from "../../../kernel/modules/context-classes.ts";
import type { App } from "../../../core/app.ts";

export async function renderMessageSource(ctx: ToolContext, id: string): Promise<string> {
  const m = await one<{ id: string; conversation_id: string; role: string; text: string; created_at: string; meta: string; space_id: string }>(ctx.app.db,
    "select m.*, c.space_id from messages m join conversations c on c.id=m.conversation_id where m.id=?", id);
  if (!m) throw new HttpError(404, `找不到消息 ${id}`);
  await recordReadMessages(ctx.app, ctx.runId, m.space_id, [{ meta: JSON.parse(m.meta) }]);
  const text = await visibleRefText(ctx, m.text);
  return `消息 ${m.id} · ${m.role === "user" ? "本人" : "助理"} · ${m.created_at} · 会话 ${m.conversation_id}\n引用格式：[文字](msg:${m.id})\n\n${m.role === "assistant" ? await citeText(ctx.app, `msg:${m.id}`, text) : text}`;
}

export async function renderMemorySource(ctx: ToolContext, id: string): Promise<string> {
  const r = await one<{ id: string; space_id: string; kind: string; subject: string | null; content: string; status: string; source_refs: string | null; created_at: string }>(
    ctx.app.db,
    "select id, space_id, kind, subject, content, status, source_refs, created_at from memories where id = ?",
    id,
  );
  if (!r) throw new HttpError(404, `记忆不存在：${id}`);
  const refs = r.source_refs ? JSON.parse(r.source_refs) as string[] : [];
  const visible = await visibleRefBatch(ctx, [r.subject ?? "", r.content], refs);
  return citeText(ctx.app, `mem:${r.id}`, `记忆 ${r.id} · ${r.space_id}:${r.kind}${r.subject ? ` · ${visible.text(r.subject)}` : ""} · ${r.status} · ${r.created_at.slice(0, 10)}\n来源：${visible.refs(refs).join("、") || "（无）"}\n引用格式：[文字](mem:${r.id})\n\n${visible.text(r.content)}`);
}

/** Check each reference once across the prose and source lists of this response. Never reuse across calls. */
export async function visibleRefBatch(ctx: ToolContext, texts: string[], refs: string[]) {
  if (readersFor(ctx).length === 1) return { text: (input: string) => input, refs: (input: string[]) => input };
  const unique = new Set(refs);
  for (const text of texts) for (const m of text.matchAll(INLINE_REF)) unique.add(m[1] ?? m[2]);
  const visible = new Set(await visibleRefs(ctx, [...unique]));
  return {
    text: (input: string) => input.replace(INLINE_REF, (link, target, bare) => visible.has(target ?? bare) ? link : "（引用不可见）"),
    refs: (input: string[]) => input.filter(ref => visible.has(ref)),
  };
}

/** Keep the prose of a shared record without advertising links the readers cannot follow. */
export async function visibleRefText(ctx: ToolContext, text: string): Promise<string> {
  return (await visibleRefBatch(ctx, [text], [])).text(text);
}

/** Check links in the whole listing together. Only the current text uses each record's citation anchors. */
export async function renderCitedRows(ctx: ToolContext, rows: { holder: string; text: string; history?: string }[], heading = "") {
  const visible = await visibleRefBatch(ctx, [heading, ...rows.flatMap(row => [row.text, row.history ?? ""])], []);
  const lines = await seqMap(rows, async row => await citeText(ctx.app, row.holder, visible.text(row.text)) + visible.text(row.history ?? ""));
  if (heading) lines.unshift(visible.text(heading));
  return lines.join("\n");
}

/** A visible memory or annotation can point to other material the two readers do not share. */
export async function visibleRefs(ctx: ToolContext, refs: string[]): Promise<string[]> {
  const readers = readersFor(ctx);
  if (readers.length === 1) return refs;
  const cache = new Map<string, boolean>();
  return seqFilter(refs, async ref => {
    const m = /^(src|mem|msg):([\w-]+)(?:#L\d+(?:-L?\d+)?)?$/.exec(ref);
    if (!m) return !/^(src|mem|msg):/.test(ref);
    try {
      if (m[1] === "src") {
        const entry = await resolveEntryRef(ctx, ref);
        if (entry && (entry.state !== "active" || entry.access !== true)) return false;
        if (entry) {
          await requireOpenSource(ctx.app, entry.originalId);
          return true;
        }
        const id = await canonicalSourceId(ctx.app, m[2]);
        if (!await refsVisible(ctx.app, readers, [`src:${id}`], ctx.spaces, cache)) return false;
        await requireOpenSource(ctx.app, id);
        return true;
      }
      if (m[1] === "msg" && m[2].startsWith("om_")) await requireOpenSource(ctx.app, (await larkMessageSource(ctx, m[2])).id);
      else await resolveSource(ctx, ref);
      return true;
    } catch (error) {
      if (error instanceof HttpError) return false;
      throw error;
    }
  });
}

/** read_source `as_cited`: the passage a material cited, as it was then (sources/cite-anchors.ts), even when the source is gone. */
export async function asCitedText(ctx: ToolContext, holder: string, source: string, from?: number, to?: number) {
  await requireOpenHolder(ctx, holder.trim());
  const readers = readersFor(ctx);
  const rows = await anchorsOf(ctx.app, holder.trim(), source, from, to);
  if (!rows.length) throw new HttpError(404, `${holder} 引用 ${source}${from ? ` 第 ${from}${to && to !== from ? `-${to}` : ""} 行` : ""} 的地方没有记录（聊天类材料和不带行号的引用不记；早于引用锚的材料也没有）`);
  const readable = await scopeFor(ctx.app, ctx.userId, ctx.spaces);
  const out: string[] = [];
  for (const r of rows) {
    const live = await one<{ space_id: string }>(ctx.app.db, "select space_id from sources where id = ?", r.source_id);
    const sp = live?.space_id ?? r.space_id;
    if (!sp || !await canRead(ctx, sp) || (readable && !readable.includes(sp))) throw new HttpError(404, `材料不存在：${source}`);
    // A tombstone keeps the original's restrictions. After a purge only its former space is known.
    if (!live && readers.length > 1) throw new HttpError(404, `材料不存在：${source}`);
    if (live) await requireReadable(ctx.app, readers, r.source_id);
    await requireOpenSource(ctx.app, r.source_id);
    const passage = await citedPassage(ctx.app, r);
    const state = r.state === "same" ? "没变" : r.state === "moved" ? `这一段挪到了第 ${r.cur_start}-${r.cur_end} 行` : r.state === "changed" ? "材料已改，现在找不到这一段" : "材料已删";
    const from_ = r.version ? `来自 ${r.version}` : passage !== null ? "存下的原文" : "";
    const body = passage === null ? "（没有存下引用时的内容：这类材料只记了段落的哈希。看现在的内容用 read_source，不带 as_cited）"
      : passage.split("\n").map((l, i) => `${String(r.line_start + i).padStart(5)}│${l}`).join("\n");
    out.push(`材料 ${r.source_id} 第 ${r.line_start}-${r.line_end} 行，${holder} 引用时的内容${from_ ? `（${from_}${r.truncated ? "，只存了开头 8 KB" : ""}）` : ""}\n现在：${state}\n\n${body}`);
  }
  return out.join("\n\n---\n\n");
}

export async function larkMessageSource(ctx: ToolContext, messageId: string, requested?: string) {
  const target = requested ? await space(ctx, requested) : null;
  const scope = ctx.spaces && JSON.stringify(ctx.spaces);
  const rows = await all<{ id: string; line: number }>(ctx.app.db, `
    with copies as (
      select source_id, line from lark_message_lines where message_id=?
      union all select m.source_id, m.line from lark_messages m where m.message_id=? and m.source_id is not null and m.line is not null
        and not exists(select 1 from lark_message_lines l where l.source_id=m.source_id and l.message_id=m.message_id)
    )
    select s.id, c.line from copies c join sources s on s.id=c.source_id
    where s.kind='chat' and s.deleted_at is null and c.line > 0
      and (? is null or s.space_id=?) and (? is null or s.space_id in (select value from json_each(?)))
    order by s.space_id=? desc, s.updated_at desc, s.id limit 32`, messageId, messageId, target, target, scope, scope, ctx.spaceId);
  const readers = readersFor(ctx);
  for (const row of rows) if (await sourceReadable(ctx.app, readers, row.id)) return row;
  // A group of theirs filed where they cannot read (auth/chat-readers.ts): the line, if it is one they may see.
  const reader = !target ? readerOf(ctx) : null;
  if (reader) {
    const theirs = await all<{ id: string; line: number }>(ctx.app.db, `
      select source_id id, line from lark_message_lines where message_id=? and line > 0
      union select source_id, line from lark_messages where message_id=? and source_id is not null and line > 0`, messageId, messageId);
    for (const row of theirs) {
      const access = await readerAccess(ctx.app, reader, row.id);
      if (access && readerSeesLines(access, row.line)) return row;
    }
  }
  throw new HttpError(404, "没找到这条飞书消息的可读聊天材料。确认消息已采集，或用 search 搜已采集的聊天正文。");
}

const studyIds: Record<string, string> = { t: "试验", d: "方向", f: "发现" };

export const studyIdLabel = (ref: string) => studyIds[/^s([tdf])[a-z0-9]{9}[0-9a-f]{10}$/.exec(ref)?.[1] ?? ""];

export function evidencePath(value: string) {
  return !/[:\r\n]/.test(value.replace(/^[A-Za-z]:[\\/]/, "")) &&
    (/^(?:[.~]?[\\/]|\$OMEM_ARTIFACTS\b|[A-Za-z]:[\\/])/.test(value) || /^[^\s]+[\\/][^\s]+$/.test(value) || /^[^\s]+\.[a-z0-9]{1,8}$/i.test(value));
}

export const cloudPathHint = "这是你那边沙箱里的文件，宿主读不到。把要交的正文放进对应交结果工具的 evidence_text 参数。";

export function checkEvidencePaths(ctx: ToolContext, refs: string[]) {
  if (ctx.via === "cloud-http" && refs.some(evidencePath)) throw new HttpError(400, cloudPathHint);
}

/**
 * A source a shared tool reads or writes by id or path, refused when it belongs to a closed subclass (a data
 * definition, a case, a chat… src/kernel/modules/context-classes.ts), and a memory when memories are off:
 * naming it explicitly does not get round the closing.
 */
export async function resolveSource(ctx: ToolContext, ref: string, spaceId?: string | null) {
  const id = await findSource(ctx, ref, spaceId);
  if (id.startsWith("__mem__:")) requireContextOpen("memory", `读记忆 ${id.replace(/^__mem__:/, "mem:")}`);
  else if (id.startsWith("__msg__:")) requireContextOpen("chats", `读会话消息 ${id.replace(/^__msg__:/, "msg:")}`);
  else if (!id.startsWith("__")) await requireOpenSource(ctx.app, id);
  return id;
}

/** Refused when the source belongs to a closed subclass; one that is not there is left to the caller. */
export async function requireOpenSource(app: App, id: string) {
  const s = await one<{ kind: string; uri: string }>(app.db, "select kind, uri from sources where id = ?", id);
  if (s) requireOpenClass("sources", s, `经共用工具读写这份材料（src:${id}）`);
}

/** read_source as_cited: the citing record (a memory, a page, an item's timeline entry) of a closed kind is not read through either. */
async function requireOpenHolder(ctx: ToolContext, holder: string) {
  const { app } = ctx, readers = readersFor(ctx);
  const i = holder.indexOf(":"), kind = holder.slice(0, i), id = holder.slice(i + 1);
  const what = `按 ${holder} 的引用读`;
  const joint = readers.length > 1;
  const denied = () => new HttpError(404, `引用记录不存在：${holder}`);
  if (joint && (kind === "msg" || kind === "mem")) {
    await resolveSource(ctx, holder);
    return;
  }
  if (kind === "mem") requireContextOpen("memory", what);
  else if (kind === "page") {
    requireContextOpen("pages", what);
    const page = await one<{ kind: string; slug: string; space_id: string }>(app.db, "select kind, slug, space_id from pages where id = ?", id);
    if (joint && (!page || !await canRead(ctx, page.space_id) || (await hiddenPrivateFor(app, readers, "page", [id])).size
      || !await seqEvery(readers, user => can(app, user, "wiki.view", page.space_id)))) throw denied();
    if (page) requireOpenClass("pages", page, what);
  } else if (kind === "item-event") {
    const item = await one<{ id: string; kind: string }>(app.db, "select i.id, i.kind from item_events e join items i on i.id = e.item_id where e.sync_key = ?", id);
    if (joint && (!item || !await visibleFindingItem(app, item.id, readers, ctx.spaces))) throw denied();
    if (item) requireOpenClass("items", item, what);
  } else if (joint && (kind === "sf" || kind === "pf")) {
    const row = kind === "sf"
      ? await one<{ refs: string }>(app.db, "select refs from source_findings where id=?", id)
      : await one<{ refs: string }>(app.db, "select refs from profile_facts where id=?", id);
    if (!row || !await refsVisible(app, readers, json<string[]>(row.refs, []), ctx.spaces)) throw denied();
  } else if (joint && kind === "design") {
    const spaceId = await resourceSpace(app, "design", id.slice(0, id.lastIndexOf("@")));
    if (!spaceId || !await canRead(ctx, spaceId) || !await seqEvery(readers, user => can(app, user, "designs.view", spaceId))) throw denied();
  } else if (joint && kind === "finding") {
    const review = await one<{ code_run_id: string; space_id: string }>(app.db,
      "select v.code_run_id, r.space_id from review_findings f join reviews v on v.id=f.review_id join runs r on r.id=v.code_run_id where f.sync_key=?", id);
    if (!review || !review.space_id || !await canRead(ctx, review.space_id)
      || !await seqEvery(readers, user => can(app, user, "code.review.view", { kind: "run", id: review.code_run_id }))) throw denied();
  }
}

async function findSource(ctx: ToolContext, ref: string, spaceId?: string | null) {
  const clean = ref.replace(/^src:/, "").replace(/#.*$/, "");
  const scope = ctx.spaces;
  const readers = readersFor(ctx);
  // Conversation messages and memories are first-class sources for the agent (refs msg:/mem:).
  if (/^msg:?/.test(clean)) {
    const id = clean.replace(/^msg:/, "");
    const row = await one<{ conversation_id: string }>(ctx.app.db, "select conversation_id from messages where id = ?", id);
    if (!row) throw new HttpError(404, `找不到消息 ${id}；它可能还没被采集。用 read_conversation 读它所在的会话，或检查 id 是否写对`);
    const c = await one<{ space_id: string; user_id: string }>(ctx.app.db, "select space_id,user_id from conversations where id = ?", row.conversation_id);
    const answering = readers.length === 1 && await inAnsweredChat(ctx.app, await runThread(ctx), row.conversation_id);
    if (!answering && (!c || !await seqEvery(readers, async user =>
      await canReadConversation(ctx.app, user, c) && await can(ctx.app, user, "conversations.view")))) throw new HttpError(404, "消息不存在");
    if (!answering && scope && c && !scope.includes(c.space_id)) throw new HttpError(403, `本次运行不能访问该消息所在空间 ${c.space_id}`);
    return `__msg__:${id}`;
  }
  if (/^mem:?/.test(clean)) {
    const id = clean.replace(/^mem:/, "");
    const row = await one<{ id: string; space_id: string; status: string }>(ctx.app.db, "select id, space_id, status from memories where id = ?", id);
    if (!row || (await hiddenPrivateFor(ctx.app, readers, "memory", [id])).size) throw new HttpError(404, `记忆不存在：${id}`);
    if ((scope && !scope.includes(row.space_id)) || !await seqEvery(readers, user => can(ctx.app, user, "memories.view", row.space_id))) throw new HttpError(403, `本次运行不能访问空间 ${row.space_id} 的记忆`);
    return `__mem__:${id}`;
  }
  const byId = await one<{ id: string; space_id: string }>(ctx.app.db, "select id, space_id from sources where id = ?", await canonicalSourceId(ctx.app, clean));
  if (byId && await canRead(ctx, byId.space_id)) return byId.id;
  const reader = readerOf(ctx);
  if (byId && reader && await readerAccess(ctx.app, reader, byId.id)) return byId.id;
  // 解析别名和群成员入口之后，编号仍不可用就停下。它不能再匹配另一份同名文件或触发全库后缀扫描。
  if (byId || /^se?[a-z0-9]{9}[0-9a-f]{10}$/.test(clean))
    throw new HttpError(404, "找不到材料。请核对编号和本次可读空间，或用 search(scope=\"sources\") 找可读的原文。");
  const sid = spaceId ? await space(ctx, spaceId) : null;
  type Candidate = { id: string; space_id: string; uri: string };
  // Ambiguity errors include paths. Exclude hidden candidates before choosing the first five.
  const allowed = readers.length > 1 ? await readableSourceQuery(ctx.app, readers) : null;
  const places = spacePredicate(sid ? [sid] : scope);
  const filter = `and ${places.sql} and deleted_at is null${allowed ? ` and exists (${allowed.sql} and sources.id=c.id)` : ""}`;
  const params = [...places.params, ...(allowed?.params ?? [])];
  // Exact addresses use sources_uri; only the unindexed suffix lookup needs a separate process.
  const exact = (await all<Candidate>(
    ctx.app.db,
    `select id, space_id, uri from sources c where uri = ? ${filter} order by length(uri) limit 5`,
    clean,
    ...params,
  )).filter((r) => !scope || scope.includes(r.space_id));
  if (exact.length) return exact[0].id;
  const rows = (await readProcess(ctx.app).request<Candidate[]>({
    op: "sql", stage: "resolve-source",
    sql: `select id, space_id, uri from sources c where uri like ? ${filter} order by length(uri) limit 5`,
    params: [`%${clean}`, ...params],
  }, 60_000)).filter((r) => !scope || scope.includes(r.space_id));
  if (rows.length === 1 || (rows.length && rows[0].uri === clean)) return rows[0].id;
  if (rows.length > 1) throw new HttpError(400, `“${ref}”对应多个材料：${rows.map((r) => `${r.id} (${r.space_id}:${r.uri})`).join("; ")}`);
  throw new HttpError(404, `找不到材料 ${ref}`);
}

/**
 * A share entry id (`src:<entryId>`, sources/shared/): the entry as this run's caller may see it, or
 * null when the id is not an entry. The run's space scope must include the entry's target space; the
 * original's own space is never consulted. The person is judged first, so someone who does not read the
 * target space is told it does not exist, not where it is. read_source reads through it (`renderEntrySource`).
 */
export async function resolveEntryRef(ctx: ToolContext, ref: string): Promise<EntryView | null> {
  const id = ref.replace(/^src:/, "").replace(/#.*$/, "");
  const entry = await getEntry(ctx.app, id);
  if (!entry) return null;
  const view = await resolveEntry(ctx.app, ctx.userId, id);
  const readers = readersFor(ctx);
  for (const reader of readers.slice(1)) {
    const other = await resolveEntry(ctx.app, reader, id);
    if (other.state !== view.state || other.originalId !== view.originalId || other.access === "check")
      throw new HttpError(404, `条目不存在：${id}`);
  }
  if (!await canRead(ctx, entry.spaceId)) throw new HttpError(403, `本次运行不能访问条目所在空间 ${entry.spaceId}`);
  return view;
}

/**
 * read_source on a share entry resolved for this run (`resolveEntryRef`): the original's current text with its
 * own line numbers, read through the entry (shared/access.ts `readEntry`: the entry's target space and the
 * original's own limits, Feishu asked first where it decides; never the original's space). As a search hit on
 * it shows nothing of the original's place, neither does this: no space, path, title, file, notes or level;
 * an injection flag on the lines read stays. A revoked entry and a deleted original each say so, in the words
 * a citation of it uses (shared/cites.ts).
 */
export async function renderEntrySource(ctx: ToolContext, entry: EntryView, from: number, to: number): Promise<string> {
  if (entry.state === "active") await requireOpenSource(ctx.app, entry.originalId);
  const r = entry.state === "active" ? await readEntry(ctx.app, ctx.userId, entry.id, { from, to }) : null;
  if (r?.state !== "active") return `分享条目 ${entry.id}：${(r?.state ?? entry.state) === "revoked" ? ENTRY_REVOKED : ORIGINAL_GONE}，内容不可用。`;
  await noteRead(ctx, { sourceId: entry.id, from: r.lineStart, to: r.lineEnd });
  const flagged = flagNote(await sourceFlags(ctx.app, entry.originalId, r.lineStart, r.lineEnd)), warn = flagged && `\n${flagged}`;
  const more = r.lineEnd < r.lines ? `\n……还有 ${r.lines - r.lineEnd} 行，继续用 from=${r.lineEnd + 1}` : "";
  return `分享条目 ${entry.id} · 空间 ${entry.spaceId} · ${r.entry.kind ?? "材料"} · 共 ${r.lines} 行 · 更新于 ${r.updatedAt.slice(0, 10)}${warn}\n引用格式：[文字](src:${entry.id}#L${r.lineStart}-L${r.lineEnd})\n\n${fmtLines(r.text, r.lineStart)}${more}`;
}

export const fmtLines = (text: string, start: number) =>
  text
    .split("\n")
    .map((l, i) => `${String(start + i).padStart(5)}│${l}`)
    .join("\n");

/** What this run read, so a correction can be checked against it (sources/findings.ts requireReadBefore). */
export async function noteRead(ctx: ToolContext, r: ReadRange, version?: string, lines?: number[],
  returned?: import("../../../kernel/agent/runs/source-receipts.ts").ReturnStamp) {
  if (ctx.view || ctx.shadow) return;
  try {
    if (!ctx.runId) noteLocalRead(ctx.userId, r);
    else if (await one(ctx.app.db, "select 1 from runs where id = ?", ctx.runId)) {
      // 修订凭据沿用工具的读取范围，统计只取这名读者实际看到的聊天行。
      const reads = lines && mergePassages(lines.map(n => ({ source: r.sourceId, from: n, to: n })));
      await addRunEvent(ctx.app, ctx.runId, "source-read", { source: r.sourceId, from: r.from, to: r.to, version, reads, ...(returned && { returned }) });
    }
  } catch (e) { console.warn(`[omem] 没记下读过的材料：${(e as Error).message}`); }
}
