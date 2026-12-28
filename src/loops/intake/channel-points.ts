import type { App } from "../../core/app.ts";
import { extensions, extend } from "../../kernel/modules/extension-points.ts";
import type { IntakeQuestion } from "./listen-meetings.ts";
import type { ListenContext } from "./listen.ts";

export type WatchOptions = { spec: string; on: "all" | "mention" | "keyword"; pattern?: string; reply: "none" | "draft" | "auto"; note?: string };

export type WatchChannel = {
  id: string;
  label: string;
  watch(app: App, userId: string, chatId: string, options: WatchOptions): Promise<ListenContext>;
  unwatch(app: App, userId: string, idOrChat: string): Promise<number>;
  groupName(app: App, chatId: string): string | Promise<string>;
  seedContext(app: App, context: ListenContext): Promise<number>;
  captureNow(app: App, userId: string, chatId: string, name: string): Promise<number>;
  defaultPrefilter?(app: App): boolean;
  prefilter?(app: App, conversationId: string, batch: { id?: string; text: string; meta: Record<string, unknown> }[], signal?: AbortSignal, log?: { ref: string; reason: (text: string) => void; screening?: () => unknown }): Promise<string | null>;
  /** Meeting access supplied by the channel; event reads retain its account restrictions. */
  meetings?: MeetingChannel;
  /** Private intake questions, including the channel's ephemeral delivery. */
  intakeCards?: IntakeCards;
  /** Captured groups offered on the watch page, in the adapter's existing order and limit. */
  capturedGroups?(app: App): { id: string; name: string }[] | Promise<{ id: string; name: string }[]>;
  /** Whether the main bot is in the group; independent of the person's read access. */
  botInGroup?(app: App, chatId: string): Promise<boolean>;
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { watchChannels: WatchChannel }
}

export function registerWatchChannel(module: string, channel: WatchChannel) {
  extend(module, "watchChannels", channel);
}

export function watchChannels(): WatchChannel[] {
  return extensions("watchChannels");
}

export function watchChannel(id: string): WatchChannel | null {
  return watchChannels().find(channel => channel.id === id) ?? null;
}

export type MeetingPlan = import("./listen-meetings.ts").MeetingPlan;
export type MeetingRow = { meeting_id: string; meeting_no: string | null; topic: string; status: string; plan: string | null; chat_id: string | null; chat_name: string | null; started_by: string | null; owner_in: number; ended_at: string | null; context_id?: string | null; space_id: string | null; source_id?: string | null; answers?: string | null; bots: string };
export type MeetingChannel = {
  wanted(app: App): boolean;
  attendedMeeting?(app: App, userId: string, sourceId: string): Promise<MeetingRow | null>;
  meetingRow(app: App, id: string): MeetingRow | undefined | Promise<MeetingRow | undefined>;
  findMeetingRow(app: App, id: string): MeetingRow | undefined | Promise<MeetingRow | undefined>;
  startListenPlan(app: App, id: string, plan: MeetingPlan): Promise<string | null>;
  setMeetingAnswers(app: App, id: string, answers: string): unknown;
  meetingLine(app: App, id: string, key: string): import("./meeting-answers.ts").AnswerLine | null | Promise<import("./meeting-answers.ts").AnswerLine | null>;
  meetingLinesText(app: App, id: string, limit: number): string | Promise<string>;
  sendMeetingMessage(app: App, id: string, bot: string, text: string): Promise<unknown>;
  sendMeetingReaction(app: App, id: string, bot: string, reaction: string): Promise<unknown>;
  guest(app: App, input: Record<string, unknown>): { runId: string; result: Promise<{ answer?: string; why: string }> } | { why: string } | Promise<{ runId: string; result: Promise<{ answer?: string; why: string }> } | { why: string }>;
};
/** Opaque message values passed back to the channel that supplied them. */
export type IntakeContent = { text: string } | { markdown: string; title?: string; note?: string } | { card: Record<string, unknown> } | { image: string } | { file: string } | { post: { markdown: string; title?: string; mentions: string[] } };
export type IntakeTarget = { chatId?: string; userId?: string; userIdType?: "open_id" | "user_id"; replyTo?: string; inThread?: boolean; uuid?: string; bot?: string | null; purpose?: "answer" | "card" | "notification" | "progress"; runId?: string | null; conversationId?: string | null; onReplyGone?: "chat" | "fail" };
export type IntakeDelivery = { onlyTo?: { name: string; id: string }[]; urgent?: { name: string; id: string }[] };
export type IntakeCards = {
  render(purpose: string, data: Record<string, unknown>): Record<string, unknown>;
  send(app: App, input: IntakeQuestion, chatId: string | null): Promise<{ messageId: string; inGroup: boolean }>;
  ownerCard(app: App, userId: string, chatId: string | null, card: Record<string, unknown>, purpose: string, payload: Record<string, unknown>, conversationId: string | null, runId: string | null): Promise<{ messageId: string; inGroup: boolean }>;
  deliver(target: IntakeTarget, content: IntakeContent, delivery?: IntakeDelivery): Promise<{ messageId: string }>;
};

/** Business-owned card decisions; adapters keep transport and rendering. */
export type IntakeCardBehavior = {
  decide(app: App, payload: Record<string, unknown>, action: string, form: Record<string, unknown> | null, by: string): Promise<Record<string, unknown>>;
};
export const intakeCardBehaviors = new Map<string, IntakeCardBehavior>();
export const WATCH_DROP_REASONS = { "not-ours": "不该回", "owner-decides": "该我来定", wrong: "结论不对或没依据", useless: "没帮上忙", self: "我自己回" } as const;
export type { IntakeQuestion, ListenContext };
export type { DraftPayload } from "./meeting-answers.ts";
export type { WatchDraft } from "./watch-trial.ts";
