import type { App } from "../../../core/app.ts";
import { extend, extensions } from "../../modules/extension-points.ts";
import type { FirstLookInput, LookMessage } from "./first-look.ts";

export type CardBody = { title: string; subtitle?: string; color: string; blocks: Record<string, unknown>[] };
export type Buttons = { share?: boolean; continueDeep?: boolean; stop?: boolean; dismiss?: boolean };
export type CardPayload = { lookRunId: string; stage: "first" | "deep"; body: CardBody; buttons: Buttons; share: string; chatId: string; replyTo: string; bot?: string; ephemeral?: boolean; note?: string; source: FirstLookInput["source"] };
export const DIRECTION_FIELD = "direction";
export type CardDecision = { body: CardBody; buttons: Buttons; note?: string; toast: string; keepOpen: boolean };
export type FirstLookTarget = { bot?: string; runId: string } & (
  | { kind: "reply"; replyTo: string }
  | { kind: "ephemeral"; chatId: string; userId: string }
  | { kind: "dm"; chatId?: string; userId?: string }
);
export type FirstLookContent = { text: string } | { body: CardBody; buttons: Buttons; note?: string };
export type FirstLookInteraction = { chatId: string | null; conversationId: string | null; runId: string; allowed: string[]; payload: CardPayload; bot: string };

/** The rule chooses the recipient and buttons; the channel draws and delivers them. */
export type FirstLookChannel = {
  userId(app: App, userId: string, bot: string): string | null | Promise<string | null>;
  ownerInChat(app: App, chatId: string): Promise<boolean | null>;
  privateSuggestion?(messages: LookMessage[], text: string): CardBody;
  quote(messages: LookMessage[]): Record<string, unknown>;
  spec(body: CardBody, buttons: Buttons, note?: string): Record<string, unknown>;
  send(app: App, target: FirstLookTarget, content: FirstLookContent, interaction?: FirstLookInteraction): Promise<{ messageId: string; interactionId: string | null }>;
  reply(app: App, target: { replyTo: string; bot?: string; runId: string }, text: string): Promise<{ messageId: string }>;
  interaction(app: App, id: string): { id: string; status: string; payload: CardPayload; bot: string } | null | Promise<{ id: string; status: string; payload: CardPayload; bot: string } | null>;
  edit(messageId: string, body: CardBody, buttons: Buttons, note: string, bot: string): Promise<void>;
  close(app: App, id: string, by: string): unknown;
};
declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints { firstLookCards: FirstLookChannel }
}
export const firstLookChannel = () => extensions("firstLookCards")[0];
export function registerFirstLookChannel(module: string, channel: FirstLookChannel) {
  extend(module, "firstLookCards", channel);
}
