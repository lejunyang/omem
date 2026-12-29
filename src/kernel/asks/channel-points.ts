import type { App } from "../../core/app.ts";
import { extensions } from "../modules/extension-points.ts";
import type { Notification } from "./notify.ts";

export type OwnerReads = {
  channel: string;
  readIds(app: App, messageIds: string[]): Promise<Set<string>>;
  reactionsSeen(app: App, messageId: string): string[] | null | Promise<string[] | null>;
  reactions(app: App, messageId: string): Promise<string[] | null>;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    ownerReads: OwnerReads;
    /** Why a notification not delivered yet no longer goes to the person it is for (a module's own condition; null: it goes). */
    noticeStop: (app: App, n: Pick<Notification, "userId" | "askId" | "runId">) => string | null | Promise<string | null>;
  }
}

const unread: Omit<OwnerReads, "channel"> = {
  readIds: async () => new Set<string>(),
  reactionsSeen: () => null,
  reactions: async () => null,
};

/** A channel without a reader leaves the owner's read state unknown. */
export const ownerReadsOf = (channel: string): Omit<OwnerReads, "channel"> =>
  extensions("ownerReads").find(handler => handler.channel === channel) ?? unread;
