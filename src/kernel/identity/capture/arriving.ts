import type { App } from "../../../core/app.ts";
import { extensions } from "../../modules/extension-points.ts";
import type { Bound, Judged } from "./rules.ts";

/**
 * Material on its way in, for whoever brings it (channels, plugins' platforms, tools): the one check it passes and
 * storing it are the sources' (context/sources/filter/), asked for through here.
 */
/** As a source is written (context/sources/store.ts UpsertInput). */
export type Arriving = {
  spaceId: string; uri: string; title: string; text: string; mime?: string | null; meta?: Record<string, unknown>; archive?: boolean; captureUserId?: string;
  kind: "doc" | "code" | "chat" | "note" | "web" | "image" | "conversation" | "event" | "meeting" | "activity" | "work";
};
/** `userId`: for whom. `unseen`: they would rather have it kept 仅私下 now than wait for a plugin that does not answer. `again`: looked at once more though nothing in it changed, because the settings did. `judge`: a model, by their own sentences, once the plugins have seen it. */
export type By = { userId: string; unseen?: boolean; again?: boolean; judge?: (read: { title: string; text: string }, to: Bound) => Promise<Judged> };
export type Arrived = { id: string; status: "created" | "updated" | "unchanged"; /** Not all of what came was stored. */ covered?: true };
export type MaterialIntake = {
  /** Looked at and stored. Throws LeftOut (rules.ts) for what is not to be kept, MaterialHeld (screen.ts) when a plugin or a model that has to look does not answer. */
  bringIn(app: App, input: Arriving, by: By): Promise<Arrived>;
  /** The same at once while nothing is turned on; null when it has to be waited for. */
  bringInNow(app: App, input: Arriving, by: By): Arrived | null | Promise<Arrived | null>;
  /** One message at the end of a chat, from a channel that keeps nothing of it but this line. */
  bringLine(app: App, input: Omit<Arriving, "text" | "kind">, message: { id: string; sender: string; at: string; text: string }): Promise<Arrived>;
  /** Out of someone's own space: moved, or a processed copy of it; what is there now. */
  file(app: App, id: string, target: string, reason: string, mode: "manual" | "binding" | "rule" | "ai" | "fallback"): Promise<{ id: string; uri: string }>;
  /** A stored original nothing else here uses. */
  dropFile(app: App, name: string): unknown;
  /** 身份和文档版本一致时，记录原件与展开后正文的行号对照。 */
  recordDirectLines(app: App, id: string, reader: string, original: { documentId: string; revision: string; content: string }): Promise<void>;
  /** What earlier looks left on a source, for a write that brings the same text. */
  keptMarks(meta: string): Record<string, unknown>;
  /** One a model judged by a sentence of theirs, put right by their own word (context/sources/filter/judged.ts). */
  sayApplies(app: App, userId: string, what: { channel: string; kind: string; target: string; messageId: string; rule: string }, applies: boolean): Promise<{ gone: boolean; wrong: boolean }>;
};
declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints { materialIntake: MaterialIntake }
}
export const materialIntake = (): MaterialIntake => extensions("materialIntake")[0];
