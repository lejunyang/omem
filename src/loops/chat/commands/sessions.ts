import { maybe, seqEvery, seqFilter, seqMap } from "../../../core/seq.ts";
import { stopPair } from "../pair/pair-scout.ts";
import { applyAiSpec, checkCommandPick } from "../../../kernel/agent/backends/ai-command.ts";
import { parseAiSpec } from "../../../kernel/agent/prompt/ai-spec.ts";
import type { App } from "../../../core/app.ts";
import { findSpace, listSpaces } from "../../../core/spaces.ts";
import { truncate } from "../../../core/util.ts";
import { accessibleSpaces, nameForOthers, OWNER, turnSpaceFor } from "../../../core/users.ts";
import { can, canReadRun } from "../../../kernel/identity/permissions.ts";
import { cancelRun, runsInLane } from "../../../kernel/agent/run/runs.ts";
import type { Run } from "../../../kernel/agent/runs/read.ts";
import { one } from "../../../core/db.ts";
import { liveSessionInfo, maybeSummarize, releaseThreadSession } from "../../../kernel/agent/session/sessions.ts";
import { personSessions } from "../../../kernel/agent/session/person-sessions.ts";
import { archiveThread, canReadThread, chatContextOf, chatSettings, createThread, describeThread, findThread, listThreads, reattachThread, resetAgentSession, setChatSettings, summaryMessages, updateThread, SUMMARY_BATCH, SUMMARY_BATCHES, type Thread } from "../../../kernel/agent/session/threads.ts";
import { refuse, type Command, chatKey } from "./types.ts";
import { backendLabel, modelLabel } from "../../../kernel/agent/ai/model-names.ts";

/** /stop stops the whole lane; a front reply may stop only the turn it was asked about. */
export async function stopConversationRuns(app: App, threadId: string, runId?: string) {
  const runs = (await runsInLane(app, threadId)).filter(r => !runId || r.id === runId);
  for (const r of runs) await cancelRun(app, r.id);
  const paired = await stopPair(app, threadId);
  return runs.length + (paired ? 1 : 0);
}

/** A chat turn a channel message started: that message's channel call is waiting to post its end (kernel/channels/common.ts). */
async function answersInChannel(app: App, r: Run) {
  if (r.kind !== "ask" && r.kind !== "front") return false;
  const first = (r.input.messageIds as string[] | undefined)?.[0] ?? (typeof r.input.messageId === "string" ? r.input.messageId : undefined);
  return !!first && !!await one(app.db, "select 1 from messages where id = ? and json_extract(meta, '$.externalId') is not null", first);
}

/** Keep routing and posting permissions, but leave history and temporary model/review state behind. */
function freshSettings(thread: Thread): Thread["settings"] {
  const { spec, profile, lark, isolatedTopic } = thread.settings;
  return { spec, profile, lark, isolatedTopic };
}

