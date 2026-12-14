import type { App } from "../../core/app.ts";
import { extensions } from "../modules/extension-points.ts";

export type OwnerReads = {
  channel: string;
  readIds(app: App, messageIds: string[]): Promise<Set<string>>;
  reactionsSeen(app: App, messageId: string): string[] | null;
  reactions(app: App, messageId: string): Promise<string[] | null>;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    ownerReads: OwnerReads;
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
