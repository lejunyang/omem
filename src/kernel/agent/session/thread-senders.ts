import type { App } from "../../../core/app.ts";
import type { Thread } from "./threads.ts";

export function recoveryAddress(t: Thread) {
  return { channel: t.channel, spaceId: t.spaceId, threadOwner: t.userId, key: t.key, topic: t.settings.lastTopicId ?? null, group: t.settings.group ?? null };
}
export type RecoveryAddress = ReturnType<typeof recoveryAddress>;

/** `messageId`: the omem message being sent, for channels that note what it became on their side. */
type Sender = (thread: Thread, markdown: string, meta: Record<string, unknown>, messageId: string, recovery?: {
  userId: string; recheck: () => boolean;
}) => Promise<void>;
const senders = new Map<string, Sender>();
type SenderBinding = (app: App, userId: string) => string | null;
const senderBindings = new WeakMap<Sender, SenderBinding>();

/** Channels register how to post into one of their threads (chat, topic). */
export function registerThreadSender(channel: string, send: Sender, binding?: SenderBinding) {
  senders.set(channel, send);
  if (binding) senderBindings.set(send, binding);
  return () => { if (senders.get(channel) === send) senders.delete(channel); };
}

export type BoundGroupNotice = { address: RecoveryAddress; senderBinding: string; replyTo: string | null };

/** Only a currently connected transport can prove this exact group notification's source. */
export function bindGroupNotice(app: App, thread: Thread): BoundGroupNotice | null {
  if (thread.channel !== "lark" || !thread.key || thread.settings.group !== true) return null;
  const sender = senders.get(thread.channel);
  const senderBinding = sender && senderBindings.get(sender)?.(app, thread.userId);
  if (!senderBinding) return null;
  const hasTopic = !!(thread.settings.lastTopicId ?? thread.key.split("#")[1]);
  const replyTo = hasTopic ? thread.settings.lastMessageId : null;
  if (hasTopic && !replyTo) return null;
  return { address: recoveryAddress(thread), senderBinding, replyTo: replyTo ?? null };
}

export const threadSender = (channel: string) => senders.get(channel);
export const threadSenderBinding = (send: Sender) => senderBindings.get(send);
