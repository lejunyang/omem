import { all, one } from "../../../../core/db.ts";
import { appendToSource, sourceText, upsertSource, type SourceKind } from "../../../../context/sources/store.ts";
import { getMemory, type Memory } from "../../../../context/memory/store.ts";
import { json, sliceLines } from "../../../../core/util.ts";
import type { World } from "../inside.ts";
import { embedMemories, inForce, putMemories, type Known } from "../memory/known.ts";
import { ingest } from "./ingest.ts";

/** Material that comes in: a document as it is from now on, or lines said in a chat, after what the library has of it. */
export type Material = { uri: string; title: string; kind: SourceKind; text: string; meta?: Record<string, unknown> };
export type MemoryWriteParams = {
  spaceId: string;
  /** New material, or some the library already has, read from line `from` on. */
  materials: (Material | { sourceId: string; from?: number })[];
  /** What was remembered when it came, in place of all the library remembers; its own memories when left out. */
  memories?: Known[];
};

/** A passage a memory rests on, as it reads in the library that is thrown away afterwards. */
export type Cited = { uri: string; from: number; to: number; text: string };
export type Written = Pick<Memory, "id" | "spaceId" | "kind" | "subject" | "content" | "sourceRefs"> & { cites: Cited[] };
export type MemoryChanges = {
  /** The memories in force before. */
  known: string[];
  /** New memories in force at the end. */
  written: Written[];
  /** What became of the ones there were: corrected into another version (`by`: the one in force now, null when that is gone too), or taken back. */
  corrected: { id: string; by: string | null }[];
  retracted: string[];
  /** Writes the checks turned down (context/memory/quality.ts), with why. */
  refused: { content: string; codes: string[] }[];
};

const GROWS = new Set<SourceKind>(["chat", "conversation"]);
const REF = /^src:([\w-]+)#L(\d+)(?:-L?(\d+))?/;

/** Material taken in by the ordinary 整理 (jobs/ingest.ts) with the memories there were, and what that did to them. */
export async function memoryWrite(world: World, { spaceId, materials, memories }: MemoryWriteParams) {
  const { app, since } = world, from: Record<string, number> = {};
  if (memories) putMemories(app, memories, { only: true });
  await embedMemories(app);
  const known = all<{ id: string }>(app.db, "select id from memories where status = 'active'").map(r => r.id), had = new Set(all<{ id: string }>(app.db, "select id from memories").map(r => r.id));
  const sourceIds = materials.map(m => {
    if ("sourceId" in m) {
      if (m.from) from[m.sourceId] = m.from;
      return m.sourceId;
    }
    const { text, ...source } = { ...m, spaceId };
    return (GROWS.has(m.kind) ? appendToSource(app, { ...source, lines: text.split("\n") }) : upsertSource(app, { ...source, text })).id;
  });
  const { runs } = await ingest(world, { spaceId, sourceIds, from });

  const cites = (refs: string[]) => refs.flatMap((ref): Cited[] => {
    const m = REF.exec(ref), uri = m && one<{ uri: string }>(app.db, "select uri from sources where id = ?", m[1])?.uri;
    if (!m || !uri) return [];
    const [from, to] = [Number(m[2]), Number(m[3] ?? m[2])];
    return [{ uri, from, to, text: sliceLines(sourceText(app, m[1]), from, to) }];
  });
  const changed = known.map(id => getMemory(app, id)).filter(m => m.status !== "active");
  const changes: MemoryChanges = {
    known,
    written: all<{ id: string }>(app.db, "select id from memories where status = 'active' order by created_at, id").filter(r => !had.has(r.id)).map(r => {
      const { id, spaceId, kind, subject, content, sourceRefs } = getMemory(app, r.id);
      return { id, spaceId, kind, subject, content, sourceRefs, cites: cites(sourceRefs) };
    }),
    corrected: changed.filter(m => m.status === "superseded").map(m => ({ id: m.id, by: inForce(app, m.id) })),
    retracted: changed.filter(m => m.status === "retracted").map(m => m.id),
    refused: all<{ content: string; codes: string }>(app.db, "select content, codes from memory_rejections where at >= ? and tool in ('remember', 'supersede') order by at", since)
      .map(r => ({ content: r.content, codes: json<string[]>(r.codes, []) })),
  };
  return { runs, ...changes };
}
