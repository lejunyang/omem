import { seqFlatMap, seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { truncate } from "../../core/util.ts";
import { listFindings } from "../../context/sources/findings.ts";
import { chatsOfSources, mergeSubjects, peopleChatsContext, speakersOfLines, subjectsOfItems, type ContextReader, type Who } from "../../context/sources/run-context.ts";
import { ingestRead } from "../../context/sources/store.ts";

/**
 * What the patrol (巡检) is told about the new material besides its ids. Measured on a busy day: the
 * patrol read about 880 chat lines a run, and over nine in ten of them were lines from before the
 * new messages (it did not know where they began, and a read without `from` starts at line 1), more
 * than half lines an earlier patrol the same day had read already. So each chat names the lines that
 * are new since the last patrol, how much of them 整理 already read, and 整理's findings on them (each
 * with the lines it cites); and the chats and people the patrol's items involve come from the shared
 * context (sources/run-context.ts). The patrol reads the original only where it needs to.
 */

const LIMITS = { findings: 20, perSource: 6, context: 2000, chats: 4 };

export type FreshSource = { id: string; space_id: string; uri: string; title: string; kind: string; since?: string };
type NewLines = { from: number; to: number; read: [number, number][] };

/** The lines of a chat source captured since `since` (by message time), and which of them 整理 read. */
export async function newChatLines(app: App, sourceId: string, since: string, userId: string): Promise<NewLines | null> {
  const r = await one<{ a: number | null; b: number | null }>(app.db, "select min(line) a, max(line) b from lark_messages where source_id = ? and create_ms >= ?", sourceId, Date.parse(since));
  if (!r?.a || !r.b) return null;
  const read = (await ingestRead(app, userId, sourceId)).r
    .map(([x, y]) => [Math.max(x, r.a!), Math.min(y, r.b!)] as [number, number]).filter(([x, y]) => x <= y);
  return { from: r.a, to: r.b, read };
}

const span = (ranges: [number, number][]) => ranges.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join("、");

/** One line of the patrol's material list: what it is and, for a chat, its new lines and how much 整理 read of them. */
export async function freshLine(app: App, s: FreshSource, since: string, findings: number, userId: string): Promise<string> {
  const head = `- ${s.id} ${s.space_id}:${s.uri}「${s.title}」(${s.kind})`;
  if (s.kind !== "chat") return head;
  const n = await newChatLines(app, s.id, s.since ?? since, userId);
  if (!n) return head;
  const read = n.read.length ? `，整理读过其中第 ${span(n.read)} 行${findings ? `（整理结果 ${findings} 条，见下）` : "，没写成整理结果的是整理认为没什么要记的"}` : "，整理还没读";
  return `${head}：新内容在第 ${n.from === n.to ? n.from : `${n.from}–${n.to}`} 行${read}`;
}

/**
 * The patrol's material: the list of new sources (chats with their new lines), 整理's findings on those
 * chats since the last patrol, and the chats and people its items involve.
 */
export async function patrolMaterial(app: App, fresh: FreshSource[], since: string, itemIds: string[], reader: ContextReader) {
  const found = new Map<string, Awaited<ReturnType<typeof listFindings>>>();
  for (const s of fresh) if (s.kind === "chat") {
    const f = await listFindings(app, reader.userId, { source: s.id, since: s.since ?? since, limit: LIMITS.perSource, scope: reader.scope ?? null });
    if (f.length) found.set(s.id, f);
  }
  const list = (await seqMap(fresh, (s) => freshLine(app, s, since, found.get(s.id)?.length ?? 0, reader.userId))).join("\n");
  const findings = [...found.values()].flat().slice(0, LIMITS.findings)
    .map((f) => `- [${f.kind}] ${truncate(f.summary, 140)}${f.itemId ? `（事项 ${f.itemId}${f.itemTitle ? `「${truncate(f.itemTitle, 30)}」` : ""}）` : ""} ${f.refs.slice(0, 2).join(" ")}`).join("\n");
  // The chats and people: those of the items being watched first, then the chats with new lines; the people who wrote the new lines.
  const freshChats = await chatsOfSources(app, fresh.filter((s) => s.kind === "chat").map((s) => s.id));
  const ofItems = await subjectsOfItems(app, itemIds);
  const chats = [...ofItems.chats.filter((c) => freshChats.includes(c)), ...freshChats].slice(0, LIMITS.chats);
  const speakers: Who[] = await seqFlatMap(fresh.filter((s) => s.kind === "chat"), async (s) => {
    const n = await newChatLines(app, s.id, s.since ?? since, reader.userId);
    return n ? await speakersOfLines(app, s.id, n.from, n.to, 4) : [];
  });
  const context = await peopleChatsContext(app, mergeSubjects({ chats, items: itemIds }, { people: speakers }), reader, { maxChars: LIMITS.context });
  return { list, findings, context };
}
