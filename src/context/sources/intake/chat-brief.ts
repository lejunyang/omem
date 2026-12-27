import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { truncate } from "../../../core/util.ts";
import { LEVEL_LABELS, type Level } from "./attention.ts";
import { listFindings, parseLineRef, refsVisible, type Finding, type FindingKind } from "../findings.ts";
import { chatProfile, type ProfileFact } from "../profiles.ts";
import { chatFactLines, factText } from "../run-context.ts";
import { getSource, ingestReadRanges, sourceLineCount } from "../store.ts";

/**
 * What a run that is not 整理 is told about the chats it works from (docs/v2/context/source-findings.md,
 * 第二期): the chat's profile and the findings 整理 already wrote, each with the lines it cites, and
 * which lines no finding covers. The run decides from these what it needs and reads only those lines
 * (`read_source`); the whole chat is read once, by 整理. Nothing here judges: lines no finding cites
 * (not organized yet, organized before findings existed, a failed batch, a chat 整理 skips by its
 * level) are named so the run knows to read the original there.
 */

export type Reader = { userId: string; scope: string[] | null };

/** What a Wiki page is made of: decisions, results, background, blockers, progress. Not the owner's to-dos (asks, the owner's replies, new dates). */
export const KNOWLEDGE_KINDS: readonly FindingKind[] = ["decision", "result", "info", "blocker", "progress"];

const LIMITS = { facts: 8, findings: 12, perChat: 3200, total: 9000 };

/** The Feishu chat a source is (`lark:oc_…`, history months included), or null. */
export function chatIdOf(s: { kind: string; uri: string; meta?: Record<string, unknown> | null }): string | null {
  if (s.kind !== "chat") return null;
  const fromMeta = typeof s.meta?.chatId === "string" && /^oc_[\w-]+$/.test(s.meta.chatId) ? s.meta.chatId : null;
  return fromMeta ?? /^lark:(oc_[\w-]+)/.exec(s.uri)?.[1] ?? null;
}

/** A chat fact in one line, worded as run-context.ts words it for every run. */
export const factLine = (f: ProfileFact) => factText(f, 2);
const findingLine = (f: Finding) => `${f.id} [${f.kind}] ${truncate(f.summary, 140)}${f.topic ? `（话题「${truncate(f.topic, 30)}」）` : ""} ${f.refs.slice(0, 3).join(" ")}`;

/** The lines of one source the findings cite, lowest and highest. */
function citedRange(findings: Finding[], sourceId: string): { from: number; to: number } | null {
  let from = Infinity;
  let to = 0;
  for (const f of findings) for (const r of f.refs) {
    const ref = parseLineRef(r);
    if (ref?.sourceId !== sourceId) continue;
    from = Math.min(from, ref.from);
    to = Math.max(to, ref.to);
  }
  return to ? { from, to } : null;
}

/**
 * One chat source: its profile (once per chat), the findings of the kinds asked for (newest first),
 * and the lines left to the original. Empty when the reader may not see the source.
 */
async function sourceBlock(app: App, id: string, reader: Reader, kinds: readonly FindingKind[] | null, profiled: Set<string>): Promise<string> {
  let s;
  try { s = await getSource(app, id); } catch { return ""; }
  if (s.deletedAt || !await refsVisible(app, reader.userId, [`src:${s.id}`], reader.scope)) return "";
  const chat = chatIdOf(s);
  const lines = await sourceLineCount(app, s.id);
  const parts: string[] = [];
  if (chat && !profiled.has(chat)) {
    profiled.add(chat);
    // Worded as every run is told about a chat (sources/run-context.ts).
    const facts = await chatFactLines(app, chat, reader, LIMITS.facts);
    if (facts.length) parts.push(`群画像：\n${facts.join("\n")}`);
  } else if (chat) parts.push("群画像见上面同一个群的材料");
  const all_ = await listFindings(app, reader.userId, { source: s.id, limit: 200, scope: reader.scope });
  const shown = (kinds ? all_.filter((f) => kinds.includes(f.kind)) : all_).slice(0, LIMITS.findings);
  if (shown.length) parts.push(`整理结果（新的在前）：\n${shown.map((f) => `- ${findingLine(f)}`).join("\n")}`);
  else if (all_.length) parts.push("整理结果都是事项往来（要本人做或答、本人的回复、改期），没有决定、结论或背景");
  // What 整理 actually read (finished runs), not the span its findings happen to cite: lines it read and
  // wrote nothing about held nothing to note; lines it never read are left to the original.
  const read = (await ingestReadRanges(app, s.id, reader.userId)).filter(([a]) => a <= lines);
  const level = s.level?.level as Level | undefined;
  const span = (r: [number, number][]) => r.map(([a, b]) => (a === b ? `${a}` : `${a}–${Math.min(b, lines)}`)).join("、");
  if (read.length) {
    const unread: [number, number][] = [];
    let next = 1;
    for (const [a, b] of read) { if (a > next) unread.push([next, a - 1]); next = Math.max(next, b + 1); }
    if (next <= lines) unread.push([next, lines]);
    parts.push(`整理读过第 ${span(read)} 行（共 ${lines} 行）${unread.length ? `；第 ${span(unread)} 行整理没读过（还没整理到、整理失败，或这项记录开始之前就有的），要用时 read_source / search 读材料` : "，读过的行里没写成整理结果的，整理认为没有要记的"}`);
  } else if (citedRange(all_, s.id)) {
    const range = citedRange(all_, s.id)!;
    parts.push(`整理结果引用了第 ${range.from}–${range.to} 行（共 ${lines} 行），但没有整理读过哪些行的记录：整理结果之外的内容要用时 read_source / search 读材料`);
  } else if (level === "ignore" || level === "reference") {
    parts.push(`关注程度是“${LEVEL_LABELS[level]}”，整理不读它，没有整理结果；要用时直接读材料`);
  } else {
    parts.push(`还没有整理结果（共 ${lines} 行；还没整理到、整理失败，或整理结果出现之前就有的）：要用时按原来的做法 search / read_source 读材料`);
  }
  return truncate(`### 材料 ${s.id}「${truncate(s.title, 40)}」${chat ? `（群 ${chat}）` : ""}\n${parts.join("\n")}`, LIMITS.perChat);
}

