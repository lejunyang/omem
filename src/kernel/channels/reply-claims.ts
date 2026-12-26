// The extension point of a channel's incoming replies (src/adapters/channels/lark/bot/lark-bot.ts): a reply under a
// message a module sent (a prototype version's message) may be the module's to keep, not a question for
// the assistant.
import type { App } from "../../core/app.ts";

/** A reply a module took: who sent it, its words, and its images fetched on demand. */
export type ClaimedReply = {
  messageId: string;
  parentId: string;
  rootId?: string;
  /** The omem user who sent it, when the sender is one. */
  userId: string | null;
  senderName: string;
  text: string;
  images(): Promise<{ data: Uint8Array; name: string }[]>;
};

/** 群里的引用回复或话题发言。at 是消息的发送时间（毫秒）。 */
export type GroupAnswer = {
  chatId: string;
  messageId: string;
  parentId?: string;
  rootId?: string;
  topicId?: string;
  userId: string;
  text: string;
  at: number;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    /** 模块问到具体的人时，可以直接收下他的回答。 */
    groupAnswers: {
      enabled(app: App): boolean | Promise<boolean>;
      take(app: App, answer: GroupAnswer): Promise<boolean>;
    };
    /**
     * `owns`: whether a reply under `parentId` (or in the thread of `rootId`) is the module's; then the
     * channel hands it to `take` and stops there. `take` returns true when it kept something (the
     * channel marks the message done).
     */
    replyClaims: {
      owns(app: App, at: { parentId: string; rootId?: string }): Promise<boolean>;
      take(app: App, reply: ClaimedReply): Promise<boolean>;
    };
  }
}
