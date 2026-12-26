import { seqFlatMap, seqMap } from "../../../../core/seq.ts";
import { all, one } from "../../../../core/db.ts";
import { sourceText } from "../../../../context/sources/store.ts";
import { getMemory, type Memory } from "../../../../context/memory/store.ts";
import { json, sliceLines } from "../../../../core/util.ts";
import type { World } from "../inside.ts";
import { putMaterials, type Incoming } from "../intake.ts";
import { embedMemories, inForce, putMemories, type Known } from "../memory/known.ts";
import { ingest } from "./ingest.ts";

export type MemoryWriteParams = {
  spaceId: string;
  materials: Incoming[];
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

const REF = /^src:([\w-]+)#L(\d+)(?:-L?(\d+))?/;

/** Material taken in by the ordinary 整理 (jobs/ingest.ts) with the memories there were, and what that did to them. */
export async function memoryWrite(world: World, { spaceId, materials, memories }: MemoryWriteParams) {
  const { app, since } = world;
  if (memories) await putMemories(app, memories, { only: true });
  await embedMemories(app);
  const known = (await all<{ id: string }>(app.db, "select id from memories where status = 'active'")).map(r => r.id), had = new Set((await all<{ id: string }>(app.db, "select id from memories")).map(r => r.id));
  const { runs } = await ingest(world, { spaceId, ...await putMaterials(app, spaceId, materials) });

  const cites = (refs: string[]) => seqFlatMap(refs, async (ref): Promise<Cited[]> => {
    const m = REF.exec(ref), uri = m && (await one<{ uri: string }>(app.db, "select uri from sources where id = ?", m[1]))?.uri;
    if (!m || !uri) return [];
    const [from, to] = [Number(m[2]), Number(m[3] ?? m[2])];
    return [{ uri, from, to, text: sliceLines(await sourceText(app, m[1]), from, to) }];
  });
  const changed = (await seqMap(known, id => getMemory(app, id))).filter(m => m.status !== "active");
  const changes: MemoryChanges = {
    known,
    written: await seqMap((await all<{ id: string }>(app.db, "select id from memories where status = 'active' order by created_at, id")).filter(r => !had.has(r.id)), async r => {
      const { id, spaceId, kind, subject, content, sourceRefs } = await getMemory(app, r.id);
      return { id, spaceId, kind, subject, content, sourceRefs, cites: await cites(sourceRefs) };
    }),
    corrected: await seqMap(changed.filter(m => m.status === "superseded"), async m => ({ id: m.id, by: await inForce(app, m.id) })),
    retracted: changed.filter(m => m.status === "retracted").map(m => m.id),
    refused: (await all<{ content: string; codes: string }>(app.db, "select content, codes from memory_rejections where at >= ? and tool in ('remember', 'supersede') order by at", since))
      .map(r => ({ content: r.content, codes: json<string[]>(r.codes, []) })),
  };
  return { runs, ...changes };
}
