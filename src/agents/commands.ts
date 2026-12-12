import { PAIR_LABELS, PAIR_COMMAND_ALIASES, pairUsage } from "../loops/chat/pair/pair-labels.ts";
import { doubleRequestAllowed } from "../loops/chat/pair/pair-double-request.ts";
import { stopPair } from "../loops/chat/pair/pair-scout.ts";
import { modelDisplayName } from "../core/ai-keys.ts";
import { aiCommand, applyAiSpec, checkCommandPick, parseAiCommand, type CommandTask } from "./ai-command.ts";
import type { AiSpec } from "./ai-spec.ts";
import { parseAiSpec } from "./ai-spec.ts";
import { effortsFor, userProbe, type ProbeInfo } from "./probe.ts";
import { isAiMember } from "./accounts.ts";
import { memberAi, memberThreadAi, setMemberAi, setMemberThreadAi } from "./member-ai.ts";
import { threadActor } from "./sessions.ts";
import { policyReason } from "./ai-policy.ts";
import { actorScope, resolveRunProfile } from "./runner.ts";
import { resolveModelOption } from "./models.ts";
import { backendAvailable } from "./availability.ts";
import type { App } from "../core/app.ts";
import { one } from "../core/db.ts";
import { allProfiles, saveConfig, type Config } from "../core/config.ts";
import { findSpace, listSpaces, relatedIds } from "../core/spaces.ts";
import { truncate, webBase, webLink } from "../core/util.ts";
import { upsertItem } from "../items/store.ts";
import { dueCards, getCard, reviewCard, studyStats } from "../loops/learn/cards.ts";
import { accessibleSpaces, nameForOthers, OWNER, userName } from "../core/users.ts";
import { remember } from "../context/memory/store.ts";
import { search } from "../search/search.ts";
import type { Inbound } from "./inbox.ts";
import { cancelRun, createRun, listRuns, runsInLane } from "./runs.ts";
import { liveSessionInfo, maybeSummarize, releaseThreadSession } from "./sessions.ts";
import { personSessions } from "./person-sessions.ts";
import { findAgentSpec, listAgentSpecs, listSkills, setSkillStatus, findSkill, saveAgentSpec } from "./specs.ts";
import {
  archiveThread,
  chatSettings,
  createThread,
  describeThread,
  findThread,
  listThreads,
  reattachThread,
  resetAgentSession,
  setChatSettings,
  threadMessages,
  updateThread,
  type Thread,
} from "./threads.ts";

/** /stop stops the whole lane; a front reply may stop only the turn it was asked about. */
export function stopConversationRuns(app: App, threadId: string, runId?: string) {
  const runs = runsInLane(app, threadId).filter(r => !runId || r.id === runId);
  for (const r of runs) cancelRun(app, r.id);
  const paired = stopPair(app, threadId);
  return runs.length + (paired ? 1 : 0);
}

/**
 * Slash commands talk to omem itself, without a model: thread control
 * (/new /resume /link /stop /status), routing (/space /agent /as /mode),
 * quick capture (/remember /todo) and lookups (/search /sessions /runs).
 * /new and /topic can return a fresh conversation with a task for the model.
 * Unknown `/words` fall through to the assistant as ordinary text.
 */
/** `chained`: one of several commands written together (`/opus5.5 /topic 问题`), see `runCommand`. */
type Ctx = { app: App; thread: Thread; args: string; inb: Inbound; chained?: boolean };
type CommandResult = string | CommandTask;
/** A command that did not do what it was asked: alone it reads like any reply; in a chain it stops the rest. */
type Refusal = { refused: string };
const refuse = (refused: string): Refusal => ({ refused });
const isRefusal = (r: unknown): r is Refusal => typeof r === "object" && r !== null && "refused" in r;
/**
 * `chain`: how the command may be written together with others at the start of a message.
 * - `opens` starts a new conversation or topic: it runs first, the others then act on what it opened, and
 *   the words after the last command are its task.
 * - `sets` changes how this conversation is answered (AI, space, answerer, mode): its own words are its
 *   settings, and another command may follow them.
 * - none (the default): it answers with a result or takes free text; it is used alone, and a `/word` after
 *   it is its text. A new command lands here until it says otherwise.
 */
type Command = {
  usage: string; help: string; chain?: "opens" | "sets";
  card?: (c: Ctx) => Record<string, unknown> | Promise<Record<string, unknown>>;
  run: (c: Ctx) => CommandResult | Refusal | Promise<CommandResult | Refusal>;
};

