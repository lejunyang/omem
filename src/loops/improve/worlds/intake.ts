import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { appendToSource, getSource, sourceText, upsertSource, type SourceKind } from "../../../context/sources/store.ts";

/** Material that comes in: a document as it is from now on, or lines said in a chat, after what the library has of it. */
export type Material = { uri: string; title: string; kind: SourceKind; text: string; meta?: Record<string, unknown>; /** Where it is kept, when that is not the space the replay is about. */ spaceId?: string };
/** New material, or some the library already has, read from line `from` on. */
export type Incoming = Material | { sourceId: string; from?: number };

/** What only grows: its text is what is added, not the whole of it. */
export const GROWS = new Set<SourceKind>(["chat", "conversation"]);

/** A material as it would come in again, with another text or its own. */
export async function asMaterial(app: App, id: string, textGiven?: Awaited<ReturnType<typeof sourceText>>): Promise<Material> {
  const text = textGiven === undefined ? await sourceText(app, id) : textGiven;
  // Where its unread lines begin is said anew by whoever adds some.
  const { kind, uri, title, spaceId, meta: { appendedFrom: _from, unreadSince: _since, ...meta } } = await getSource(app, id);
  return { kind, uri, title, spaceId, meta, text };
}

/** Puts it into the library. `from`: the lines to read on from, for 整理. */
export async function putMaterials(app: App, spaceId: string, materials: Incoming[]) {
  const from: Record<string, number> = {};
  const sourceIds = await seqMap(materials, async (m) => {
    if ("sourceId" in m) {
      if (m.from) from[m.sourceId] = m.from;
      return m.sourceId;
    }
    const { text, ...source } = { spaceId, ...m };
    return (GROWS.has(m.kind) ? await appendToSource(app, { ...source, lines: text.split("\n") }) : await upsertSource(app, { ...source, text })).id;
  });
  return { sourceIds, from };
}
