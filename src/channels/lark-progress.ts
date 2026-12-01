import { currentBot, withBot } from "../core/bot-context.ts";
import type { App } from "../core/app.ts";
import { buildCard, reactLark, sendLark, unreactLark, updateLarkCard } from "./lark-send.ts";

import { getRun } from "../agents/runs.ts";
import { cotEvent, cotFailedFor, startCot } from "./lark-cot.ts";

/** A fallback status card; reasoning and partial answers belong only in the native bubble. */
export type Progress = { messageId: string; finish(answer: string, note?: string): Promise<void>; fail(message: string, delivery?: boolean): Promise<void> };

export async function startProgress(_app: App, at: { messageId: string; inThread: boolean }, runId: string, react = true): Promise<Progress> {
  const started = Date.now();
  const bot = currentBot();
  let reaction: string | undefined;
  try {
    if (react) reaction = await reactLark(at.messageId, "OnIt");
  } catch {}
  const sent = await sendLark({ replyTo: at.messageId, inThread: at.inThread, purpose: "progress", runId }, { card: buildCard({
    title: "处理中", color: "wathet", blocks: [{ markdown: "思考气泡暂不可用，任务仍在处理。完成后这里显示结果。" }, { note: `id ${runId}` }],
  }) });
  const close = async () => {
    if (reaction) await unreactLark(at.messageId, reaction).catch(() => {});
  };
  return {
    messageId: sent.messageId,
    finish: (answer: string, extra?: string) => withBot(bot, async () => {
      await close();
      const secs = Math.round((Date.now() - started) / 1000);
      const note = [extra, `${secs} 秒`].filter(Boolean).join(" · ");
      // Very long answers do not fit one card: the card keeps the start, the rest follows as messages.
      const head = answer.length > 18000 ? answer.slice(0, 18000) : answer;
      await updateLarkCard(sent.messageId, buildCard({ blocks: [{ markdown: head || "（没有回答）" }, { note }] })).catch(async () => {
        await sendLark({ replyTo: at.messageId, inThread: at.inThread, runId, uuid: `reply-${runId}` }, { markdown: head, note });
      });
      if (answer.length > 18000) await sendLark({ replyTo: at.messageId, inThread: at.inThread, runId, uuid: `reply-tail-${runId}` }, { markdown: answer.slice(18000) });
      await reactLark(at.messageId, "DONE").catch(() => {});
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
export function startReplyProgress(app: App, at: { chatId: string; messageId: string; inThread: boolean }, runId: string, opts: { bubble?: boolean; fallbackCard?: boolean } = {}) {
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
    pending = withBot(bot, () => startProgress(app, at, runId, false)).catch(() => null);
  };
  const begin = () => {
    if (closed || started) return;
    started = true;
    beginning = reactLark(at.messageId, "OnIt", bot).then((id) => { working = id; }).catch(() => {});
    if (!bubble) return;
    const native = startCot(app, runId, { chatId: at.chatId, originMessageId: at.messageId, inThread: at.inThread, bot });
    if (!native) fallback();
    else {
      timer = setInterval(() => {
        if (!closed && cotFailedFor(runId) && getRun(app, runId).status === "running") fallback();
      }, 15_000);
      timer.unref();
    }
  };
  const listener = (e: { type: string; runId?: string; status?: string; event?: { type: string; data: unknown } }) => {
    if (closed || e.runId !== runId) return;
    if (e.type === "run" && e.status === "running") begin();
    if (bubble && e.type === "run-event" && e.event) cotEvent(app, runId, e.event);
  };
  app.events.on("event", listener);
  if (getRun(app, runId).status === "running") begin();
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