const chatKey = (t: Thread) => (t.key ?? "").split("#")[0];
const commandUser = (inb: Inbound) => inb.userId ?? OWNER;
const commands: Record<string, Command> = {
  help: {
    usage: "/help [all]",
    help: "列出命令",
    run: ({ app, args }) => args.toLowerCase() !== "all" ? [
      line("topic"), "/<后端> [模型] [强度] [任务] — 换 AI，带任务时立刻开做，之后的对话也接着用（/ai off 恢复）；也可用组名",
      "/跟进 [AI] 任务 — 让指定的 AI 持续跟进", line("stop"), line("new"), "后端名、启动命令名、你加的别名都能当命令。完整清单见 /help all，或网页 设置 → 系统 → 命令。",
    ].join("\n") : [
        "/<后端或组名> [模型] [强度] [任务] — 换 AI。后端名、启动命令名、你加的别名都能当命令。",
        "**会话**",
        ...["new", "topic", "status", "stop", "sessions", "resume", "link", "summary", "compact", PAIR_COMMAND_ALIASES.name].map(line),
        "",
        "**路由**",
        ...["space", "agent", "model", "ai", "as", "agents", "skills", "approve", "mode", "idle", "watch"].map(line),
        "",
        "**快捷**",
        ...["remember", "todo", "search", "review", "复盘", "跟进", "调研", "runs", "whoami", "login", "演示", "演示结束"].map(line),
        "",
        ...((s) => s.length ? ["**我的命令**", ...s.map(c => `/${c.name} — ${c.description || c.text}`), ""] : [])(app.config.commands?.shortcuts ?? []),
        "其他文字照常交给助理。",
      ].join("\n"),
  },
  new: {
    chain: "opens",
    usage: "/new [任务]",
    help: "开始新会话并立即执行后面的任务；不带任务只开空白会话（旧会话可用 /resume 找回）",
    run: async ({ app, thread, args, inb }) => {
      releaseThreadSession(thread.id);
      archiveThread(app, thread.id);
      maybeSummarize(app, thread.id, 2);
      const t = createThread(app, { spaceId: thread.spaceId, channel: thread.channel, key: thread.key, title: truncate(args.replace(/\s+/g, " "), 60), parentId: null, userId: inb.userId ?? OWNER, settings: freshSettings(thread) });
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
      const parsed = parseAiSpec(app, args, { userId: inb.userId });
      if (parsed.unknown) return parsed.unknown;
      const task = parsed.rest;
      if (!task && !chained) return "用法：/topic [AI] 任务描述";
      if (parsed.ai) checkCommandPick(app, thread, inb.userId ?? OWNER, parsed.ai, false);
      const topic = await inb.openTopic();
      const key = `${inb.chatId}#${topic.topicId}`;
      const t = createThread(app, { spaceId: thread.spaceId, channel: "lark", key, title: truncate(task.replace(/\s+/g, " "), 60), userId: inb.userId ?? OWNER,
        settings: { ...freshSettings(thread), isolatedTopic: true, lastMessageId: topic.messageId } });
      if (parsed.ai || parsed.ambiguous) return applyAiSpec(app, t, inb.userId ?? OWNER, parsed, "topic");
      return { thread: t, task, ...(task ? {} : { reply: "已开新话题，在话题里接着说要做什么。" }) };
    },
  },
  status: {
    usage: "/status",
    help: "当前会话的空间、Agent、会话状态和排队情况",
    run: ({ app, thread }) => {
      const t = findThread(app, thread.id)!;
      const liveInfo = liveSessionInfo(t.id);
      const lane = runsInLane(app, t.id);
      const cs = t.key ? chatSettings(app, t.channel, chatKey(t)) : {};
      const [profileId, actor] = (t.agentProfile ?? "").split("|");
      const people = personSessions(app, t);
      return [
        `会话 ${t.id}「${t.title || "(无标题)"}」 · ${t.channel}${t.key ? ` ${t.key}` : ""}`,
        `空间：${t.spaceId} · 回答者：${t.settings.spec ? `Agent 档案 ${t.settings.spec}` : "助理"}${t.settings.profile ? ` · 后端 ${t.settings.profile}` : ""}${t.settings.model || t.settings.effort ? ` · 本会话模型 ${t.settings.model ?? "默认"}/${t.settings.effort ?? "默认"}` : ""}`,
        `Agent 会话：${liveInfo ? `在线（${liveInfo.agent}，空闲 ${liveInfo.idleSeconds} 秒）` : t.agentSession ? `可恢复（${profileId ?? ""}${actor ? " / " + actor : ""}）` : "无（下一条消息新建）"} · 已进行 ${t.agentTurns} 轮${people.length > 1 ? `（会话里 ${people.length} 人各有自己的 Agent 会话）` : ""}`,
        lane.length ? `进行中：${lane.map((r) => `${r.id} ${r.status === "running" ? "运行中" : "排队"}「${truncate(r.title, 30)}」`).join("；")}` : "没有进行中的任务",
        t.key ? `群设置：${cs.mode === "topic" ? "每个话题独立会话" : cs.mode === "chat" ? "整个群一个会话" : "默认（有话题时按话题）"}${cs.spaceId ? ` · 空间 ${cs.spaceId}` : ""}` : "",
        t.parentId ? `上一段会话：${t.parentId}` : "",
        t.settings.links?.length ? `关联会话：${t.settings.links.join(", ")}` : "",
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
      const { isTurnAuthor, turnPerson } = await import("./turn-others.ts");
      const person = inb.asker ? (inb.larkSenderId || inb.askerId ? `guest:${inb.larkSenderId ?? inb.askerId}` : "guest:") : inb.userId ?? OWNER;
      const lane = runsInLane(app, thread.id);
      const paired = !inb.asker && !inb.speaker && person !== OWNER && stopPair(app, thread.id, person);
      const count = person === OWNER && !inb.speaker ? stopConversationRuns(app, thread.id) : lane.filter(r => r.kind === "ask" && !inb.speaker && isTurnAuthor(person, turnPerson(app, r)))
        .map(r => cancelRun(app, r.id)).length + (paired ? 1 : 0);
      if (!count && lane.length) return `只有这轮的发起人或${nameForOthers(app, OWNER)}可以停止它。`;
      return count ? `已停止 ${count} 个任务。` : "没有正在运行的任务。";
    },
  },
  sessions: {
    usage: "/sessions [关键词]",
    help: "最近的会话（含其他群和渠道）",
    run: ({ app, args, inb }) => {
      const list = listThreads(app, { query: args || undefined, limit: 12, includeArchived: !!args, userId: inb.userId ?? OWNER });
      return list.length ? list.map((t) => describeThread(t, app.config.timezone)).join("\n") : "没有找到会话。";
    },
  },
  resume: {
    usage: "/resume <会话id>",
    help: "在这里继续一个以前的会话（包括它的 Agent 会话）",
    run: ({ app, thread, args }) => {
      const target = findThread(app, args.trim());
      if (!target) return `找不到会话 ${args}。用 /sessions 查看。`;
      if (target.settings.conversationReview) return "复盘会话只能在网页里继续。";
      if (target.id === thread.id) return "已经在这个会话里了。";
      releaseThreadSession(thread.id);
      if (thread.key) reattachThread(app, target.id, thread.channel, thread.key);
      return `已切换到会话 ${target.id}「${target.title}」。${thread.key ? "" : "（网页里请直接打开该会话。）"}`;
    },
  },
  link: {
    usage: "/link <会话id>",
    help: "把另一个会话的摘要作为本会话的背景（/link -<id> 取消）",
    run: ({ app, thread, args }) => {
      const id = args.trim().replace(/^-/, "");
      const target = findThread(app, id);
      if (!target) return `找不到会话 ${id}。`;
      if (target.settings.conversationReview && !args.trim().startsWith("-")) return "不能把私人复盘会话作为其他会话的背景。";
      const links = new Set(thread.settings.links ?? []);
      args.trim().startsWith("-") ? links.delete(target.id) : links.add(target.id);
      updateThread(app, thread.id, { settings: { links: [...links] } });
      resetAgentSession(app, thread.id);
      releaseThreadSession(thread.id);
      maybeSummarize(app, target.id, 2);
      return `${args.trim().startsWith("-") ? "已取消关联" : "已关联"}会话 ${target.id}「${target.title}」。下一条消息起生效。`;
    },
  },
  summary: {
    usage: "/summary [refresh]",
    help: "查看本会话摘要；refresh 立即重新整理",
    run: ({ app, thread, args }) => {
      if (args.trim() === "refresh") {
        const r = maybeSummarize(app, thread.id, 1);
        return r ? `正在整理摘要（${r.id}）。` : "没有新的内容需要整理，或已在整理中。";
      }
      return thread.summary || "还没有摘要（消息够多时会自动整理，或 /summary refresh）。";
    },
  },
  compact: {
    usage: "/compact",
    help: "整理摘要并换用新的 Agent 会话（上下文太长或跑偏时）",
    run: ({ app, thread }) => {
      releaseThreadSession(thread.id);
      resetAgentSession(app, thread.id);
      maybeSummarize(app, thread.id, 1);
      return "下一条消息将从摘要和最近消息开始新的 Agent 会话。";
    },
  },
  space: {
    chain: "sets",
    usage: "/space [空间id]",
    help: "查看或切换本会话的空间（群里同时设为该群默认空间）",
    run: ({ app, thread, args, inb }) => {
      const id = args.trim();
      if (!id) return `当前空间：${thread.spaceId}\n可选：${listSpaces(app).map((s) => s.id).join(", ")}`;
      if (thread.settings.conversationReview) return refuse("复盘对话保存在个人空间；写知识时可明确指定领域空间。");
      if (!findSpace(app, id)) return refuse(`没有空间 ${id}。可选：${listSpaces(app).map((s) => s.id).join(", ")}`);
      const allowed = accessibleSpaces(app, inb.userId ?? OWNER);
      if (allowed && !allowed.includes(id)) return refuse(`你不能访问空间 ${id}。`);
      updateThread(app, thread.id, { spaceId: id });
      if (thread.key) setChatSettings(app, thread.channel, chatKey(thread), { spaceId: id });
      resetAgentSession(app, thread.id);
      releaseThreadSession(thread.id);
      return `本会话改用空间 ${id}。`;
    },
  },
  ai: {
    chain: "sets",
    usage: "/ai off | save <后端或组名> [模型] [强度]",
    help: "恢复会话默认 AI，或保存这类任务的默认 AI",
    run: ({ app, thread, args, inb }) => {
      if (args.toLowerCase() !== "off") {
        const parsed = parseAiCommand(app, "/ai " + args, inb.userId);
        if (!parsed || typeof parsed === "string") return refuse(parsed ?? "用法：/ai save 后端 模型 强度，或 /ai off。");
        if (parsed.spec.unknown) return refuse(parsed.spec.unknown);
        return aiCommand(app, thread, "/ai " + args, inb)!;
      }
      const userId = inb.userId ?? OWNER;
      if (userId !== OWNER) {
        if (!isAiMember(app, userId)) return refuse("这个账号不能设置会话 AI。");
        setMemberThreadAi(app, thread.id, userId, { profile: undefined, model: undefined, effort: undefined });
      } else {
        updateThread(app, thread.id, { settings: { profile: undefined, model: null, effort: null, ownerNamedAi: undefined, auto: null } });
        releaseThreadSession(thread.id);
      }
      return "已清除你在本会话指定的 AI。";
    },
  },
  model: {
    chain: "sets",
    card: (c) => modelCardCommand(c),
    usage: "/model [模型名] [effort=low|medium|high] | off | save <模型> [effort=…] | save off",
    help: "查看或更换会话模型及思考强度。成员用 save 保存个人默认，off 清除会话选择，save off 清除个人模型和强度",
    run: async ({ app, thread, args, inb, chained }) => {
      const text = args.trim();
      const profiles = allProfiles(app.config);
      const userId = inb.userId ?? OWNER;
      if (userId !== OWNER) {
        if (!isAiMember(app, userId)) return refuse("这个账号不能设置会话模型。");
        const personal = memberAi(app, userId);
        const local = memberThreadAi(app, thread, userId);
        const profile = resolveRunProfile(app, { actor: threadActor(app, thread).actor, profileId: local.profile ?? thread.settings.profile });
        const probe = cachedProbeSync(app, profile.id, userId);
        if (!text) return [
          `当前后端：${profile.id} · ${modelDisplayName(local.model ?? thread.settings.model ?? profile.model) || "默认模型"}`,
          probe?.models.length ? `可选模型：${probe.models.join("、")}` : "",
          "用 /model 模型名 指定你在本会话的模型，用 /model save 模型名 保存为个人默认。",
        ].filter(Boolean).join("\n");
        if (text === "off") {
          setMemberThreadAi(app, thread.id, userId, { model: undefined, effort: undefined });
          return "已清除你在本会话指定的模型和思考强度。";
        }
        if (text === "save off") {
          setMemberAi(app, userId, { model: "", effort: "" });
          return "已清除你的个人默认模型和思考强度。";
        }
        const save = text.startsWith("save ");
        const { model, effort } = parseModelArgs(save ? text.slice(5) : text);
        if (!model && !effort) return refuse("用法：/model 模型名 effort=low|medium|high");
        const target = save && personal.profile ? cachedProbeSync(app, personal.profile, userId) : probe;
        const named = model && target?.models.length ? resolveModelOption(model, target.models).value : model;
        if (save) setMemberAi(app, userId, { model: named ?? personal.model ?? "", effort: effort ?? "" });
        else setMemberThreadAi(app, thread.id, userId, { model: named, effort });
        return `已设置${save ? "你的个人默认" : "你在本会话的"}模型：${named ?? "默认模型"} / ${effort ?? "默认强度"}。`;
      }
      const profileId = thread.settings.profile ?? app.config.agents.roles.assistant ?? app.config.agents.default ?? profiles[0]?.id;
      const profile = profiles.find((p) => p.id === profileId);
      const probe = cachedProbeSync(app, profileId, thread.userId);
      if (!text) {
        // In Feishu the bare command opens the interactive model card; elsewhere, and among other commands, text.
        if (inb.channel === "lark" && !chained) {
          const card = await commands.model.card?.({ app, thread, args: "", inb });
          if (card) return JSON.stringify({ __omem_card: card });
        }
        const models = probe?.models ?? (profile?.model ? [profile.model] : []);
        return [
          `后端：${profileId ?? "未配置"}`,
          `本会话：${thread.settings.model ?? "默认模型"} / ${thread.settings.effort ?? "默认强度"}${thread.settings.model || thread.settings.effort ? "（仅本会话生效）" : ""}`,
          models.length ? `可选模型：${models.join(", ")}` : "还没探测过可选模型（网页 Agent 页点“检测模型”，或 /model save 直接填名字）",
          ((m) => {
            const list = effortsFor(probe, m);
            if (probe?.effortsByModel && m && !list.length) return `${m} 没有思考强度设置`;
            return list.length ? `可选强度${m && probe?.effortsByModel ? `（${m}）` : ""}：${list.join(", ")}` : "";
          })(thread.settings.model ?? profile?.model),
          "用法：/model gpt-6.1-sol effort=high（本会话）｜/model save gpt-6.1-sol effort=low（存为这类任务默认）｜/model off（恢复默认）",
        ].filter(Boolean).join("\n");
      }
      if (text === "off") {
        updateThread(app, thread.id, { settings: { model: null, effort: null, ownerNamedAi: thread.settings.profile ? thread.settings.ownerNamedAi : undefined } });
        releaseThreadSession(thread.id);
        return "本会话恢复使用默认模型和思考强度。";
      }
      const persist = text.startsWith("save ");
      const { model, effort } = parseModelArgs(persist ? text.slice(5) : text);
      if (!model && !effort) return refuse("没看出要改成什么。用法：/model 模型名 effort=low|medium|high");
      if (persist) {
        const { actor } = threadActor(app, thread);
        const prior = "spec" in actor ? actor.spec : app.config.agents.roleModels.assistant?.[profileId!];
        const target = resolveRunProfile(app, { actor, profileId: "spec" in actor ? undefined : profileId,
          model: model ?? prior?.model, effort: effort ?? prior?.effort });
        const conflict = policyReason(actorScope(app, actor, "ask"), target);
        if (conflict) return refuse(conflict);
        // An agent spec answering here carries its own model/effort: save it on the spec, since
        // role defaults never apply to spec runs.
        const answering = "spec" in actor ? actor.spec : null;
        if (answering) {
          saveAgentSpec(app, { name: answering.name, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }, "user");
          return `已把 Agent 档案 ${answering.name} 的默认改为 ${model ?? "模型不变"} / ${effort ?? "强度不变"}。`;
        }
        const role = "assistant";
        const next = structuredClone(app.config) as Config;
        const roles = new Map(Object.entries(next.agents.roleModels ?? {}));
        const byProfile = new Map(Object.entries(roles.get(role) ?? {}));
        const cur = byProfile.get(profileId!) ?? {};
        byProfile.set(profileId!, { ...cur, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
        roles.set(role, Object.fromEntries(byProfile));
        next.agents.roleModels = Object.fromEntries(roles);
        saveConfig(next, app.home);
        Object.assign(app.config, next);
        return `已把 ${role} 类任务用 ${profileId} 时的默认改为 ${model ?? "模型不变"} / ${effort ?? "强度不变"}（不影响其他任务和其他会话）。`;
      }
      updateThread(app, thread.id, { settings: { model: model ?? null, effort: effort ?? null, ownerNamedAi: true } });
      releaseThreadSession(thread.id);
      return `本会话改用 ${model ?? "默认模型"} / ${effort ?? "默认强度"}，下一条消息生效。群里只影响这个群/话题；/model off 恢复。`;
    },
  },
  agent: {
    chain: "sets",
    usage: "/agent [后端id|default] | save <后端id|default>",
    help: "本会话使用哪个后端 Agent（codex、claude…）",
    run: ({ app, thread, args, inb }) => {
      const id = args.trim();
      const profiles = allProfiles(app.config);
      const userId = inb.userId ?? OWNER;
      if (userId !== OWNER) {
        if (!isAiMember(app, userId)) return refuse("这个账号不能设置会话后端。");
        const local = memberThreadAi(app, thread, userId);
        if (!id) return `当前：${local.profile ?? thread.settings.profile ?? "自动选择"}\n可选：${profiles.map(p => p.id).join("、")}\n用 /agent 后端id 指定本会话，或用 /agent save 后端id 保存个人默认。`;
        const save = id.startsWith("save ");
        const value = save ? id.slice(5).trim() : id;
        const available = profiles.filter(p => backendAvailable(p, app.home));
        if (value !== "default" && !available.some(p => p.id === value)) return refuse(`后端 ${value} 不可用。可选：${available.map(p => p.id).join("、")}`);
        if (save) {
          setMemberAi(app, userId, { profile: value === "default" ? "" : value, model: "", effort: "" });
          return value === "default" ? "已清除你的个人默认 AI。" : `已将 ${value} 保存为你的个人默认后端。`;
        }
        setMemberThreadAi(app, thread.id, userId, { profile: value === "default" ? undefined : value, model: undefined, effort: undefined });
        return value === "default" ? "已清除你在本会话的 AI 选择。" : `你在本会话将使用 ${value}。`;
      }
      if (!id) return `当前：${thread.settings.profile ?? "默认"}\n可选：${profiles.map((p) => `${p.id}${p.model ? `(${p.model})` : ""}`).join(", ")}`;
      if (id !== "default" && !profiles.some((p) => p.id === id)) return refuse(`没有后端 ${id}。可选：${profiles.map((p) => p.id).join(", ")}`);
      updateThread(app, thread.id, { settings: { profile: id === "default" ? undefined : id, ownerNamedAi: id !== "default" || thread.settings.model || thread.settings.effort ? true : undefined } });
      releaseThreadSession(thread.id);
      return `本会话改用 ${id === "default" ? "默认后端" : id}。`;
    },
  },
  as: {
    chain: "sets",
    usage: "/as <档案名|off> [任务]",
    help: "让某个 Agent 档案接管本会话；带任务时只交给它做这一件事",
    run: ({ app, thread, args, inb }) => {
      const [name, ...rest] = args.trim().split(/\s+/);
      if (!name) return `当前回答者：${thread.settings.spec ?? "助理"}。可用档案：${listAgentSpecs(app).map((a) => a.name).join(", ") || "（还没有）"}`;
      if (name === "off") {
        updateThread(app, thread.id, { settings: { spec: undefined } });
        releaseThreadSession(thread.id);
        if (thread.key) setChatSettings(app, thread.channel, chatKey(thread), { spec: undefined });
        return "本会话恢复由助理回答。";
      }
      const spec = findAgentSpec(app, name);
      if (!spec) return refuse(`没有档案 ${name}。可用：${listAgentSpecs(app).map((a) => a.name).join(", ") || "（还没有，可以让助理帮你建）"}`);
      if (spec.status !== "active") return refuse(`档案 ${name} 还是草稿，先 /approve agent ${name}。`);
      const task = rest.join(" ");
      if (task) {
        const r = createRun(app, { kind: "agent", spaceId: spec.space ?? thread.spaceId, userId: commandUser(inb), title: `${spec.name}：${truncate(task, 50)}`, input: { spec: spec.name, task, threadId: thread.id } });
        return `已交给 ${spec.name}（${r.id}），完成后结果会发回这里。`;
      }
      updateThread(app, thread.id, { settings: { spec: spec.name } });
      releaseThreadSession(thread.id);
      return `本会话改由 ${spec.name} 回答：${spec.description}\n（/as off 恢复助理）`;
    },
  },
  agents: {
    usage: "/agents",
    help: "Agent 档案列表（含草稿）",
    run: ({ app }) => {
      const list = listAgentSpecs(app, { includeDrafts: true });
      return list.length ? list.map((a) => `- ${a.name}${a.status === "draft" ? "（草稿）" : ""}：${a.description}`).join("\n") : "还没有 Agent 档案。可以对助理说“建一个负责 xx 的 Agent”。";
    },
  },
  skills: {
    usage: "/skills",
    help: "技能列表（含停用的）",
    run: ({ app }) => {
      const list = listSkills(app, { includeDrafts: true });
      return list.length ? list.map((s) => `- ${s.name}${s.status === "draft" ? "（停用）" : ""}：${s.description}`).join("\n") : "还没有技能。可以对助理说“把刚才的做法记成技能”。";
    },
  },
  approve: {
    usage: "/approve <agent|skill> <名称>",
    help: "启用助理起草的档案，或停用了的技能",
    run: ({ app, args }) => {
      const [kind, name] = args.trim().split(/\s+/);
      if (kind === "skill" && name && findSkill(app, name)) return (setSkillStatus(app, name, "active", "user"), `技能 ${name} 已启用。`);
      if (kind === "agent" && name && findAgentSpec(app, name)) return (saveAgentSpec(app, { name, status: "active" }, "user"), `Agent 档案 ${name} 已启用。`);
      return "用法：/approve agent <名称> 或 /approve skill <名称>";
    },
  },
  mode: {
    chain: "sets",
    usage: "/mode [chat|topic]",
    help: "群里：整个群一个会话（chat），还是每个话题各自独立（topic）",
    run: ({ app, thread, args }) => {
      if (!thread.key) return refuse("只有群聊和私聊会话可以设置。");
      const v = args.trim();
      if (v !== "chat" && v !== "topic") {
        const now = `当前：${chatSettings(app, thread.channel, chatKey(thread)).mode ?? "默认（有话题时按话题）"}。用法：/mode chat 或 /mode topic`;
        return v ? refuse(now) : now;
      }
      setChatSettings(app, thread.channel, chatKey(thread), { mode: v });
      return v === "topic" ? "此群的每个话题将各自是一个会话。" : "此群的所有消息（包括话题）将共用一个会话。";
    },
  },
  idle: {
    usage: "/idle <小时>",
    help: "此聊天空闲多久后自动开始新会话（0 表示不自动）",
    run: ({ app, thread, args }) => {
      if (!thread.key) return "网页会话不会自动更换。";
      const h = Number(args.trim());
      if (!Number.isFinite(h) || h < 0) return `当前：${chatSettings(app, thread.channel, chatKey(thread)).idleHours ?? app.config.sessions.idleHours} 小时。用法：/idle 12`;
      setChatSettings(app, thread.channel, chatKey(thread), { idleHours: h });
      return h ? `空闲超过 ${h} 小时后的消息会开始新会话（会带上上一段的摘要）。` : "此聊天不再自动开始新会话。";
    },
  },
  remember: {
    usage: "/remember <内容>",
    help: "直接记一条记忆（不经过助理）",
    run: ({ app, thread, args, inb }) => {
      if (!args.trim()) return "用法：/remember 内容";
      const m = remember(app, { spaceId: thread.spaceId, kind: "fact", content: args.trim(), createdBy: "user", sourceRefs: [`conv:${thread.id}`], userId: inb.userId && inb.userId !== OWNER ? inb.userId : null });
      return `已记住（${m.id}）。`;
    },
  },
  todo: {
    usage: "/todo <事项>",
    help: "直接记一条待办",
    run: ({ app, thread, args, inb }) => {
      if (!args.trim()) return "用法：/todo 事项";
      const i = upsertItem(app, undefined, { spaceId: thread.spaceId, kind: "todo", title: args.trim(), sourceRefs: [`conv:${thread.id}`], userId: inb.userId ?? OWNER }, "user");
      return `已加待办（${i.id}）。`;
    },
  },
  search: {
    usage: "/search <关键词>",
    help: "直接检索知识库（不经过助理）",
    run: async ({ app, thread, args, inb }) => {
      if (!args.trim()) return "用法：/search 关键词";
      const own = inb.userId && inb.userId !== OWNER ? `personal-${inb.userId}` : "personal";
      const allowed = accessibleSpaces(app, inb.userId ?? OWNER);
      const related = relatedIds(app, thread.spaceId).filter((id) => !allowed || allowed.includes(id));
      const hits = await search(app, args.trim(), { userId: inb.userId ?? OWNER, spaces: [...new Set([thread.spaceId, ...related, own])], limit: 8 });
      return hits.length
        ? hits.map((h, i) => `${i + 1}. ${h.spaceId !== thread.spaceId && h.type !== "page" ? `[${h.spaceId}] ` : ""}${h.type === "page" ? `页面 ${h.path}` : h.type === "memory" ? `记忆 ${h.id}` : `${h.uri ?? h.title}${h.lineStart ? `:${h.lineStart}` : ""}`}\n   ${truncate(h.snippet.replace(/\s+/g, " "), 120)}`).join("\n")
        : "没有命中。";
    },
  },
  review: {
    usage: "/review [目标id|stop]",
    help: "在聊天里复习到期的卡片：看题 → 回任意内容看答案 → 回 1～4 打分",
    run: ({ app, thread, args, inb }) => {
      const arg = args.trim();
      if (arg === "stop") {
        const done = thread.settings.review?.done ?? 0;
        updateThread(app, thread.id, { settings: { review: null } });
        return `已结束复习，本次复习了 ${done} 张。`;
      }
      return nextCard(app, thread, inb.userId ?? OWNER, arg || undefined, 0);
    },
  },
  复盘: {
    usage: "/复盘",
    help: "在网页另开一段对话复盘最近问答；在飞书回复某条回答发此指令，可选中那一轮",
    run: async ({ app, thread, args, inb }) => {
      const lark = inb.channel === "lark" || inb.channel?.startsWith("lark:");
      if (inb.userId !== OWNER || inb.asker || inb.speaker || inb.fromAsk || inb.meta) return "只有本人可以复盘对话。";
      if (args) return "用法：/复盘。要选某一轮，请回复那条助手回答。";
      if (lark && !webBase(app)) return "请先在设置 → 渠道填写 omem 的网页地址，再发 /复盘。";
      const { startConversationReview } = await import("./conversation-review.ts");
      let conversationId = thread.id;
      let runId: string | undefined;
      const quote = inb.quote?.messageId;
      if (lark && quote) {
        const sent = one<{ run_id: string }>(app.db, "select run_id from lark_sent where message_id = ? and chat_id = ? and purpose = 'answer' and run_id is not null", quote, inb.chatId ?? "");
        runId = sent?.run_id ?? one<{ run_id: string }>(app.db, `select m.run_id from messages m join conversations c on c.id = m.conversation_id
          where m.role = 'assistant' and m.run_id is not null and (c.external_id = ? or substr(c.external_id, 1, length(?) + 1) = ? || '#')
            and json_extract(m.meta,'$.larkMessageId') = ? limit 1`, inb.chatId ?? "", inb.chatId ?? "", inb.chatId ?? "", quote)?.run_id;
        const origin = runId && one<{ id: string }>(app.db, "select json_extract(input,'$.conversationId') id from runs where id = ? and kind = 'ask'", runId)?.id;
        if (!origin) return "没找到这条回答的问答记录。请回复要复盘的助手回答，或到运行页打开复盘。";
        conversationId = origin;
      }
      const review = startConversationReview(app, OWNER, conversationId, { runId });
      return `已新建私人复盘对话。[在网页继续](${webLink(app, `#/ask/${review.id}`)})`;
    },
  },
  watch: {
    usage: "/watch <档案|off> [all|mention|keyword:<正则>] [none|draft|auto]",
    help: "（在群里或带 oc_ 群 id）把这个群的消息交给某个 Agent 档案处理",
    run: async ({ app, thread, args, inb }) => {
      if ((inb.userId ?? OWNER) !== OWNER) return `只有${nameForOthers(app, OWNER)}可以设置群监听。`;
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const chatId = parts[0]?.startsWith("oc_") ? parts.shift()! : thread.channel === "lark" ? chatKey(thread) : "";
      if (!chatId) return "在飞书群里发这个命令，或写上群 id：/watch oc_xxx 档案名 …";
      const { watchChat, unwatchChat } = await import("../channels/lark-watch.ts");
      const { contextsOfChat } = await import("../channels/listen.ts");
      const spec = parts[0];
      if (!spec) {
        const rs = contextsOfChat(app, chatId, OWNER);
        return rs.length ? rs.map((r) => `${chatId} 在关注「${r.name}」里，交给 ${r.spec} 处理：${r.knobs.listen}${r.knobs.pattern ? ` ${r.knobs.pattern}` : ""}，回复 ${r.knobs.reply}`).join("\n") : `${chatId} 没有设置关注。`;
      }
      if (spec === "off") {
        await unwatchChat(app, chatId);
        return `已取消 ${chatId} 的关注。`;
      }
      const onArg = parts.find((p) => /^(all|mention|keyword:)/.test(p)) ?? "all";
      const reply = (parts.find((p) => /^(none|draft|auto)$/.test(p)) ?? "draft") as "none" | "draft" | "auto";
      const on = onArg.startsWith("keyword:") ? "keyword" : (onArg as "all" | "mention");
      await watchChat(app, chatId, { spec, on, pattern: on === "keyword" ? onArg.slice(8) : undefined, reply });
      return `已设置：${chatId} 的${on === "all" ? "新消息" : on === "mention" ? " @ 消息" : `匹配 ${onArg.slice(8)} 的消息`}交给 ${spec}，回复方式 ${reply}${reply === "auto" ? "（机器人需要在群里）" : ""}。`;
    },
  },
  [PAIR_COMMAND_ALIASES.name]: {
    usage: pairUsage(),
    help: `查看或设置这个会话的 ${PAIR_LABELS.name}，单独打开可越过总开关`,
    run: ({ app, thread, args, inb }) => {
      if (inb.asker || inb.speaker) return `${PAIR_LABELS.name} 只跟本人和成员自己的提问。`;
      const doubleWord = Object.entries(PAIR_COMMAND_ALIASES.actions).find(([, action]) => action === "double")![0];
      const words = args.trim().match(/^(\S+)(?:\s+([\s\S]*))?$/);
      const doubleQuestion = words?.[1] === doubleWord && args.trim().replace(/\s+/g, " ") !== doubleWord + " 关" ? words[2]?.trim() ?? "" : "";
      if (args.trim() === doubleWord || doubleQuestion) {
        if (!app.config.pairing.double.enabled) return PAIR_LABELS.doubleDisabled;
        if (!doubleRequestAllowed(app, thread, inb.userId ?? OWNER)) return `${PAIR_LABELS.double} 没有对这个渠道或成员打开。`;
        if (doubleQuestion) return { thread, task: doubleQuestion, pairDouble: true };
        updateThread(app, thread.id, { settings: { pairing: { ...thread.settings.pairing, double: { pendingFor: inb.userId ?? OWNER } } } });
        return `下一问${PAIR_LABELS.double}，用掉一次后恢复平时的回答。`;
      }
      const action = PAIR_COMMAND_ALIASES.actions[args.trim().replace(/\s+/g, " ") as keyof typeof PAIR_COMMAND_ALIASES.actions];
      if (args && !action) return `用法：${pairUsage()}`;
      const pairing = { ...thread.settings.pairing };
      if (action === "off" || action === "steady" || action === "frugal") {
        pairing.scout = { ...pairing.scout, enabled: action !== "off" };
        pairing.check = { ...pairing.check, enabled: action === "steady" };
        pairing.watch = { enabled: false };
        pairing.double = { pendingFor: null };
      } else if (action === "double-off") {
        if ((inb.userId ?? OWNER) !== OWNER && pairing.double?.pendingFor !== inb.userId) return `本会话没有你待用的${PAIR_LABELS.double}。`;
        pairing.double = { pendingFor: null };
      } else if (action === "watch" || action === "watch-off") {
        pairing.watch = { enabled: action === "watch" };
      } else if (action?.startsWith("scout")) {
        pairing.scout = { enabled: true, deliver: action === "scout-hold" ? "hold" : action === "scout-followup" ? "followup" : pairing.scout?.deliver };
      } else if (action?.startsWith("check")) {
        pairing.check = { enabled: true, deliver: action === "check-hold" ? "hold" : action === "check-followup" ? "followup" : pairing.check?.deliver };
      }
      if (action) updateThread(app, thread.id, { settings: { pairing } });
      const status = (part: "scout" | "check") => {
        const cfg = app.config.pairing[part], override = pairing[part];
        const enabled = override?.enabled ?? cfg.enabled, deliver = override?.deliver ?? cfg.deliver;
        return `${enabled ? `${PAIR_LABELS[part]} · ${deliver === "hold" ? part === "check" ? PAIR_LABELS.checkHold : PAIR_LABELS.hold : PAIR_LABELS.followup}` : "关"}（${override ? "会话设置" : "跟随总设置"}）`;
      };
      return `本会话 ${PAIR_LABELS.name}：${status("scout")}；${PAIR_LABELS.check}：${status("check")}；${PAIR_LABELS.watch}：${(pairing.watch?.enabled ?? app.config.pairing.watch.enabled) ? "开" : "关"}（${pairing.watch ? "会话设置" : "跟随总设置"}）；${PAIR_LABELS.double}：${pairing.double?.pendingFor === (inb.userId ?? OWNER) ? "下一问待用" : "没有待用的一次"}。`;
    },
  },
  调研: {
    usage: "/调研 <问题>",
    help: "开长任务交给调研角色，核对来源后把结论交回当前会话",
    run: async ({ app, thread, args, inb }) => {
      if (inb.asker || inb.speaker) return "请在本人或成员自己的会话里发起调研。";
      if (!args) return "用法：/调研 <问题>";
      const { startResearchLongTask } = await import("../web/command.ts");
      const { task } = startResearchLongTask(app, thread, inb.userId ?? OWNER, args);
      return `已交给调研角色，[查看进度](${webLink(app, `#/ask/${task.threadId}`)})。结论和报告会回到本会话。`;
    },
  },
  whoami: {
    usage: "/whoami",
    help: "我是谁、能访问哪些空间",
    run: ({ app, inb }) => {
      const id = inb.userId ?? OWNER;
      const spaces = accessibleSpaces(app, id);
      return `${userName(app, id)}（${id}）· 可访问空间：${spaces ? spaces.join(", ") || "无" : "全部"}`;
    },
  },
  login: {
    usage: "/login",
    help: "在私聊里取一个网页登录链接（5 分钟内有效，只能用一次）",
    run: async ({ app, inb, thread }) => {
      if (inb.isGroup || !/^(lark|telegram|onebot)(:|$)/.test(thread.channel)) return "登录链接只在和机器人的私聊里发。";
      const base = app.config.webUrl?.trim().replace(/\/+$/, "");
      if (!app.config.auth.enabled || !base) return "omem 还没有打开多人登录，或没有填网页地址（设置 → 成员 / 渠道）。";
      const { createLoginLink } = await import("../auth/login.ts");
      const code = createLoginLink(app, inb.userId ?? OWNER, thread.channel);
      return `在浏览器里打开，点“登录”：${base}/api/auth/link/${code}\n\n5 分钟内有效，只能用一次，不要转发给别人。`;
    },
  },
  跟进: {
    usage: "/跟进 [AI] 任务",
    help: "开长任务；在任务话题里看状态、暂停、继续、结束、加时或换 AI",
    run: async ({ app, thread, args, inb }) => (await import("./supervisor-command.ts")).supervisorCommand(app, thread, args, inb),
  },
  演示: {
    usage: "/演示 <要教什么>",
    help: "开始一次演示：之后在 Chrome 扩展里选中页面上的内容、录制，和你在飞书里发的消息都记进这次演示，/演示结束 后交给助手整理（在关注的群里发会连上那个关注）；不带内容看现在的演示",
    run: async ({ app, thread, args, inb }) => {
      if ((inb.userId ?? OWNER) !== OWNER) return `只有${nameForOthers(app, OWNER)}可以演示。`;
      const demos = await import("../remote/demos.ts");
      const goal = args.trim();
      if (!goal || goal === "结束") {
        if (goal === "结束") return commands["演示结束"].run({ app, thread, args: "", inb });
        const d = demos.currentDemo(app);
        return d ? `正在演示「${d.goal}」（${d.id}${d.context ? `，关注「${d.context.name}」` : ""}），${demoCounts(d)}。做完发 /演示结束。` : "现在没有在演示。用法：/演示 要教什么（例如 /演示 值班群里有人报退款失败时怎么查）";
      }
      const L = await import("../channels/listen.ts");
      // Sent in a 关注's handling conversation or in one of its groups: the demonstration is about it.
      const context = L.contextOfConversation(app, thread.id) ?? (thread.key ? L.contextsOfChat(app, chatKey(thread), OWNER)[0] ?? null : null);
      const d = demos.startDemo(app, OWNER, { goal, contextId: context?.id ?? null });
      return [
        `开始演示「${d.goal}」（${d.id}${d.context ? `，关注「${d.context.name}」` : ""}）。`,
        "在 Chrome 扩展里选中的页面内容和录制会记进这次演示，你在飞书里发的消息结束时一起收。",
        `做完发 /演示结束（默认整理成${d.context ? "这个关注的经验" : "技能"}；也可以 /演示结束 技能、/演示结束 经验、/演示结束 不整理）。`,
      ].join("\n");
    },
  },
  演示结束: {
    usage: "/演示结束 [技能|经验|不整理]",
    help: "结束现在的演示，交给助手整理成技能或经验（不整理：只结束）",
    run: async ({ app, args, inb }) => {
      if ((inb.userId ?? OWNER) !== OWNER) return `只有${nameForOthers(app, OWNER)}可以演示。`;
      const demos = await import("../remote/demos.ts");
      const d = demos.currentDemo(app);
      if (!d) return "现在没有在演示。";
      const organize = parseDemoOrganize(args, !!(d.context || d.item));
      if (!organize) return "用法：/演示结束 [技能|经验|不整理]";
      if (organize === "lessons" && !d.context && !d.item) return "这次演示没有连着关注或事项，整理不成经验：发 /演示结束 技能，或 /演示结束 不整理。";
      const r = await demos.stopDemo(app, OWNER, d.id, organize);
      const base = app.config.webUrl?.trim().replace(/\/+$/, "");
      const where = base ? `${base}/#/ask/${r.conversationId}` : `会话 ${r.conversationId}`;
      const got = demoCounts(r.demo);
      return organize === "none" ? `演示「${d.goal}」结束，${got}，先不整理。之后要整理，在 ${where} 里跟助手说。` : `演示「${d.goal}」结束，${got}。助手在整理成${organize === "skill" ? "技能" : "经验"}，会先跟你确认：${where}`;
    },
  },
  runs: {
    usage: "/runs",
    help: "最近的后台任务",
    run: ({ app }) =>
      listRuns(app, { limit: 10 })
        .map((r) => `- ${r.id} [${r.kind}/${r.status}] ${truncate(r.title, 40)}`)
        .join("\n") || "没有任务。",
  },
};

function nextCard(app: App, thread: Thread, userId: string, goalId: string | undefined, done: number): string {
  const [card] = dueCards(app, { userId, goalId }, 1);
  if (!card) {
    updateThread(app, thread.id, { settings: { review: null } });
    return done ? `复习完了，本次 ${done} 张，暂时没有到期的卡。` : "现在没有到期的卡片。";
  }
  const left = studyStats(app, { userId, goalId }).due;
  updateThread(app, thread.id, { settings: { review: { cardId: card.id, stage: "front", goalId, done } } });
  return `**${card.front}**\n\n（还有 ${left} 张。先想一想，回复任意内容看答案；/review stop 结束）`;
}

/**
 * While a review is running in this thread, plain replies drive it instead of
 * going to the assistant. Returns null when no review is active.
 */
export function reviewReply(app: App, thread: Thread, text: string, userId: string): string | null {
  const r = thread.settings.review;
  if (!r) return null;
  const t = text.trim();
  if (r.stage === "front") {
    const card = getCard(app, r.cardId);
    updateThread(app, thread.id, { settings: { review: { ...r, stage: "rate" } } });
    return `${card.back}\n\n记得怎么样？回复 1 忘了 · 2 很吃力 · 3 记得 · 4 很轻松`;
  }
  const m = /^[1-4]$/.exec(t);
  if (!m) return "回复 1～4 给这张卡打分，或 /review stop 结束复习。";
  reviewCard(app, r.cardId, Number(t) as 1 | 2 | 3 | 4);
  return nextCard(app, thread, userId, r.goalId, r.done + 1);
}

function line(name: string) {
  const c = commands[name];
  return `${c.usage} — ${c.help}`;
}

/** What `/演示结束 …` asks for; without a word, lessons when the demonstration is about a 关注 or an item. */
export function parseDemoOrganize(args: string, linked: boolean): "skill" | "lessons" | "none" | null {
  const a = args.trim();
  if (!a) return linked ? "lessons" : "skill";
  if (/^(技能|skill|步骤|流程)$/i.test(a)) return "skill";
  if (/^(经验|lessons?|做法)$/i.test(a)) return "lessons";
  if (/^(不整理|只结束|none|不用)$/i.test(a)) return "none";
  return null;
}

const demoCounts = (d: { entries: { recording: number; pick: number; lark: number; remote: number } }) => {
  const e = d.entries;
  const parts = [e.recording + e.remote ? `录制 ${e.recording + e.remote} 个` : "", e.pick ? `选中的内容 ${e.pick} 条` : "", e.lark ? `飞书消息 ${e.lark} 段` : ""].filter(Boolean);
  return parts.length ? `记下${parts.join("、")}` : "还没记下东西";
};

/**
 * `/name args`; Chinese names may run into their arguments (`/演示给商户开通退款`): the longest
 * Chinese command the word starts with takes the rest as arguments.
 */
export function parseCommand(text: string): { name: string; args: string } | null {
  const m = /^\/([a-z]+|[一-鿿]+)(?:@\S+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return null;
  const word = m[1].toLowerCase();
  const args = (m[2] ?? "").trim();
  if (commands[word] || /^[a-z]+$/.test(word)) return { name: word, args };
  const name = Object.keys(commands).filter((k) => /^[一-鿿]/.test(k) && word.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  return name ? { name, args: `${word.slice(name.length)} ${args}`.trim() } : null;
}

type ChainStep =
  | { kind: "command"; name: string; args: string; text: string }
  | { kind: "ai"; spec: AiSpec; save: boolean; text: string };

/** Commands people other than the user (guests, someone else's addition) may not use. */
const othersMayNot = ["ai", "agent", "model", "topic"];

/**
 * The commands written together at the start of a message (`/opus5.5 /topic 问题`), with the words
 * they leave for the task. A `/word` after the first command starts the next one only when it is a
 * command that may be chained (`chain` set) or an AI name; any other `/word` (a path such as /tmp/a.txt,
 * `/status`, an unknown word) stays in the words of the command before it. The chain ends at the first
 * command that takes words as its task: a command without `chain`, `/new` or `/topic` with words of their
 * own, an AI name followed by a question. Null when the text does not start with a command.
 */
export function parseCommandChain(app: App, text: string, userId?: string): { steps: ChainStep[]; task: string } | null {
  const src = text.trim();
  const starts = [...src.matchAll(/(?:^|\s)\//g)].map(m => m.index + m[0].length - 1);
  if (starts[0] !== 0) return null;
  const until = (k: number) => (k < starts.length ? starts[k] : src.length);
  const headOf = (piece: string, first: boolean): { name: string } | { ai: true } | null => {
    const p = parseCommand(piece);
    if (p && Object.hasOwn(commands, p.name) && (first || commands[p.name].chain)) return { name: p.name };
    const a = parseAiCommand(app, piece, userId);
    return a && typeof a !== "string" ? { ai: true } : null;
  };
  const steps: ChainStep[] = [];
  let task = "";
  for (let i = 0; i < starts.length;) {
    const head = headOf(src.slice(starts[i], until(i + 1)).trim(), i === 0);
    if (!head) break;
    const all = src.slice(starts[i]).trim();
    if ("name" in head && !commands[head.name].chain) {
      steps.push({ kind: "command", name: head.name, args: parseCommand(all)!.args, text: all });
      break;
    }
    let j = i + 1;
    while (j < starts.length && !headOf(src.slice(starts[j], until(j + 1)).trim(), false)) j++;
    const own = src.slice(starts[i], until(j)).trim();
    if ("ai" in head) {
      const p = parseAiCommand(app, own, userId) as { spec: AiSpec; save: boolean };
      if (p.spec.rest || p.spec.unknown) {
        // A question (or words that do not name a model) after the AI: the rest of the message is its.
        const whole = parseAiCommand(app, all, userId) as { spec: AiSpec; save: boolean };
        steps.push({ kind: "ai", ...whole, text: all });
        task = whole.spec.rest;
        break;
      }
      steps.push({ kind: "ai", ...p, text: own });
    } else {
      const p = parseCommand(own)!;
      if (commands[head.name].chain === "opens" && p.args) {
        task = parseCommand(all)!.args;
        steps.push({ kind: "command", name: head.name, args: task, text: all });
        break;
      }
      steps.push({ kind: "command", name: head.name, args: p.args, text: own });
    }
    i = j;
  }
  return steps.length ? { steps, task } : null;
}

/**
 * Several commands written together: `/new` or `/topic` first, then the others in the order written,
 * acting on the conversation it opened; the task goes to the conversation that results. Everything is
 * parsed and the AIs checked before anything runs; a command that does not take effect stops the rest,
 * and the one reply says what took effect and what did not.
 */
async function runChain(app: App, thread: Thread, steps: ChainStep[], task: string, inb: Inbound): Promise<CommandResult> {
  const userId = commandUser(inb);
  const isOpener = (s: ChainStep) => s.kind === "command" && commands[s.name].chain === "opens";
  const openers = steps.filter(isOpener);
  const none = "这条消息里的命令都没有执行。";
  if (openers.length > 1) return `一条消息只能开一个新会话或话题：${openers.map(s => s.text.split(/\s/, 1)[0]).join("、")} 选一个。${none}`;
  for (const s of steps) {
    if (s.kind !== "ai") continue;
    if (s.spec.unknown) return `${s.text}：${s.spec.unknown}\n${none}`;
    if (s.spec.ambiguous) return `${s.text} 对得上几个模型（${s.spec.ambiguous.map(p => p.model).join("、")}），和别的命令连着写时请写完整的模型名。${none}`;
    try {
      checkCommandPick(app, thread, userId, s.spec.ai!, s.save);
    } catch (e) {
      return `${s.text}：${(e as Error).message}\n${none}`;
    }
  }
  const lastAi = steps.findLast(s => s.kind === "ai" && !s.save);
  const order = [...openers, ...steps.filter(s => !isOpener(s))];
  let current = thread;
  let result = null as CommandTask | null;
  const lines: string[] = [];
  for (const [k, s] of order.entries()) {
    let r: CommandResult | Refusal;
    try {
      r = s.kind === "ai"
        ? applyAiSpec(app, current, userId, { ...s.spec, rest: s === lastAi ? task : "" }, s.save ? "save" : "chat")
        : await commands[s.name].run({ app, thread: current, args: isOpener(s) ? task : s.args, inb, chained: true });
    } catch (e) {
      r = refuse(`命令失败：${(e as Error).message}`);
    }
    // An opener answers in words only when it could not open anything.
    if (isOpener(s) && typeof r === "string") r = refuse(r);
    if (isRefusal(r)) {
      const left = order.slice(k + 1).map(x => x.text.split(/\s/, 1)[0]);
      const reply = [
        ...lines,
        `${s.text.split(/\s/, 1)[0]} 没有生效：${r.refused}`,
        left.length ? `后面的 ${left.join("、")} 没有执行。` : "",
        task ? "问题没有交给 AI，改好后再发一次。" : "",
      ].filter(Boolean).join("\n");
      return current.id === thread.id ? reply : { thread: current, task: "", reply };
    }
    if (typeof r === "string") lines.push(r);
    else {
      current = r.thread;
      result = { ...result, ...r, notes: [...result?.notes ?? [], ...r.notes ?? []], turnAi: r.turnAi ?? result?.turnAi, pairDouble: r.pairDouble || result?.pairDouble };
      if (r.reply) lines.push(r.reply);
    }
  }
  if (!result) return lines.join("\n");
  // With a task the receipts go with the turn (its steps), as for one command; without, they are the reply.
  return task
    ? { thread: current, task, turnAi: result.turnAi, pairDouble: result.pairDouble, notes: [...lines, ...result.notes ?? []] }
    : { thread: current, task: "", reply: [...lines, ...result.notes ?? []].join("\n") };
}

/** Run a slash command, or several written together; null when the text is not a known command. */
export async function runCommand(app: App, thread: Thread, text: string, inb: Inbound): Promise<CommandResult | null> {
  const p = parseCommand(text);
  const cmd = p && Object.hasOwn(commands, p.name) ? commands[p.name] : undefined;
  const others = !!(inb.asker || inb.speaker || inb.fromAsk || inb.meta);
  try {
    const chain = parseCommandChain(app, text, inb.userId);
    if (chain && chain.steps.length > 1) {
      // Someone else's words: any command they may not use makes the whole message plain text.
      if (others && chain.steps.some(s => s.kind === "ai" || othersMayNot.includes(s.name))) return null;
      return await runChain(app, thread, chain.steps, chain.task, inb);
    }
    if (others) {
      if (!cmd || othersMayNot.includes(p!.name)) return null;
    }
    if (cmd && p) {
      const r = await cmd.run({ app, thread, args: p.args, inb });
      return isRefusal(r) ? r.refused : r;
    }
    return aiCommand(app, thread, text, inb);
  } catch (e) {
    return `命令失败：${(e as Error).message}`;
  }
}

export const commandNames = Object.keys(commands);

/**
 * The owner's own command (`commands.shortcuts`) the text starts with: `/neon 改一下` with `neon` →
 * `/agy gemini-4-neon` gives `/agy gemini-4-neon 改一下`. A Chinese name may run into its words like the
 * built-in ones. Expanded once: the text it gives is read as typed, never as another shortcut.
 */
export function expandShortcut(app: App, text: string): string | null {
  const m = /^\/(\S+)([\s\S]*)$/.exec(text.trim());
  if (!m) return null;
  const word = m[1].toLowerCase();
  const shortcut = (app.config.commands?.shortcuts ?? []).map(s => ({ ...s, key: s.name.toLowerCase() }))
    .filter(s => word === s.key || (/^\p{Script=Han}/u.test(s.key) && word.startsWith(s.key)))
    .sort((a, b) => b.key.length - a.key.length)[0];
  if (!shortcut) return null;
  const rest = (m[1].slice(shortcut.key.length) + m[2]).trim();
  return rest ? `${shortcut.text} ${rest}` : shortcut.text;
}

/** Every command for 设置 → 系统 → 命令, by what it is for (the groups of /help all). */
export const builtinCommands = () => {
  const groups: [string, string[]][] = [
    ["会话", ["new", "topic", "status", "stop", "sessions", "resume", "link", "summary", "compact"]],
    ["选 AI 与路由", ["ai", "model", "agent", "as", "agents", "skills", "approve", "space", "mode", "idle", "watch"]],
    ["快捷", ["remember", "todo", "search", "review", "复盘", "跟进", "演示", "演示结束", "runs", "whoami", "login", "help"]],
  ];
  const listed = new Set(groups.flatMap(([, names]) => names));
  const others = commandNames.filter(n => !listed.has(n));
  if (others.length) groups.push(["其他", others]);
  return groups.map(([group, names]) => ({ group, commands: names.filter(n => commands[n]).map(name => ({ name, usage: commands[name].usage, help: commands[name].help })) }));
};

/** Keep routing and posting permissions, but leave history and temporary model/review state behind. */
function freshSettings(thread: Thread): Thread["settings"] {
  const { spec, profile, lark, isolatedTopic } = thread.settings;
  return { spec, profile, lark, isolatedTopic };
}

/** Message history helper for /status-like views elsewhere. */
export function lastMessages(app: App, threadId: string, n = 5) {
  return threadMessages(app, threadId, { limit: n });
}

// /model card for Feishu (built from the thread's current model state).
async function modelCardCommand(c: Ctx) {
  const { modelCard } = await import("../channels/lark-model-card.ts");
  return modelCard(c.app, c.thread.id);
}

// /model helpers: probe cache and loose "name effort=high" parsing.
/** What the thread's person can choose: their own account's models when they are logged in to the backend. */
function cachedProbeSync(app: App, profileId?: string, userId?: string): ProbeInfo | null {
  return profileId ? userProbe(app, userId, profileId) : null;
}
export function parseModelArgs(text: string): { model?: string; effort?: string } {
  const effort = /\beffort\s*[=:]\s*([a-z0-9.-]+)/i.exec(text)?.[1]?.toLowerCase();
  const model = text.replace(/\beffort\s*[=:]\s*[a-z0-9.-]+/i, "").trim() || undefined;
  return { model, effort };
}