export const sessionCommands: Record<string, Command> = {
  new: {
    chain: "opens",
    usage: "/new [任务]",
    help: "开始新会话并立即执行后面的任务；不带任务只开空白会话（旧会话可用 /resume 找回）",
    run: async ({ app, thread, args, inb }) => {
      await releaseThreadSession(thread.id);
      await archiveThread(app, thread.id);
      await maybeSummarize(app, thread.id, 2);
      const t = await createThread(app, { spaceId: thread.spaceId, channel: thread.channel, key: thread.key, title: truncate(args.replace(/\s+/g, " "), 60), parentId: null, userId: inb.userId, settings: freshSettings(thread) });
      return { thread: t, task: args, reply: `已开始新会话 ${t.id}。上一个会话 ${thread.id} 已归档，需要时 /resume ${thread.id}。` };
    },
  },
  topic: {
    chain: "opens",
    usage: "/topic [后端或组名 模型 强度] <任务>",
    help: "把飞书群聊或机器人私聊中的本条消息作为话题根消息，在独立上下文中执行任务；话题内不接受此指令",
    run: async ({ app, thread, args, inb, chained }) => {
      if (inb.topicId) return "已经在话题中，不能使用 /topic。请直接发送任务，或回到聊天主界面发起新话题。";
      if (inb.channel !== "lark" || !inb.chatId || !inb.openTopic) return "请在飞书群聊或机器人私聊的主界面发送 /topic 任务描述（群里需 @ 机器人）；其他渠道可用 /new 任务描述。";
      // Written with other commands (`/opus5.5 /topic`), it may open the topic without a task yet.
      if (!args && !chained) return "用法：/topic 任务描述";
      const parsed = await parseAiSpec(app, args, { userId: inb.userId });
      if (parsed.unknown) return parsed.unknown;
      const task = parsed.rest;
      if (!task && !chained) return "用法：/topic [AI] 任务描述";
      if (parsed.ai) await checkCommandPick(app, thread, inb.userId, parsed.ai, false);
      const topic = await inb.openTopic();
      const key = `${inb.chatId}#${topic.topicId}`;
      const t = await createThread(app, { spaceId: thread.spaceId, channel: "lark", key, title: truncate(task.replace(/\s+/g, " "), 60), userId: inb.userId,
        settings: { ...freshSettings(thread), isolatedTopic: true, lastMessageId: topic.messageId } });
      if (parsed.ai || parsed.ambiguous) return applyAiSpec(app, t, inb.userId, parsed, "topic");
      return { thread: t, task, ...(task ? {} : { reply: "已开新话题，在话题里接着说要做什么。" }) };
    },
  },
  status: {
    usage: "/status",
    help: "当前会话的空间、Agent、会话状态和排队情况",
    run: async ({ app, thread, inb }) => {
      const { userId } = inb;
      const t = (await findThread(app, thread.id))!;
      const visible = async (id: string) => canReadThread(app, userId, await findThread(app, id));
      const links = await maybe(t.settings.links, (xs) => seqFilter(xs, visible));
      const liveInfo = liveSessionInfo(t.id);
      const lane = await seqFilter(await runsInLane(app, t.id), r => canReadRun(app, userId, r.id));
      const cs = t.key ? await chatSettings(app, t.channel, chatKey(t)) : {};
      const [profileId, actor] = (t.agentProfile ?? "").split("|");
      const people = await personSessions(app, t);
      return [
        `会话 ${t.id}「${t.title || "(无标题)"}」 · ${t.channel}${t.key ? ` ${t.key}` : ""}`,
        `空间：${await turnSpaceFor(app, userId, t.spaceId)} · 回答者：${t.settings.spec ? `Agent 档案 ${t.settings.spec}` : "助理"}${t.settings.profile ? ` · 后端 ${backendLabel(t.settings.profile)}` : ""}${t.settings.model || t.settings.effort ? ` · 本会话模型 ${await modelLabel(t.settings.model, t.settings.profile) || "默认"}/${t.settings.effort ?? "默认"}` : ""}`,
        // model-id-ok: liveInfo.agent 是后端程序自报的名字，只在会话没记下后端时用
        `Agent 会话：${liveInfo ? `在线（${profileId ? backendLabel(profileId) : liveInfo.agent}，空闲 ${liveInfo.idleSeconds} 秒）` : t.agentSession ? `可恢复（${backendLabel(profileId)}${actor ? " / " + actor : ""}）` : "无（下一条消息新建）"} · 已进行 ${t.agentTurns} 轮${people.length > 1 ? `（会话里 ${people.length} 人各有自己的 Agent 会话）` : ""}`,
        lane.length ? `进行中：${lane.map((r) => `${r.id} ${r.status === "running" ? "运行中" : "排队"}「${truncate(r.title, 30)}」`).join("；")}` : "没有进行中的任务",
        t.key ? `群设置：上下文${{ chat: "群共用", topic: "按话题", isolated: "话题独立" }[chatContextOf(cs)]}（/context）${cs.reply === "topic" ? " · 回复开话题（/mode）" : ""}${cs.spaceId && await can(app, userId, "space.read", cs.spaceId) ? ` · 空间 ${cs.spaceId}` : ""}` : "",
        t.parentId && await visible(t.parentId) ? `上一段会话：${t.parentId}` : "",
        links?.length ? `关联会话：${links.join(", ")}` : "",
        t.summary ? `摘要：${truncate(t.summary.replace(/\s+/g, " "), 200)}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },
  stop: {
    usage: "/stop",
    help: "停止本会话正在运行和排队的任务",
    run: async ({ app, thread, inb }) => {
      const { isTurnAuthor, turnPerson } = await import("../../../kernel/agent/session/turn-others.ts");
      const person = inb.asker ? (inb.larkSenderId || inb.askerId ? `guest:${inb.larkSenderId ?? inb.askerId}` : "guest:") : inb.userId;
      const lane = await runsInLane(app, thread.id);
      const paired = !inb.asker && !inb.speaker && person !== OWNER && await stopPair(app, thread.id, person);
      const whole = person === OWNER && !inb.speaker;
      const stopped = whole ? lane : await seqFilter(lane, async r => !inb.speaker && (
        r.kind === "ask" && isTurnAuthor(person, await turnPerson(app, r)) ||
        r.kind === "guest" && r.input.guestSpec && r.input.senderId && person === `guest:${r.input.senderId}`
      ));
      const count = whole ? await stopConversationRuns(app, thread.id) : (await seqMap(stopped, r => cancelRun(app, r.id))).length + (paired ? 1 : 0);
      if (!count && lane.length) return `只有这轮的发起人或${await nameForOthers(app, OWNER)}可以停止它。`;
      // Each stopped turn says “已停止” under its own question, with its run id: a second line here would only repeat it.
      if (count && count === stopped.length && await seqEvery(stopped, r => answersInChannel(app, r))) return { thread, task: "", quiet: true };
      return count ? `已停止 ${count} 个任务。` : "没有正在运行的任务。";
    },
  },
  sessions: {
    usage: "/sessions [关键词]",
    help: "最近的会话（含其他群和渠道）",
    run: async ({ app, args, inb }) => {
      const list = await seqFilter(await listThreads(app, { query: args || undefined, limit: 12, includeArchived: !!args, userId: inb.userId }), t => canReadThread(app, inb.userId, t));
      return list.length ? list.map((t) => describeThread(t, app.config.timezone)).join("\n") : "没有找到会话。";
    },
  },
  resume: {
    usage: "/resume <会话id>",
    help: "在这里继续一个以前的会话（包括它的 Agent 会话）",
    run: async ({ app, thread, args, inb }) => {
      const target = await findThread(app, args.trim());
      if (!target || !await canReadThread(app, inb.userId, target) || target.userId !== inb.userId) return `找不到会话 ${args}。用 /sessions 查看。`;
      if (target.settings.conversationReview) return "复盘会话只能在网页里继续。";
      if (target.id === thread.id) return "已经在这个会话里了。";
      await releaseThreadSession(thread.id);
      if (thread.key) await reattachThread(app, target.id, thread.channel, thread.key);
      return `已切换到会话 ${target.id}「${target.title}」。${thread.key ? "" : "（网页里请直接打开该会话。）"}`;
    },
  },
  link: {
    usage: "/link <会话id>",
    help: "把另一个会话的摘要作为本会话的背景（/link -<id> 取消）",
    run: async ({ app, thread, args, inb }) => {
      const id = args.trim().replace(/^-/, "");
      const links = new Set(thread.settings.links ?? []);
      let reply: string;
      if (args.trim().startsWith("-")) {
        // A stale link can be removed without reading the other conversation.
        const key = [id, `c${id}`].find(key => links.has(key));
        if (!key || (thread.userId !== inb.userId && !await canReadThread(app, inb.userId, await findThread(app, key)))) return `找不到会话 ${id}。`;
        links.delete(key);
        reply = `已取消关联会话 ${key}。`;
      } else {
        const target = await findThread(app, id);
        if (!target || !await canReadThread(app, inb.userId, target)) return `找不到会话 ${id}。`;
        if (target.settings.conversationReview) return "不能把私人复盘会话作为其他会话的背景。";
        links.add(target.id);
        await maybeSummarize(app, target.id, 2);
        reply = `已关联会话 ${target.id}「${target.title}」。`;
      }
      await updateThread(app, thread.id, { settings: { links: [...links] } });
      await resetAgentSession(app, thread.id);
      await releaseThreadSession(thread.id);
      return `${reply}下一条消息起生效。`;
    },
  },
  summary: {
    usage: "/summary [refresh]",
    help: "查看本会话摘要，refresh 从上次进度接着整理",
    run: async ({ app, thread, args }) => {
      if (args.trim() === "refresh") {
        const r = await maybeSummarize(app, thread.id, 1);
        if (r) return `正在整理摘要（${r.id}）。这次最多整理 ${SUMMARY_BATCH * SUMMARY_BATCHES} 条，完成后用 /summary 查看进度。`;
        return (await runsInLane(app, `summary:${thread.id}`)).length
          ? "正在整理摘要，完成后用 /summary 查看进度。" : "没有新的内容需要整理。";
      }
      const summary = thread.summary || "还没有摘要。";
      if (!(await summaryMessages(app, thread, 1)).length) return summary;
      return `${summary}\n\n还有消息未整理。可用 /summary refresh 继续整理。`;
    },
  },
  compact: {
    usage: "/compact",
    help: "整理摘要并换用新的 Agent 会话（上下文太长或跑偏时）",
    run: async ({ app, thread }) => {
      await releaseThreadSession(thread.id);
      await resetAgentSession(app, thread.id);
      await maybeSummarize(app, thread.id, 1);
      return "下一条消息将从摘要和最近消息开始新的 Agent 会话。";
    },
  },
  space: {
    chain: "sets",
    usage: "/space [空间id]",
    help: "查看或切换本会话的空间（群里同时设为该群默认空间）",
    run: async ({ app, thread, args, inb }) => {
      const id = args.trim();
      const allowed = await accessibleSpaces(app, inb.userId);
      const options = async () => (allowed ?? (await listSpaces(app)).map(s => s.id)).join(", ");
      if (!id) return `当前空间：${await turnSpaceFor(app, inb.userId, thread.spaceId)}\n可选：${await options()}`;
      if (thread.settings.conversationReview) return refuse("复盘对话保存在个人空间；写知识时可明确指定领域空间。");
      if (allowed && !allowed.includes(id)) return refuse(`你不能访问空间 ${id}。可选：${await options()}`);
      if (!await findSpace(app, id)) return refuse(`没有空间 ${id}。可选：${await options()}`);
      await updateThread(app, thread.id, { spaceId: id });
      if (thread.key) await setChatSettings(app, thread.channel, chatKey(thread), { spaceId: id });
      await resetAgentSession(app, thread.id);
      await releaseThreadSession(thread.id);
      return `本会话改用空间 ${id}。`;
    },
  },
};
