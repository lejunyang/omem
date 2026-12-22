import { one } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { chatSettings } from "../../../../kernel/agent/session/threads.ts";
import { chatBinding } from "../../../../kernel/identity/capture-space.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { capturePolicyFor, wantsIngest, type ChatKind } from "../personal/chats.ts";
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

/**
 * What the bot keeps of a message in a group it is in: the policy the owner's capture follows for that chat
 * (personal/chats.ts), one message being the batch. Rules, 关注 and answers get the event whatever comes out.
 * A group bound to a team space is the team's own material: kept and read whole.
 */
export function keptOf(app: App, m: Asked, owner: string | undefined): { store: boolean; ingest: boolean } {
  const bound = chatBinding(app, "lark", m.chatId);
  if (bound && findSpace(app, bound)?.kind !== "personal") return { store: true, ingest: true };
  const seen = one<{ kind: string; muted: number }>(app.db, "select kind, muted from lark_cursors where chat_id = ?", m.chatId);
  const policy = capturePolicyFor(app, { chatId: m.chatId, kind: (seen?.kind as ChatKind) || "group", muted: !!seen?.muted }, hostAccount(app).userId);
  const asked = !!owner && m.mentions.includes(owner);
  if (policy === "skip") {
    // As the owner's capture searches them out (captureMentions): an @ of the owner, unless this very chat is set not to be read.
    const keep = asked && chatSettings(app, "lark-capture", m.chatId).policy !== "skip";
    return { store: keep, ingest: keep };
  }
  return { store: true, ingest: wantsIngest(policy, asked || (!!owner && (m.senderId === owner || ownerInTopic(app, m, owner)))) };
}
