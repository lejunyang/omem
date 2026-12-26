import { deliverAnswer } from "../messages/answer.ts";
import { currentBot, withBot } from "../bot-context.ts";
import type { App } from "../../../../core/app.ts";
import { one, oneAtATime, dbTurnAtFirstQuery, dbTurn } from "../../../../core/db.ts";
import { buildCard, reactLark, sendLark, unreactLark, updateLarkCard } from "../messages/lark-send.ts";

import { getRun, setRunOutput } from "../../../../kernel/agent/run/runs.ts";
import { cotEvent, cotFailedFor, startCot } from "./lark-cot.ts";

/** Character budget for interim progress lines only. */
const CARD_TEXT_MAX = 18000;

/**
 * The one card a running turn has in Feishu: the fallback status card, or the card its first `say`
 * opened. What the turn says on the way is appended to it and the answer replaces all of it, so a
 * long turn leaves one message, not a trail of them.
 */
export async function turnCard(app: App, runId: string): Promise<string | null> {
  const id = (await one<{ c: unknown }>(app.db, "select json_extract(output, '$.larkTurnCard') c from runs where id = ?", runId))?.c;
  return typeof id === "string" && id ? id : null;
}
export async function setTurnCard(app: App, runId: string, messageId: string | null) {
  await setRunOutput(app, runId, { larkTurnCard: messageId });
}

/** What a turn said so far, oldest first; when it outgrows one card the oldest lines go. */
export function sayCard(lines: { at: string; markdown: string }[], timeZone?: string, ended = false) {
  const clock = (at: string) => new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at));
  const shown = lines.map((l) => `**${clock(l.at)}** ${l.markdown.trim()}`);
  let dropped = 0;
  while (shown.length > 1 && shown.reduce((n, t) => n + t.length, 0) > CARD_TEXT_MAX) { shown.shift(); dropped++; }
  // A turn that ended without its own answer keeps what it said; the notice about it is a message of its own.
  return buildCard({ title: ended ? "没做完" : "处理中", color: ended ? "grey" : "wathet", blocks: [
    ...(dropped ? [{ note: `更早的 ${dropped} 条已省略` }] : []),
    ...shown.map((markdown) => ({ markdown: markdown.slice(0, CARD_TEXT_MAX) })),
    { note: ended ? "这一轮没做完，说明见下面的回复" : "还在处理，做完后这里换成最终回答" },
  ] });
}

/** A fallback status card; reasoning and partial answers belong only in the native bubble. */
export type Progress = { messageId: string; finish(answer: string, note?: string): Promise<string>; fail(message: string, delivery?: boolean): Promise<void> };

export async function startProgress(app: App, at: { chatId?: string; messageId: string; inThread: boolean }, runId: string, react = true): Promise<Progress> {
  const started = Date.now();
  const bot = currentBot();
  let reaction: string | undefined;
  try {
    if (react) reaction = await reactLark(at.messageId, "OnIt");
  } catch {}
  // The turn already spoke on a card of its own: that one is the status card too.
  const spoken = await turnCard(app, runId);
  const sent = spoken ? { messageId: spoken } : await sendLark({ chatId: at.chatId, replyTo: at.messageId, inThread: at.inThread, purpose: "progress", runId }, { card: buildCard({
    title: "处理中", color: "wathet", blocks: [{ markdown: "思考气泡暂不可用，任务仍在处理。完成后这里显示结果。" }, { note: `id ${runId}` }],
  }) });
  if (!spoken) await setTurnCard(app, runId, sent.messageId);
  const close = async () => {
    if (reaction) await unreactLark(at.messageId, reaction).catch(() => {});
  };
  return {
    messageId: sent.messageId,
    finish: (answer: string, extra?: string) => withBot(bot, async () => {
      await close();
      const secs = Math.round((Date.now() - started) / 1000);
      const holder = await deliverAnswer(app, { chatId: at.chatId, replyTo: at.messageId, inThread: at.inThread, runId, uuid: `reply-${runId}` }, sent.messageId, answer, [extra, `${secs} 秒`].filter(Boolean).join(" · "));
      await setTurnCard(app, runId, null);
      await reactLark(at.messageId, "DONE").catch(() => {});
      return holder;
    }),
    fail: (message: string, delivery = false) => withBot(bot, async () => {
      await close();
      await updateLarkCard(sent.messageId, buildCard({ title: delivery ? "结果暂未送达" : "没有完成", color: delivery ? "orange" : "red", blocks: [{ markdown: message.slice(0, 4000) }, { note: `id ${runId}` }] })).catch(() => {});
    }),
  };
}

/**
 * Own all asynchronous presentation work so a late card/reaction is settled with the answer.
 * `bubble: false` (settings → 思考气泡 off, or not the owner's own message under `own`): only the
 * "on it" reaction, no thinking bubble and no fallback card; the answer is posted as a reply.
 */
export async function startReplyProgress(app: App, at: { chatId: string; messageId: string; inThread: boolean }, runId: string, opts: { bubble?: boolean; fallbackCard?: boolean } = {}) {
  const bubble = opts.bubble !== false;
  // Updates come from run events (any context): they go through the bot that took the message.
  const bot = currentBot();
  let closed = false;
  let started = false;
  let working: string | undefined;
  let beginning: Promise<void> | undefined;
  let pending: Promise<Progress | null> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const fallback = () => {
    if (closed || pending || opts.fallbackCard === false) return;
    pending = withBot(bot, () => dbTurn(() => startProgress(app, at, runId, false))).catch(() => null);
  };
  const begin = async () => {
    if (closed || started) return;
    started = true;
    beginning = reactLark(at.messageId, "OnIt", bot).then((id) => { working = id; }).catch(() => {});
    if (!bubble) return;
    const native = await startCot(app, runId, { chatId: at.chatId, originMessageId: at.messageId, inThread: at.inThread, bot });
    if (!native) fallback();
    else {
      timer = setInterval(oneAtATime(async () => {
        if (!closed && cotFailedFor(runId) && (await getRun(app, runId)).status === "running") fallback();
      }), 15_000);
      timer.unref();
    }
  };
  const listener = (e: { type: string; runId?: string; status?: string; event?: { type: string; data: unknown } }) => dbTurnAtFirstQuery(async () => {
    if (closed || e.runId !== runId) return;
    if (e.type === "run" && e.status === "running") await begin();
    if (bubble && e.type === "run-event" && e.event) cotEvent(app, runId, e.event);
  });
  app.events.on("event", listener);
  if ((await getRun(app, runId)).status === "running") await begin();
  let closing: Promise<Progress | null> | undefined;
  return {
    close(): Promise<Progress | null> {
      if (closing) return closing;
      closed = true;
      if (timer) clearInterval(timer);
      app.events.off("event", listener);
      closing = (async () => {
        await beginning;
        const progress = await pending ?? null;
        if (working) await unreactLark(at.messageId, working, bot).catch(() => {});
        return progress;
      })();
      return closing;
    },
  };
}