/**
 * The block for a task: the chat sources among `sourceIds` (others are left out), each as
 * `sourceBlock` gives it, within a total size. "" when none of them is a chat the reader may see.
 */
export async function chatBrief(app: App, sourceIds: string[], reader: Reader, opts: { kinds?: readonly FindingKind[] | null; heading?: string } = {}): Promise<string> {
  const profiled = new Set<string>();
  const blocks: string[] = [];
  let used = 0;
  let left = 0;
  for (const id of [...new Set(sourceIds)]) {
    const s = await one<{ kind: string }>(app.db, "select kind from sources where id = ?", id);
    if (s?.kind !== "chat") continue;
    if (used >= LIMITS.total) { left++; continue; }
    const text = await sourceBlock(app, id, reader, opts.kinds === undefined ? KNOWLEDGE_KINDS : opts.kinds, profiled);
    if (!text) continue;
    used += text.length;
    blocks.push(text);
  }
  if (!blocks.length) return "";
  const more = left ? `\n\n（还有 ${left} 个聊天材料没有列出，需要时用 read_profile / read_findings 读）` : "";
  return `${opts.heading ?? CHAT_HEADING}\n\n${blocks.join("\n\n")}${more}`;
}

export const CHAT_HEADING = "## 涉及的聊天：群画像和整理结果\n\n宿主按整理记下的列出，每条带引用。先据此定写什么，要原话时按引用 read_source 那几行，不整段读群；页面引用材料的行，不引用整理结果。整理结果和材料对不上时以材料为准，用 revise_source_finding 修订那一条。";

/**
 * Chat sources of these spaces that have findings, the most recently organized first (for a plan of a
 * whole space), and how many chats there have none (organized before findings existed, skipped, not yet).
 */
export async function organizedChats(app: App, spaces: string[], limit = 8): Promise<{ ids: string[]; without: number }> {
  if (!spaces.length) return { ids: [], without: 0 };
  const current = "f.source_id = s.id and f.superseded_at is null and f.retracted = 0";
  const ids = (await all<{ id: string }>(app.db,
    `select s.id from sources s where s.kind = 'chat' and s.deleted_at is null and s.space_id in (select value from json_each(?))
       and exists (select 1 from source_findings f where ${current})
     order by (select max(f.created_at) from source_findings f where ${current}) desc limit ?`, JSON.stringify(spaces), limit)).map((r) => r.id);
  const without = (await one<{ n: number }>(app.db,
    `select count(*) n from sources s where s.kind = 'chat' and s.deleted_at is null and s.space_id in (select value from json_each(?))
       and not exists (select 1 from source_findings f where ${current})`, JSON.stringify(spaces)))!.n;
  return { ids, without };
}

/** `src:<id>` mentioned anywhere in these texts (entry points, instructions), as source ids. */
export function sourceIdsIn(...texts: (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const t of texts) for (const m of (t ?? "").matchAll(/\bsrc:([A-Za-z0-9_-]+)/g)) out.add(m[1]);
  return [...out];
}

/**
 * For grading or filing a chat source: the chat's purpose and kind (what 整理 wrote about it), and the
 * level 整理 gave this chat's sources after reading them, if it did. One line each; "" when nothing.
 */
export async function chatFacts(app: App, s: { id: string; kind: string; uri: string; meta?: Record<string, unknown> | null }, reader: Reader) {
  const chat = chatIdOf(s);
  if (!chat) return { chat: null, facts: [] as ProfileFact[], ingestLevel: null as null | { level: Level; reason: string; sourceId: string } };
  const facts = (await chatProfile(app, chat, reader.userId, reader.scope)).facts.filter((f) => f.aspect === "purpose" || f.aspect === "kind" || f.aspect === "topic").slice(0, 6);
  return { chat, facts, ingestLevel: await ingestLevelOf(app, chat, s.id, reader) };
}

/**
 * The level an 整理 run set on this source, or else on another source of the same chat (its other
 * months): 整理 read the lines, so this is a level set from the text, with its reason.
 */
export async function ingestLevelOf(app: App, chat: string, sourceId: string, reader: Reader): Promise<{ level: Level; reason: string; sourceId: string } | null> {
  const rows = await all<{ id: string; space_id: string; attention: string | null; attention_reason: string }>(app.db,
    `select s.id, s.space_id, s.attention, s.attention_reason from sources s join runs r on r.id = s.attention_run
      where (s.id = ?1 or json_extract(s.meta, '$.chatId') = ?2) and s.kind = 'chat' and s.deleted_at is null and s.attention_by = 'agent' and r.kind = 'ingest'
      order by s.id = ?1 desc, s.attention_at desc`, sourceId, chat);
  // One chat can have copies in different personal spaces, each with its own reading limits.
  for (const r of rows) {
    if (reader.scope && !reader.scope.includes(r.space_id)) continue;
    if (await sourceVisible(app, reader.userId, r.id) !== true) continue;
    return { level: (r.attention as Level | null) ?? "normal", reason: r.attention_reason, sourceId: r.id };
  }
  return null;
}
