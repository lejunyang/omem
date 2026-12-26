import type { App } from "../../core/app.ts";
import { extensions } from "../modules/extension-points.ts";

/** 机器人发的一条消息之后怎么样了：`disliked` 有人回了负面表情，`recalled` 被撤回了。`by` 认不出是哪位用户时为 null。 */
export type MessageFeedback = { channel: string; messageId: string; what: "disliked" | "recalled"; by: string | null };

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints { messageFeedback: (app: App, feedback: MessageFeedback) => unknown }
}

export async function messageFeedback(app: App, feedback: MessageFeedback) {
  for (const heard of extensions("messageFeedback")) await heard(app, feedback);
}
