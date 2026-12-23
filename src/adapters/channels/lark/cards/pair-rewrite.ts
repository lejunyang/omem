// 改稿发的新版：正文下面两个按钮选哪版更好。点过的打勾，卡片一直能点，可以改选。
import type { App } from "../../../../core/app.ts";
import { HttpError } from "../../../../core/util.ts";
import { answerVersions } from "../../../../kernel/channels/answer-versions.ts";
import { rawCard, type CardActionContext } from "../bot/actions/shared.ts";
import { cardFor, type AnswerButtons } from "../messages/answer.ts";
import { recordInteraction, type CardButton, type Interaction } from "../messages/lark-send.ts";

export const rewriteButtons = (chosen?: string): CardButton[] => (["revised", "original"] as const).map(value =>
  ({ text: `${chosen === value ? "✓ " : ""}${answerVersions().labels[value]}`, value, style: chosen === value ? "primary" : "default" }));

export function rewriteChoice(app: App, at: Pick<Interaction, "chatId" | "conversationId" | "runId">, checkId: string, note: string | undefined): AnswerButtons {
  return { buttons: rewriteButtons(), posted: (messageId, markdown) =>
    recordInteraction(app, { ...at, messageId, purpose: "pair-rewrite", allowed: [], payload: { checkId, markdown, note } }) };
}

export async function chooseRewrite({ app, inter, operatorUser, value }: CardActionContext) {
  const { checkId, markdown, note } = inter.payload as { checkId: string; markdown: string; note?: string };
  const chosen = value.action === "original" ? "original" : "revised";
  try { answerVersions().prefer(app, operatorUser(), checkId, chosen); }
  catch (e) {
    if (!(e instanceof HttpError)) throw e;
    return { toast: { type: "error", content: e.message } };
  }
  return { toast: { type: "success", content: `记下了：${answerVersions().labels[chosen]}` }, card: rawCard(cardFor(markdown, note, rewriteButtons(chosen))) };
}
