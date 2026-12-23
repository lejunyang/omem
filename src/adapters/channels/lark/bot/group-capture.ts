import { one } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { refused } from "../../../../kernel/identity/capture/rules.ts";
import { chatBinding } from "../../../../kernel/identity/capture-space.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { chatCapture, knownChat, wantsIngest, type ChatCapture } from "../personal/chats.ts";
import type { LarkMessage } from "../messages/lark-messages.ts";
import type { Inbound } from "./messages.ts";

type Asked = Pick<Inbound, "chatId" | "senderId" | "mentions" | "topicId" | "parentId" | "rootId">;

/** Whether the owner opened this topic, or spoke or was @-ed in it, as far as it is stored. */
function ownerInTopic(app: App, m: Asked, owner: string) {
  if (!m.topicId) return false;
  const at = `%"${owner}"%`;
  // The message a topic was opened from was stored before it had a topic.
  return !!one(app.db, "select 1 from lark_messages where message_id in (?, ?) and (sender_kind = 'owner' or mentions like ?) limit 1", m.rootId ?? "", m.parentId ?? "", at)
    || !!one(app.db, "select 1 from lark_messages where chat_id = ? and thread_id = ? and (sender_kind = 'owner' or mentions like ?) limit 1", m.chatId, m.topicId, at);
}

/** One group message as the bot heard it, in the shape capture stores. */
export const heardMessage = (m: Inbound): LarkMessage => ({
  message_id: m.messageId, chat_id: m.chatId, msg_type: m.type ?? "text",
  // The record reads `@名字`, not the event's `@_user_1` placeholders: who someone turned to is what
  // the next turn's context has to show (“@小李 你要的是哪种？” handed the question to 小李).
  content: m.text.replace(/@_user_\d+/g, (key) => (m.mentionNames?.[key] ? `@${m.mentionNames[key].name}` : key)),
  raw_content: m.raw, create_time: m.createTime, thread_id: m.topicId, parent_id: m.parentId, root_id: m.rootId,
  sender: { id: m.senderId, name: m.senderName, sender_type: m.fromApp ? "app" : "user" }, mentions: m.mentions.map((id) => ({ id })),
});

/**
 * What the bot keeps of a message in a group it is in: what the owner's capture does with that chat and message
 * (personal/chats.ts), one message being the batch. Rules, 关注 and answers get the event whatever comes out.
 * A group bound to a team space is the team's own material: kept and read whole. `capture`: what goes with storing it.
 */
export function keptOf(app: App, m: Inbound, owner: string | undefined, name: string): { store: boolean; ingest: boolean; capture?: ChatCapture } {
  const bound = chatBinding(app, "lark", m.chatId);
  if (bound && findSpace(app, bound)?.kind !== "personal") return { store: true, ingest: true };
  const capture = chatCapture(app, hostAccount(app).userId)(knownChat(app, m.chatId, name));
  const d = capture.of(heardMessage(m));
  const asked = !!owner && m.mentions.includes(owner);
  if (d.value === "skip") {
    // As the owner's capture searches them out (captureMentions): an @ of the owner, unless he said not to keep it.
    const keep = asked && !refused(d);
    if (!keep) capture.note(capture.policy.value === "skip" ? undefined : heardMessage(m));
    return { store: keep, ingest: keep, capture };
  }
  return { store: true, ingest: wantsIngest(d.value, asked || (!!owner && (m.senderId === owner || ownerInTopic(app, m, owner)))), capture };
}
