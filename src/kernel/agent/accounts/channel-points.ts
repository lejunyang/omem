import type { App } from "../../../core/app.ts";
import { extensions } from "../../modules/extension-points.ts";
import type { Thread } from "../session/threads.ts";
import type { AccountLoginReply } from "./accounts.ts";

/** Where a member's AI login prompt goes: the conversation the run came from, else the member himself. */
export type AiLoginWhere = { thread?: Thread; replyTo?: string; inThread?: boolean; userId: string; senderId?: string };

/**
 * The login card for a member's own AI account (member-run-ai.ts) and the short notes about it, on a channel.
 * With the channel's module off there is none: the member is sent to the account page instead.
 */
export type AiLoginChannel = {
  /** Whether a card can reach the member from here. */
  reachable(app: App, where: AiLoginWhere): boolean | Promise<boolean>;
  /** A short note where the card would go; false when there is nowhere to send it. */
  status(app: App, where: AiLoginWhere, text: string): Promise<boolean>;
  /** The login card (link, device code or QR); throws when it cannot be sent. */
  card(app: App, where: AiLoginWhere, name: string, text: string, reply: AccountLoginReply, meanwhile?: boolean): Promise<void>;
};

declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    aiLoginCards: AiLoginChannel;
  }
}

export const aiLoginChannel = (): AiLoginChannel | undefined => extensions("aiLoginCards")[0];
