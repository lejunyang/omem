import type { App } from "../../core/app.ts";
import type { ChannelInstance } from "./contract.ts";
import type { RunAudience } from "../identity/run-scope.ts";
import { extensions, registeredExtensions } from "../modules/extension-points.ts";

export type FeedbackPolarity = "positive" | "negative" | "ack" | "neutral";
export type FeedbackActorKind = "owner" | "member" | "guest" | "bot";
export type RunReaction = {
  emoji: string; polarity: FeedbackPolarity; actor_kind: FeedbackActorKind; at: string; message_id: string;
};
export type FeedbackCounts = { positive: number; negative: number; ack: number; neutral: number };
export type FeedbackRow = { key: string; owner: FeedbackCounts; others: FeedbackCounts; guests: FeedbackCounts };
export type FeedbackStats = {
  days: number; since: string; total: FeedbackRow; byProfile: FeedbackRow[]; byModel: FeedbackRow[];
  lastReactionAt: string | null; botMessages: number;
};
export type NegativeReaction = {
  messageId: string; runId: string | null; emoji: string; actorKind: FeedbackActorKind; at: string;
  conversationId: string | null; answer: string;
};

export type RunFeedback = {
  channel: string;
  ofRun(app: App, runId: string): RunReaction[] | Promise<RunReaction[]>;
  textOfRun(app: App, runId: string): string | Promise<string>;
  stats(app: App, days: number, viewer: RunAudience): FeedbackStats | Promise<FeedbackStats>;
  /** For an authorized reader whose audience has no space restriction. */
  unrestrictedStats?(app: App, days: number): FeedbackStats | Promise<FeedbackStats>;
  negative(app: App, userId: string, since: string, limit: number): NegativeReaction[] | Promise<NegativeReaction[]>;
  positiveCount(app: App, userId: string, since: string): number | Promise<number>;
};

export type CitationPosition = { messageId: string; position: number };

export type GuestPolicy = {
  channel: string;
  spaces(app: App, groupSpace?: string): string[] | Promise<string[]>;
  emptySpace(app: App): string | Promise<string>;
  takeAsk(app: App, senderId: string, messageId: string): boolean | Promise<boolean>;
  answersGroupAsk(app: App, userId: string | null): boolean;
  ownerInChat?(app: App, chatId: string): Promise<boolean | null>;
  fullAccess?(app: App): boolean;
};

export type CaptureRouting = {
  channel: string;
  defaultSpace(app: App, userId: string): string;
  /** Conversation channels that share this capture route, including auxiliary bot identities. */
  matches?(channel: string): boolean;
  /** Ordered destination candidates; the kernel checks that each space still exists. */
  binding?(app: App, chatId: string): (string | undefined)[] | Promise<(string | undefined)[]>;
  bindings?(app: App, chatIds: string[]): Map<string, (string | undefined)[]> | Promise<Map<string, (string | undefined)[]>>;
  sourceUri?(chatId: string): string;
};

export type BatchScreen = {
  channel: string;
  screen(app: App, conversationId: string, batch: { id?: string; text: string; meta: Record<string, unknown> }[],
    signal?: AbortSignal, log?: { ref: string; reason(text: string): void }): Promise<string | null>;
};

export type RunBubble = {
  channel: string;
  end(app: App, runId: string, opts: { ok: boolean; quiet?: boolean }): Promise<void>;
};

export type ThreadContext = {
  channel: string;
  thread(app: App): NonNullable<ChannelInstance["thread"]>;
};

export type KnowledgeReads = {
  channel: string;
  readsSince(app: App, since: string): string | Promise<string>;
};

export type GuestIdentity = {
  channel: string;
  userOf(app: App, senderId: string | undefined, bot: string | undefined): string | null | Promise<string | null>;
};

/**
 * Which identity of a channel the current work speaks as, where the channel keeps that in the
 * async context instead of passing it everywhere (Feishu: which bot). `within` runs `fn` as the
 * identity the given conversation channel belongs to (`lark` → the main bot, `lark:<id>` → that one).
 */
export type ChannelScope = {
  channel: string;
  within<T>(channel: string, fn: () => T): T;
  /** The error a send that must arrive (registry.ts deliverTo) throws while this conversation channel has no instance. */
  unreachable?(channel: string): Error;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    runFeedback: RunFeedback;
    guestPolicy: GuestPolicy;
    captureRouting?: CaptureRouting;
    guestIdentity?: GuestIdentity;
    knowledgeReads?: KnowledgeReads;
    threadContext?: ThreadContext;
    channelScope?: ChannelScope;
    batchScreens?: BatchScreen;
    runBubbles?: RunBubble;
  }
}

export const runFeedbackHandlers = (): RunFeedback[] => extensions("runFeedback");
export const guestPolicyHandlers = (): GuestPolicy[] => extensions("guestPolicy");
export const guestPolicyOf = (channel: string): GuestPolicy | null =>
  guestPolicyHandlers().find(handler => handler.channel === channel) ?? null;
export const captureRoutingOf = (channel: string): CaptureRouting | null =>
  extensions("captureRouting").find(handler => handler?.channel === channel || handler?.matches?.(channel)) ?? null;
export const batchScreenHandlers = () => extensions("batchScreens");
export const runBubbleHandlers = () => extensions("runBubbles");
export const guestIdentityOf = (channel: string) => extensions("guestIdentity").find(handler => handler?.channel === channel);

export const knowledgeReadHandlers = () => extensions("knowledgeReads");

export const threadContextHandlers = () => extensions("threadContext");

const owns = (channel: string) => (h: ChannelScope | undefined): h is ChannelScope => !!h && (channel === h.channel || channel.startsWith(`${h.channel}:`));
const scopeOf = (channel: string) => extensions("channelScope").find(owns(channel));

/** Runs `fn` speaking as the identity this conversation channel belongs to. A channel without a scope: as is. */
export function withinChannel<T>(channel: string, fn: () => T): T {
  const scope = scopeOf(channel);
  return scope ? scope.within(channel, fn) : fn();
}

/**
 * Why a conversation channel cannot be reached: the channel's own words, or a generic line. Asked of every
 * registered scope, the modules that are off included: a channel switched off is the commonest reason.
 */
export const unreachableChannel = (channel: string): Error =>
  registeredExtensions("channelScope").map(r => r.handler).find(owns(channel))?.unreachable?.(channel) ?? new Error(`渠道 ${channel} 未连接`);

/** Runs `fn` as every channel's default identity, whatever the caller's async context was speaking as. */
export function withDefaultChannels<T>(fn: () => T): T {
  return extensions("channelScope").reduce<() => T>((next, h) => h ? () => h.within(h.channel, next) : next, fn)();
}
