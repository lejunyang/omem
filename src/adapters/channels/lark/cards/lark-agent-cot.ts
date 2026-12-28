import { seqSome } from "../../../../core/seq.ts";
import { botOfChannel } from "../bot-context.ts";
import type { App } from "../../../../core/app.ts";
import { one, dbTurnAtFirstQuery } from "../../../../core/db.ts";
import { truncate } from "../../../../core/util.ts";
import { getRun, type Run } from "../../../../kernel/agent/run/runs.ts";
import { findThread } from "../../../../kernel/agent/session/threads.ts";
import { workInConversation } from "../../../../context/work/agent-work.ts";
import { replyAnchor } from "../../../../kernel/agent/host/home.ts";
import { cotEvent, finishCot, hasCot, startCot } from "./lark-cot.ts";

/**
 * Thinking bubbles for the agents working behind a conversation, not only for the turn that
 * answers the owner's message: each round of a delegated agent, a consultation between agents,
 * and the main assistant's coordination turn gets its own native bubble, in order, in the topic
 * (or chat) where the work is followed. A bubble is titled with who is working on what.
 */
export function watchAgentBubbles(app: App) {
  const ours = new Set<string>();
  app.events.on("event", (e: { type: string; runId?: string; status?: string; event?: { type: string; data: unknown } }) => dbTurnAtFirstQuery(async () => {
    if (!e.runId) return;
    if (e.type === "run" && e.status === "running") {
      try {
        if (await start(app, await getRun(app, e.runId))) ours.add(e.runId);
      } catch {}
    } else if (e.type === "run" && ours.has(e.runId) && (e.status === "done" || e.status === "failed" || e.status === "cancelled")) {
      let quiet = false;
      try {
        const r = await getRun(app, e.runId);
        quiet = r.quiet || r.output.quiet === true;
      } catch {}
      finishCot(app, e.runId, e.status === "done", quiet);
      ours.delete(e.runId);
    } else if (e.type === "run-event" && e.event && ours.has(e.runId) && hasCot(e.runId)) {
      cotEvent(app, e.runId, { type: e.event.type, data: e.event.data });
    }
  }));
}

/** The conversation a background run works for, and how to title its bubble. */
async function placeOf(app: App, r: Run): Promise<{ conversationId: string; title: string } | null> {
  const input = r.input as { spec?: string; task?: string; threadId?: string; conversationId?: string; coordinate?: unknown; consultOf?: string | null; askedBy?: string; replyAt?: { chatId: string; messageId: string } };
  const task = truncate((input.task ?? "").split("\n").find((l) => l.trim() && !l.startsWith("#")) ?? "", 60);
  if (r.kind === "agent" && input.threadId) return { conversationId: input.threadId, title: `**${input.spec}** 开始：${task}` };
  if (r.kind === "agent" && input.consultOf) {
    // A consultation shows where the asking run works.
    const parent = await one<{ input: string }>(app.db, "select input from runs where id = ?", input.consultOf);
    const p = parent ? (JSON.parse(parent.input) as { threadId?: string; conversationId?: string }) : {};
    const conv = p.threadId ?? p.conversationId;
    return conv ? { conversationId: conv, title: `**${input.spec}** 被 ${input.askedBy ?? "其他 Agent"} 请教：${task}` } : null;
  }
  if (r.kind === "ask" && input.coordinate && input.conversationId) return { conversationId: input.conversationId, title: "**主助手** 看报告、决定下一步" };
  if (r.kind === "ask" && (input as { handoff?: unknown }).handoff && input.conversationId)
    return { conversationId: input.conversationId, title: r.title.includes("有提问") ? "**主助手** 回答编码 Agent 的提问" : r.title.includes("修改项") ? "**主助手** 处理编码交办里的修改项" : "**主助手** 看编码交办的结果" };
  return null;
}

/**
 * settings → AI → 过程消息 → 思考气泡 (agents.progress.thinking): every run's bubble (`all`), only the turn
 * answering the owner's own message (`own`, default), or none (`off`). Both places that open a
 * bubble ask this: the reply to a message (lark-progress.ts) and background runs (below).
 */
export function showThinking(app: App, answersOwner: boolean): boolean {
  const mode = app.config.agents.progress?.thinking ?? "own";
  return mode === "all" || (mode === "own" && answersOwner);
}

/** A conversation turn that answers words the owner wrote (not a report, a wake-up, a colleague, a watched group). */
async function answersOwner(app: App, r: Run): Promise<boolean> {
  const ids = r.kind === "ask" ? ((r.input as { messageIds?: string[] }).messageIds ?? []) : [];
  if ((r.input as { userId?: string }).userId && (r.input as { userId?: string }).userId !== "owner") return false;
  return seqSome(ids, async (id) => {
    const m = await one<{ role: string; meta: string }>(app.db, "select role, meta from messages where id = ?", id);
    if (m?.role !== "user") return false;
    const meta = JSON.parse(m.meta || "{}") as Record<string, unknown>;
    return !meta.agentReport && !meta.wake && !meta.codeResult && !meta.command && typeof meta.speaker !== "string" && typeof meta.asker !== "string" && (meta.userId === undefined || meta.userId === "owner");
  });
}

async function start(app: App, r: Run) {
  if (r.input.hideThinking) return false;
  if (!showThinking(app, await answersOwner(app, r))) return false;
  // A rule's agent answering under the triggering message: its bubble opens the topic there.
  const input = r.input as { replyAt?: { chatId: string; messageId: string; inThread?: boolean }; spec?: string; wake?: boolean; lark?: { bot?: string } };
  // A wake-up re-check: nobody waits on it, and most end with nothing new (stay_quiet). Its process is
  // shown only when it has something to say.
  // The same for the assistant's turn on a coder's question or on tasks left to it (code-chain.ts
  // `code-tasks`): nobody waits on it, and most end quiet. A round's result shows live: it reports.
  const defer = !!input.wake || (r.input as { handoff?: { kind?: string } }).handoff?.kind === "code-tasks";
  const at = input.replyAt;
  if (r.kind === "agent" && at) return startCot(app, r.id, { chatId: at.chatId, originMessageId: at.messageId, inThread: at.inThread !== false, skipEmptyFailure: !!r.input.rule, title: `**${input.spec}** ${defer ? "复查" : "处理这条消息"}`, defer, bot: input.lark?.bot ?? "main" });
  const place = await placeOf(app, r);
  if (!place) return false;
  const t = await findThread(app, place.conversationId);
  if (!t || !(t.channel === "lark" || t.channel.startsWith("lark:")) || !t.key) return false;
  const [chatId, keyTopic] = t.key.split("#");
  const topic = t.settings.lastTopicId ?? keyTopic;
  // In the chat itself the bubble hangs under this work's own message, never one of another task
  // (agents/home.ts); none: no bubble.
  const anchor = topic ? t.settings.lastMessageId : await replyAnchor(app, r.id, t.id);
  if (!chatId || !anchor) return false;
  // A work conversation shows its process in its own topic; before the topic exists, nowhere
  // (not in the group the work was started from).
  if (!topic && await workInConversation(app, t.id)) return false;
  // The conversation's last message may have become a topic's root since (a coding progress card opens
  // one under the request): the answer replying to it lands in that topic, and so must the bubble.
  return startCot(app, r.id, { chatId, originMessageId: anchor, inThread: !!topic, locate: !topic, title: place.title, defer, bot: botOfChannel(t.channel) });
}
