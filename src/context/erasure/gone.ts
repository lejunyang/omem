import type { App } from "../../core/app.ts";
import { textIndex } from "../search/text-index.ts";
import { queryTerms } from "../search/tokenize.ts";
import { bare, Passages, without } from "./passages.ts";

/**
 * What of the deleted text a derived one repeats, while the deleted text is at hand: its passages, and shorter pieces
 * (a name, a code word) that nothing else kept in the space says. What stands on other things too is freed of them at
 * once, before anybody writes it again from what is left.
 */
export type Gone = {
  /** Whether a text kept in this space repeats any of it. */
  in(text: string, spaceId: string | null): boolean;
  /** The text without it; null when it has none. */
  take(text: string, spaceId: string | null): string | null;
};

/** What was said or written elsewhere: not what omem itself kept of talks and work, which may have it from the deleted text. */
const ORIGINALS = ["doc", "code", "chat", "note", "web", "image", "event", "meeting"];

export function goneOf(app: App, passages: Passages, texts: readonly string[]): Gone {
  const names = Passages.of(texts, true), known = new Map<string, boolean>();
  const saidElsewhere = (piece: string, spaceId: string) => {
    const key = `${spaceId}\n${piece}`;
    if (!known.has(key)) known.set(key, textIndex(app).query("chunk", { terms: queryTerms(piece), spaces: [spaceId], limit: 20, visibility: { sourceKinds: ORIGINALS } }).some((m) => bare(m.data.text).includes(piece)));
    return known.get(key)!;
  };
  const find = (text: string, spaceId: string | null): [number, number][] => {
    const long = passages.find(text, true);
    const short = spaceId === null ? [] : names.shared(text).filter(([a, b]) => !long.some(([x, y]) => a >= x && b <= y) && !saidElsewhere(bare(text.slice(a, b)), spaceId));
    return [...long, ...short].sort((a, b) => a[0] - b[0]);
  };
  return { in: (text, spaceId) => find(text, spaceId).length > 0, take: (text, spaceId) => without(text, find(text, spaceId)) };
}
