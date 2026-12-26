import type { App } from "../../../../core/app.ts";
import { webBase, webLink } from "../../../../core/util.ts";
import { addRunEvent, getRun } from "../../../../kernel/agent/run/runs.ts";
import { larkErrorText } from "./lark-send.ts";

/** Feishu's data-loss check refused the text itself (a phone number in it): sent again as it is, it is refused every time. */
export const auditRefused = (e: unknown) => /\b230028\b|do NOT pass the audit/i.test(larkErrorText(e));

/** Mainland mobile numbers with their middle digits hidden. Digits inside an id (`ou_…`, `om_…`, a 19-digit item id) stay. */
export const maskPhones = (text: string) =>
  text.replace(/(?<!\w)((?:\+?86[- ]?)?1[3-9]\d)([- ]?)\d{4}\2(\d{4})(?!\w)/g, "$1****$3");

/** Where the text as it was written can be read: the conversation, else the run. */
async function original(app: App, at: { runId?: string | null; conversationId?: string | null }) {
  if (!webBase(app)) return "原文在网页的会话记录里。";
  const conversation = at.conversationId ?? (at.runId ? (await getRun(app, at.runId)).input.conversationId : undefined);
  const link = typeof conversation === "string" ? `#/ask/${encodeURIComponent(conversation)}` : at.runId ? `#/runs/${at.runId}` : null;
  return link ? `[在网页上看原文](${webLink(app, link)})` : "原文在网页的会话记录里。";
}

/**
 * Send a text; when the audit refuses it, once more with the phone numbers hidden, and when that is refused too,
 * a line saying so with a link in its place. Whoever is waiting always hears something, and nothing is sent again
 * as it was. `stage` names the attempt, so each gets an idempotency key of its own; `folded` is what `send` posts
 * along with the text (a digest's full record), for it to mask and leave out by the stage.
 */
export async function pastAudit<T>(app: App, at: { runId?: string | null; conversationId?: string | null; folded?: string }, markdown: string,
  send: (markdown: string, stage: "" | "masked" | "refused") => Promise<T>): Promise<T> {
  const note = async (text: string) => {
    console.warn(`[omem] ${text}（${at.runId ?? at.conversationId ?? "没有运行"}）`);
    if (at.runId) await addRunEvent(app, at.runId, "status", { text });
  };
  try {
    return await send(markdown, "");
  } catch (e) {
    if (!auditRefused(e)) throw e;
  }
  const masked = maskPhones(markdown);
  if (masked !== markdown || at.folded && maskPhones(at.folded) !== at.folded) try {
    const sent = await send(`${masked}\n\n飞书审核没放行原文，像手机号的数字已打码。${await original(app, at)}`, "masked");
    await note("飞书审核没放行这条回复，把像手机号的数字打码后发出");
    return sent;
  } catch (e) {
    if (!auditRefused(e)) throw e;
  }
  const sent = await send(`这条回复写好了，但飞书审核没放行，内容里可能有手机号这类敏感信息。${await original(app, at)}`, "refused").catch(e => {
    // Not recognised as a refusal any more: a caller wrapping this one does not go through the three again.
    throw auditRefused(e) ? new Error("飞书审核连说明也没放行") : e;
  });
  await note("飞书审核没放行这条回复，只发了一句说明和原文链接");
  return sent;
}
