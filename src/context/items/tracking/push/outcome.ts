import { extend } from "../../../../kernel/modules/extension-points.ts";
import { answerTeamLineReply } from "../../members/team-line-replies.ts";
import { CHANNEL } from "../report-chats.ts";
import { now } from "../../../../core/util.ts";
import { backToConfirm } from "./direct.ts";
import { anySent, postByMessage, setPost } from "./posts.ts";

/** 发出去以后：有没有人回应，有没有人不满意、被撤回（docs/v2/loops/team-tracking.md 5.5）。 */
extend("tracking", "groupAnswers", {
  enabled: anySent,
  // 回应记在那一条上；推进问的是具体的人，他的回答照问进度的办法记到事项上。
  async take(app, answer) {
    const p = await postByMessage(app, answer.parentId ?? "", answer.rootId ?? "");
    if (!p || p.chatId !== answer.chatId) return false;
    if (!p.outcome.reply) await setPost(app, p.id, { outcome: { ...p.outcome, reply: { by: answer.userId, at: now() } } });
    return p.kind === "nudge" && answerTeamLineReply(app, answer);
  },
});
extend("tracking", "messageFeedback", async (app, { channel, messageId, what, by }) => {
  const p = channel === CHANNEL ? await postByMessage(app, messageId) : null;
  if (!p || p.outcome[what]) return;
  await setPost(app, p.id, { outcome: { ...p.outcome, [what]: now() } });
  await backToConfirm(app, p, by ?? "host", what === "recalled" ? "被撤回了" : "有人回了负面表情");
  await app.emit({ type: "changed", entity: "space", id: p.spaceId });
});
