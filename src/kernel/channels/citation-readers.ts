import type { App } from "../../core/app.ts";
import type { CitationPosition } from "./points.ts";
import { extensions } from "../modules/extension-points.ts";

/**
 * Reading the chat positions of cited messages (citations.ts prefetchLarkPositions) as whoever the current
 * work is for. Both halves stay in the caller's async context: a channel that keeps the acting person
 * there (Feishu: lark-cli's actor, with a rule member's consent checks or a switched run's guard) must
 * not be handed a fresh context for the same person, so `points.ts` `citationPositions.fetch`, which
 * starts one, is not what citations use.
 */
export type CitationReader = {
  channel: string;
  /** The person the current work is for; null when it is the channel's own login (the owner's). */
  reader(): string | null;
  /** Read these messages' positions read-only, in the caller's context, as `reader()` names. Throws when the read fails. */
  positions(app: App, messageIds: string[]): Promise<CitationPosition[]>;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    citationReaders?: CitationReader;
  }
}

/** The channel's reader, or null while its module is off (positions then stay unknown). */
export const citationReaderOf = (channel: string): CitationReader | null =>
  extensions("citationReaders").find((handler): handler is CitationReader => handler?.channel === channel) ?? null;
