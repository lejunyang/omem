import type { App } from "../../core/app.ts";
import type { ChannelInstance } from "./contract.ts";
import type { RunAudience } from "../identity/run-scope.ts";
import { extensions } from "../modules/extension-points.ts";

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
  ofRun(app: App, runId: string): RunReaction[];
  textOfRun(app: App, runId: string): string;
  stats(app: App, days: number, viewer: RunAudience): FeedbackStats;
  negative(app: App, userId: string, since: string, limit: number): NegativeReaction[];
  positiveCount(app: App, userId: string, since: string): number;
};

export type CitationPosition = { messageId: string; position: number };
export type CitationPositions = {
  channel: string;
  fetch(app: App, userId: string, messageIds: string[]): Promise<CitationPosition[]>;
};

export type GuestPolicy = {
  channel: string;
  spaces(app: App, groupSpace?: string): string[];
  emptySpace(app: App): string;
  takeAsk(app: App, senderId: string, messageId: string): boolean;
  answersGroupAsk(app: App, userId: string | null): boolean;
};

export type ThreadContext = {
  channel: string;
  thread(app: App): NonNullable<ChannelInstance["thread"]>;
};

export type KnowledgeReads = {
  channel: string;
  readsSince(app: App, since: string): string;
};

export type GuestIdentity = {
  channel: string;
  userOf(app: App, senderId: string | undefined, bot: string | undefined): string | null;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    runFeedback: RunFeedback;
    citationPositions: CitationPositions;
    guestPolicy: GuestPolicy;
    guestIdentity?: GuestIdentity;
    knowledgeReads?: KnowledgeReads;
    threadContext?: ThreadContext;
  }
}

export const runFeedbackHandlers = (): RunFeedback[] => extensions("runFeedback");
export const citationPositionHandlers = (): CitationPositions[] => extensions("citationPositions");
export const guestPolicyHandlers = (): GuestPolicy[] => extensions("guestPolicy");
export const guestIdentityOf = (channel: string) => extensions("guestIdentity").find(handler => handler?.channel === channel);

export const knowledgeReadHandlers = () => extensions("knowledgeReads");

export const threadContextHandlers = () => extensions("threadContext");
