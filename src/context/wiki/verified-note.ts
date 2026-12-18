// The only content provenance W2c/W2d can reconstruct: one local, ordinary, literal note.
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { sha256 } from "../../core/util.ts";
import { sourceText, type Source } from "../sources/store.ts";
import type { PageMeta } from "./pages/storage.ts";

export const localWikiSpaceId = /^[\p{L}\p{N}_-]{1,120}$/u;
export const verifiedWikiSourceId = /^[A-Za-z0-9_-]{1,120}$/;
export const verifiedWikiSlug = (sourceId: string) => `verified-${sourceId}`;
export const verifiedWikiCite = (sourceId: string) => `[原件](src:${sourceId})`;
export function localWikiNote(app: App, source: Source) {
  if (source.kind !== "note" || !source.uri.startsWith("note:")) return false;
  // Compatibility reads elsewhere normalize unknown visibility/meta. This pilot needs proof,
  // not a compatibility default, so check the stored values without model/Feishu fallback.
  const raw = one<{ visibility: string; meta: string }>(app.db, "select visibility,meta from sources where id=? and deleted_at is null", source.id);
  if (!raw || raw.visibility !== source.visibility) return false;
  const meta: unknown = JSON.parse(raw.meta);
  return !!meta && typeof meta === "object" && !Array.isArray(meta) && !Object.keys(meta).length;
}

export type VerifiedNoteReceipt = Readonly<{
  sourceId: string; sourceHash: string; sourceUpdatedAt: string; pageHash: string; readerIds: readonly string[];
}>;
const released = new WeakMap<App, Map<string, VerifiedNoteReceipt>>();
/** A synthetic host's in-memory receipt is not permission and never reconstructed from disk. */
export function notePublishedHere(app: App, pageId: string, receipt: VerifiedNoteReceipt) {
  const pages = released.get(app) ?? new Map<string, VerifiedNoteReceipt>();
  if (pages.size >= 128) pages.delete(pages.keys().next().value!);
  pages.set(pageId, Object.freeze({ ...receipt, readerIds: Object.freeze([...receipt.readerIds]) }));
  released.set(app, pages);
}
export const currentLocalNoteReceipt = (app: App, pageId: string) => released.get(app)?.get(pageId);


/** Its caller must authorize the canonical local note before reading its text. No claim about any other kind of draft. */
export function verifiedNoteProjection(app: App, source: Source): { meta: PageMeta; body: string } | null {
  if (!localWikiNote(app, source)) return null;
  const text = sourceText(app, source.id);
  // A literal fenced block cannot reference another source, asset or program. Reject constructs
  // that the parser/indexer could treat as refs even inside a fence; never rewrite an unknown draft.
  if (!text.trim() || text.length > 8_000 || sha256(text) !== source.hash || /[\x00-\x08\x0B-\x1F\x7F<>\[\]`]|:\/\/|\b(?:www\.|data:|file:|mem:|src:|wiki:|msg:)|\/(?:api\/files|api\/artifacts)|\b[a-f0-9]{16}\.[a-z0-9]+/i.test(text))
    return null;
  return { meta: { title: "已核验的材料摘录", kind: "reference", updated: source.updatedAt.slice(0, 10) },
    body: `\`\`\`text\n${text}\n\`\`\`\n\n${verifiedWikiCite(source.id)}` };
}
