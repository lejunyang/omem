// 改稿发的新版：正文下面两个按钮选哪版更好。点过的打勾，卡片一直能点，可以改选。
import type { App } from "../../../../core/app.ts";
import { HttpError } from "../../../../core/util.ts";
import { answerVersions } from "../../../../kernel/channels/answer-versions.ts";
import { pairAnswerShown } from "../../../../loops/chat/pair/pair-scout.ts";
import { currentBot } from "../bot-context.ts";
import { rawCard, type CardActionContext } from "../bot/actions/shared.ts";
import { cardFor, type AnswerExtras } from "../messages/answer.ts";
import { recordInteraction, updateLarkCard, type CardButton, type Interaction } from "../messages/lark-send.ts";

export const rewriteButtons = (chosen?: string): CardButton[] => (["revised", "original"] as const).map(value =>
  ({ text: `${chosen === value ? "✓ " : ""}${answerVersions().labels[value]}`, value, style: chosen === value ? "primary" : "default" }));

export function rewriteChoice(app: App, at: Pick<Interaction, "chatId" | "conversationId" | "runId">, checkId: string, note: string | undefined): AnswerExtras {
  return { buttons: rewriteButtons(), posted: (messageId, markdown) =>
    recordInteraction(app, { ...at, messageId, purpose: "pair-rewrite", allowed: [], payload: { checkId, markdown, note } }) };
}

/** 原回答下面那行“触发了改写”：没改成时就地换掉。 */
export function rewriteLine(app: App, runId: string | null | undefined, note: string | undefined): AnswerExtras | undefined {
  const bot = currentBot();
  return runId && note ? { posted: (messageId, markdown) => pairAnswerShown(app, runId, note, line => updateLarkCard(messageId, cardFor(markdown, line), bot)) } : undefined;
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
