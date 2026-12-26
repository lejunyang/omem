import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, run, tx } from "../../../../core/db.ts";
import { now } from "../../../../core/util.ts";
import { textIndex } from "../../../../context/search/text-index.ts";
import { embedPendingMemories } from "../../../../context/search/vectors/embeddings.ts";
import { anchorHolder } from "../../../../context/sources/links/cite-anchors.ts";
import { getMemory, memoryHistory, reindexMemory, type Memory } from "../../../../context/memory/store.ts";
import { asOfContent, memoryWhere } from "../../replay-view.ts";

/** A memory handed to a replay. It keeps its id: its later versions, and the question about it, name it by that. */
export type Known = Pick<Memory, "id" | "spaceId" | "kind" | "content"> & Partial<Omit<Memory, "id" | "spaceId" | "kind" | "content">> & {
  /** Whose preference it is. */
  userId?: string | null;
};

/** What a library remembered at a moment, whole chains of versions: what was corrected or taken back later is in force again. A text the owner edited in place is as it is now. */
export async function memoriesAt(app: App, at: string): Promise<Known[]> {
  const w = memoryWhere({ asOf: at }), inForce = new Set((await all<{ id: string }>(app.db, `select m.id from memories m where ${w.sql}`, ...w.params)).map(r => r.id));
  return seqMap(await all<{ id: string; user_id: string | null }>(app.db, "select id, user_id from memories where created_at <= ? order by created_at, id", at), async ({ id, user_id }) => {
    const m: Known = { ...await getMemory(app, id), userId: user_id };
    if (inForce.has(id)) Object.assign(m, { status: "active", validTo: null, supersededBy: null, content: asOfContent({ asOf: at }, m.content) });
    // A verdict given later is not known yet.
    return m.reviewedAt && m.reviewedAt > at ? { ...m, reviewedAt: null, reviewVerdict: null, reviewNote: null } : m;
  });
}

/** Puts memories into a library under their own ids; with `only`, they are all it remembers. A vector stays while the text does. */
export async function putMemories(app: App, memories: Known[], opts: { only?: boolean } = {}) {
  const at = now();
  await tx(app.db, async () => {
    if (opts.only) {
      const gone = (await all<{ id: string }>(app.db, "select id from memories where id not in (select value from json_each(?))", JSON.stringify(memories.map(m => m.id)))).map(r => r.id);
      await run(app.db, "delete from memories where id in (select value from json_each(?))", JSON.stringify(gone));
      await (await textIndex(app)).remove("memory", gone);
    }
    for (const m of memories) {
      const created = m.createdAt ?? at;
      await run(app.db, `insert into memories(id, space_id, kind, subject, content, status, valid_from, valid_to, supersedes, superseded_by, source_refs, created_by, created_at, updated_at,
          user_id, agent, tags, asks, folder, reviewed_at, review_verdict, review_note, visibility)
        values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        on conflict(id) do update set space_id = excluded.space_id, kind = excluded.kind, subject = excluded.subject, content = excluded.content, status = excluded.status,
          valid_from = excluded.valid_from, valid_to = excluded.valid_to, supersedes = excluded.supersedes, superseded_by = excluded.superseded_by, source_refs = excluded.source_refs,
          created_by = excluded.created_by, created_at = excluded.created_at, updated_at = excluded.updated_at, user_id = excluded.user_id, agent = excluded.agent, tags = excluded.tags,
          asks = excluded.asks, folder = excluded.folder, reviewed_at = excluded.reviewed_at, review_verdict = excluded.review_verdict, review_note = excluded.review_note, visibility = excluded.visibility,
          embedding = case when memories.subject = excluded.subject and memories.content = excluded.content then memories.embedding end`,
        m.id, m.spaceId, m.kind, m.subject ?? "", m.content, m.status ?? "active", m.validFrom ?? created, m.validTo ?? null, m.supersedes ?? null, m.supersededBy ?? null,
        JSON.stringify(m.sourceRefs ?? []), m.createdBy ?? "agent", created, m.updatedAt ?? created, m.userId ?? null, m.agent ?? null, JSON.stringify(m.tags ?? []), JSON.stringify(m.asks ?? []),
        m.folder ?? "", m.reviewedAt ?? null, m.reviewVerdict ?? null, m.reviewNote ?? null, m.visibility ?? "space");
      await reindexMemory(app, m.id);
      await anchorHolder(app, `mem:${m.id}`);
    }
  });
}

/** A running omem gives new memories their vectors every half minute; a replay has nothing of the kind going, so it is done before each step. */
export async function embedMemories(app: App) {
  while (await embedPendingMemories(app)) { /* a batch at a time */ }
}

/** The version of a memory in force now, the memory itself while it is; null once it was taken back, or when the library never had it. */
export async function inForce(app: App, id: string): Promise<string | null> {
  try {
    const last = (await memoryHistory(app, id)).at(-1)!;
    return last.status === "active" ? last.id : null;
  } catch { return null; }
}
