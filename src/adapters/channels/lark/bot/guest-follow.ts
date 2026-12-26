import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { requireGuestSpec } from "../../../../kernel/agent/prompt/specs.ts";
import { resolveCitations } from "../../../../kernel/channels/common.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import type { ExtensionPoints } from "../../../../kernel/modules/extension-points.ts";
import { withBot } from "../bot-context.ts";
import { draftReplyCard } from "../cards/draft-reply.ts";
import { openSituationDraft } from "../cards/situation-drafts.ts";
import { chatSpace } from "../lark-personal.ts";
import { larkMainIds } from "../identity/open-id.ts";
import { groupName } from "../messages/lark-watch.ts";
import { messagesBetween, transcript } from "./guest-transcript.ts";
import { larkUser } from "./lark-bots.ts";
import { askAsGuest } from "./lark-guest.ts";

const span = async (app: App, chatId: string, after?: string, until?: string) =>
  transcript(app, await messagesBetween(app, chatId, after ? Date.parse(after) : 0, until ? Date.parse(until) : Date.now()));

/**
 * 持续跟进先由访客档案答（src/loops/situations/guest/stage.ts）在飞书这边要用的几件事。都用主机器人：
 * 它在群里，成员的 open_id 也按它记。
 */
export const guestFollow: NonNullable<ExtensionPoints["situationChats"]["guest"]> = {
  async person(app, senderId) {
    // 采集和机器人看到的 open_id 不同，按 lark_people 对上，不按名字猜。
    const p = await one<{ bot: string | null; cli: string | null; user: string | null }>(app.db,
      "select bot_open_id bot,cli_open_id cli,user_id user from lark_people where bot_open_id=? or cli_open_id=? limit 1", senderId, senderId);
    const id = p?.bot ?? senderId;
    return { id, ids: [...new Set([senderId, id, p?.cli, p?.user].filter((v): v is string => !!v))], userId: await larkUser(app, { open_id: id }, "main") };
  },
  transcript: span,
  async ask(app, q) {
    const spec = requireGuestSpec(app, q.spec);
    // 整段都给：会话接不上时（换了模型、过了闲置时间）也看得到前面说过什么。
    const before = await span(app, q.chatId, undefined, q.since ?? q.until);
    const since = q.since && await span(app, q.chatId, q.since, q.until);
    return (await askAsGuest(app, {
      chatId: q.chatId, chatType: "group", chatName: await groupName(app, q.chatId) ?? undefined, messageId: q.messageId,
      senderId: q.asker.id, senderName: q.asker.name, fromApp: false, text: q.said,
      context: [before, since && `—— 上次答复之后 ——\n${since}`].filter(Boolean).join("\n"),
      groupSpace: await chatSpace(app, "lark", q.chatId), guestSpec: q.spec, bot: "main", note: q.note, follow: q.instanceId,
    }, spec))?.id ?? null;
  },
  post: (app, q) => withBot("main", async () => {
    const shown = await resolveCitations(app, q.text, { runId: q.runId, chatId: q.chatId });
    const markdown = shown.includes(`<at id=${q.asker.id}>`) ? shown : `<at id=${q.asker.id}></at> ${shown}`;
    if (!q.draft) {
      const { answerNote, postBotAnswer } = await import("./messages.ts");
      return { messageId: await postBotAnswer(app, q.runId, { chatId: q.chatId }, markdown, await answerNote(app, q.runId)) };
    }
    const owner = larkMainIds(app).ownerOpenId;
    if (!owner) throw new HttpError(400, "草稿需要知道本人的飞书 open_id（lark.ownerOpenId）");
    const target = { chatId: q.chatId, bot: "main" };
    await openSituationDraft(app, { conversationId: q.conversationId, runId: q.runId, to: owner,
      payload: { target, content: { markdown }, situationChat: q.chatId, reviewerId: (await hostAccount(app)).userId },
      card: revision => draftReplyCard(app, { chat: q.chatId, target, preview: shown, deliveryNote: "", member: null, revision, situationName: q.situationName }) });
    return null;
  }),
};
