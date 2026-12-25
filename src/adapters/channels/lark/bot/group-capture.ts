import { one } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { refused } from "../../../../kernel/identity/capture/rules.ts";
import { chatBinding } from "../../../../kernel/identity/capture-space.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { chatCapture, knownChat, wantsIngest, type ChatCapture } from "../personal/chats.ts";
import { messageText, type LarkMessage, type persistChatMessages } from "../messages/lark-messages.ts";
import { HEARD, noteChecks } from "../../../../kernel/identity/capture/checks.ts";
import { hear, labelsNow } from "../personal/screen.ts";
import { MaterialHeld } from "../../../../kernel/identity/capture/screen.ts";
import type { Inbound } from "./messages.ts";

type Asked = Pick<Inbound, "chatId" | "senderId" | "mentions" | "topicId" | "parentId" | "rootId">;

/** Whether the owner opened this topic, or spoke or was @-ed in it, as far as it is stored. */
async function ownerInTopic(app: App, m: Asked, owner: string) {
  if (!m.topicId) return false;
  const at = `%"${owner}"%`;
  // The message a topic was opened from was stored before it had a topic.
  return !!await one(app.db, "select 1 from lark_messages where message_id in (?, ?) and (sender_kind = 'owner' or mentions like ?) limit 1", m.rootId ?? "", m.parentId ?? "", at)
    || !!await one(app.db, "select 1 from lark_messages where chat_id = ? and thread_id = ? and (sender_kind = 'owner' or mentions like ?) limit 1", m.chatId, m.topicId, at);
}

/** One group message as the bot heard it, in the shape capture stores. */
export const heardMessage = (m: Inbound): LarkMessage => ({
  message_id: m.messageId, chat_id: m.chatId, msg_type: m.type ?? "text",
  // The record reads `@名字`, not the event's `@_user_1` placeholders: who someone turned to is what
  // the next turn's context has to show (“@小李 你要的是哪种？” handed the question to 小李).
  content: m.text.replace(/@_user_\d+/g, (key) => (m.mentionNames?.[key] ? `@${m.mentionNames[key].name}` : key)),
  raw_content: m.raw, create_time: m.createTime, thread_id: m.topicId, parent_id: m.parentId, root_id: m.rootId,
  sender: { id: m.senderId, name: m.senderName, sender_type: m.fromApp ? "app" : "user" }, mentions: m.mentions.map((id) => ({ id })),
  ...(m.screened?.covered ? { covered: true as const } : {}),
});

/** What goes with storing it, for persistChatMessages. */
type Storing = Pick<Parameters<typeof persistChatMessages>[1], "scope" | "scopeBy" | "keeps" | "labels" | "quotes">;
const boundTo = async (app: App, chatId: string) => { const bound = await chatBinding(app, "lark", chatId); return bound && (await findSpace(app, bound))?.kind !== "personal" ? bound : undefined; };

/**
 * The message as the plugins turned on for this chat leave it (personal/screen.ts), looked at before it parts into the
 * record, rules and “有人找你”. Null: one left it out, or has to look and does not answer. Then none of them gets it
 * now; it is on record by its id and read again once the plugin is back (hooks/materials.ts).
 */
export async function heardIn(app: App, m: Inbound, owner: string | undefined, name: string): Promise<Inbound | null> {
  const bound = await boundTo(app, m.chatId), { userId } = await hostAccount(app);
  const does = bound ? null : await (await chatCapture(app, userId))(await knownChat(app, m.chatId, name));
  const said = heardMessage(m);
  const heard = await hear(app, { userId: bound ? null : userId, chatId: m.chatId, name, does, space: async () => bound ?? (await does!.place()).spaceId, messages: [said] }).catch(async (e) => {
    if (!(e instanceof MaterialHeld)) throw e;
    // Nobody hands it to the bot again: read by its id once the plugin is back (context/sources/filter/redo.ts).
    await noteChecks(app, { userId: bound ? null : userId, channel: "lark", kind: HEARD, target: m.chatId, messageId: m.messageId, name }, [{ moment: "collect", by: e.filter, label: e.label, result: "held", space: bound ?? (await does!.place()).spaceId }]);
    return null;
  });
  const [kept] = heard?.messages ?? [];
  if (!heard || !kept) return null;
  return { ...m, ...(kept.covered ? { text: messageText(kept), raw: undefined } : {}), screened: { covered: !!kept.covered, store: heard.policy(kept, "ingest") === "store", scope: heard.scope, ...heard.store } };
}

/**
 * What the bot keeps of a message in a group it is in: what the owner's capture does with that chat and message
 * (personal/chats.ts), one message being the batch. Rules, 关注 and answers get the event whatever comes out.
 * A group bound to a team space is the team's own material: kept and read whole. `capture`: what goes with storing it.
 */
export async function keptOf(app: App, m: Inbound, owner: string | undefined, name: string): Promise<{ store: boolean; ingest: boolean; capture?: ChatCapture; storing: Storing }> {
  const bound = await boundTo(app, m.chatId), { scope, store: only } = m.screened ?? { scope: null, store: false };
  const seen = m.screened ? { labels: m.screened.labels, quotes: m.screened.quotes } : await labelsNow(app, { userId: bound ? null : (await hostAccount(app)).userId, chatId: m.chatId, name, messages: [heardMessage(m)] });
  if (bound) return { store: true, ingest: !only, storing: seen };
  const his = await (await chatCapture(app, (await hostAccount(app)).userId))(await knownChat(app, m.chatId, name)), capture = { ...his, ...(scope ? his.lean(scope) : {}) };
  const storing = { ...seen, scope: capture.said, scopeBy: capture.scopeBy, keeps: capture.keeps };
  const d = await capture.of(heardMessage(m));
  const asked = !!owner && m.mentions.includes(owner);
  if (d.value === "skip") {
    // As the owner's capture searches them out (captureMentions): an @ of the owner, unless he said not to keep it.
    const keep = asked && !refused(d);
    if (!keep) await capture.note(capture.policy.value === "skip" ? undefined : heardMessage(m));
    return { store: keep, ingest: keep && !only, capture, storing };
  }
  return { store: true, ingest: !only && wantsIngest(d.value, asked || (!!owner && (m.senderId === owner || await ownerInTopic(app, m, owner)))), capture, storing };
}
