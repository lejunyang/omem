import { reviewOptions, type DecisionOption } from "../../kernel/asks/actions/options.ts";
import { personalSpaceId } from "../../core/users.ts";
import type { App } from "../../core/app.ts";
import { createAsk, registerAskHandler, type Ask } from "../../kernel/asks/asks.ts";
import { getRun, setRunOutput } from "../../kernel/agent/run/runs.ts";
import { truncate } from "../../core/util.ts";
import type { MentionInfo } from "./channel.ts";
import { mentionRecords } from "./reply-learn.ts";
import { ledger, requireMentionRun } from "./subject.ts";

/**
 * What a 有人找你 handling (or the fast look before it) leaves to the owner to decide, as a card with
 * the choices as buttons (docs/v2/loops/mentions.md “要你定”). It is an ask the host acts on (agents/asks.ts
 * `handler`), shown by the reminder's own notification (`notificationOnly`): one card, the reminder
 * with its buttons. A choice that has something to do after it (`then`), or the owner's own words,
 * starts the handling again with that as its next step (mentions.ts continueDecided) — in the same
 * session, with the same tools and limits as before: what needs the owner's approval still asks for
 * it, and a reply to the asker still goes out as the settings say. A choice with nothing after it
 * only settles the card, and the matter is no longer followed.
 */
export const MENTION_DECIDE = "mention-decide";

export type DecideOption = DecisionOption;
type Context = { handler: string; mentionRun: string; options: DecideOption[] };

/** The card's text: what the handler wrote, the question in bold, and what each choice sets off. */
function decisionBody(body: string, question: string, options: DecideOption[]) {
  const said = body.replace(/\s+/g, "").includes(question.replace(/\s+/g, ""));
  const does = options.filter((o) => o.then).map((o) => `- **${o.label}**：${o.then}`);
  return [body, said ? "" : `**${question}**`, does.join("\n")].filter(Boolean).join("\n\n");
}

/** Put the decision before the owner; the caller's notification (`askId`) shows it. */
export async function reviewMention(app: App, runId: string, m: MentionInfo, options: DecisionOption[]) {
  const userId = (await requireMentionRun(app, runId)).userId;
  const source = await getRun(app, runId);
  const chats = (m.channel ?? "lark") === "lark" && m.chatKind === "group" && m.reply !== "off" ? [m.chatId] : [];
  return reviewOptions(app, { userId, spaceId: source.spaceId ?? personalSpaceId(userId), chats, module: "mentions" }, options);
}

export async function askDecision(app: App, runId: string, m: MentionInfo, d: { title: string; body: string; question: string; options: DecideOption[]; links?: { text: string; url: string }[] }): Promise<Ask> {
  const userId = (await requireMentionRun(app, runId)).userId;
  const reviewed = d.options.some(o => o.operations) ? await reviewMention(app, runId, m, d.options.slice(0, 4)) : null;
  const options = d.options.slice(0, 4).map((o) => ({ label: truncate(o.label.trim(), 20), ...(o.then?.trim() ? { then: o.then.trim() } : {}) }));
  return createAsk(app, {
    runId,
    conversationId: null,
    userId,
    kind: "question",
    question: reviewed ? d.question + "\n\n" + reviewed.details : d.question,
    options: options.map((o) => ({ label: o.label })),
    // The owner may want something none of the choices says.
    allowText: true,
    context: { ...(reviewed && { cardPlans: reviewed.plans }), handler: MENTION_DECIDE, notificationOnly: true, mentionRun: runId, options, asker: m.senderName } satisfies Context & Record<string, unknown>,
    ui: { body: [decisionBody(d.body, d.question, options), reviewed?.details].filter(Boolean).join("\n\n"), ...(d.links?.length ? { links: d.links } : {}) },
  });
}

registerAskHandler(MENTION_DECIDE, async (app, ask, context) => {
  const c = context as Context;
  const option = ask.choice !== null && ask.choice !== undefined ? c.options[ask.choice] : undefined;
  const answer = ask.answer ?? "";
  const own = option ? (answer.startsWith(`${option.label}：`) ? answer.slice(option.label.length + 1).trim() : "") : answer.trim();
  const m = (await getRun(app, c.mentionRun)).input.mention as MentionInfo | undefined;
  if (!m) return;
  if (!option?.then && !own) {
    // Nothing for the assistant to do after it: the owner has it from here.
    for (const id of m.messageIds) await (await ledger(app, ask.userId)).handled({ event: id, actor: "mention", decision: "handed", verdict: "owner", runId: c.mentionRun, reason: `本人定了「${option?.label ?? answer}」，不用助手再做` });
    await mentionRecords().dropProblemOf(app, c.mentionRun, `本人定了「${option?.label ?? answer}」，不再跟`);
    return;
  }
  const text = [
    `你把「${ask.question}」交给本人定。`,
    option ? `本人选了「${option.label}」${own ? `，并补充：${own}` : ""}。` : `本人没有选给出的选项，回答的是：${own}`,
    option?.then ? `这个选项你当时写的做法是：${option.then}` : "",
  ].filter(Boolean).join("\n");
  const next = await (await import("./mentions.ts")).continueDecided(app, c.mentionRun, text);
  if (next) await setRunOutput(app, c.mentionRun, { decidedRun: next.id });
});
