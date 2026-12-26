import { seqFilter, seqMap } from "../../core/seq.ts";
import { usesMemberModels } from "../../kernel/agent/backends/member-spend.ts";
import { guestCommands } from "../../kernel/agent/prompt/guest-policy.ts";
import { PAIR_LABELS, PAIR_COMMAND_ALIASES, pairUsage } from "./pair/pair-labels.ts";
import { doubleRequestAllowed } from "./pair/pair-double-request.ts";
import { aiLine, backendLabel, modelLabel } from "../../kernel/agent/ai/model-names.ts";

/** A model as the `/model` command lists it: the ID one types, its name beside it when it has one. */
const idAndName = async (m: string, backend?: string | null) => (await modelLabel(m, backend) !== m ? `${m}（${await modelLabel(m, backend)}）` : m);
/** A backend as `/agent` lists it: the ID one types, beside it its name (how it runs) and, when given, its model by name. */
const backendChoice = async (p: { id: string; model?: string }, withModel = false) => {
  const named = await aiLine({ profile: p.id, model: withModel ? p.model : undefined });
  return named && named !== p.id ? `${p.id}（${named}）` : p.id;
};
import { aiCommand, applyAiSpec, checkCommandPick, parseAiCommand, type CommandTask } from "../../kernel/agent/backends/ai-command.ts";
import type { AiSpec } from "../../kernel/agent/prompt/ai-spec.ts";
import { effortsFor, userProbe, type ProbeInfo } from "../improve/probe.ts";
import { isAiMember } from "../../kernel/agent/accounts/accounts.ts";
import { memberAi, memberThreadAi, setMemberAi, setMemberThreadAi } from "../../kernel/agent/accounts/member-ai.ts";
import { threadActor } from "../../kernel/agent/session/sessions.ts";
import { policyReason } from "../../kernel/agent/prompt/ai-policy.ts";
import { actorScope, resolveRunProfile } from "../../kernel/agent/run/runner.ts";
import { resolveModelOption } from "../../kernel/agent/backends/models.ts";
import { backendAvailable } from "../../kernel/agent/backends/availability.ts";
import type { App } from "../../core/app.ts";
import { allProfiles, saveConfig, type Config } from "../../core/config.ts";
import { HttpError, truncate, webLink } from "../../core/util.ts";
import { accessibleSpaces, nameForOthers, OWNER, turnSpaceFor, userName } from "../../core/users.ts";
import { can, runAudience } from "../../kernel/identity/permissions.ts";
import type { Inbound } from "../../kernel/agent/session/inbox.ts";
import { createRun, listRuns } from "../../kernel/agent/run/runs.ts";
import { releaseThreadSession } from "../../kernel/agent/session/sessions.ts";
import { findAgentSpec, listAgentSpecs, listSkills, setSkillStatus, findSkill, saveAgentSpec } from "../../kernel/agent/prompt/specs.ts";
import { chatSettings, setChatSettings, threadMessages, updateThread, type Thread } from "../../kernel/agent/session/threads.ts";
import { type Ctx, type CommandResult, type Refusal, refuse, isRefusal, type Command, chatKey } from "./commands/types.ts";
import { sessionCommands } from "./commands/sessions.ts";
import { knowledgeCommands } from "./commands/knowledge.ts";
import { chatContextCommands } from "./commands/chat-context.ts";
import { chatWatch, chatModelCard } from "./channel-points.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";

export { stopConversationRuns } from "./commands/sessions.ts";
export { reviewReply } from "./commands/knowledge.ts";

/**
 * Slash commands talk to omem itself, without a model: thread control
 * (/new /resume /link /stop /status), routing (/space /agent /as /mode),
 * quick capture (/remember /todo) and lookups (/search /sessions /runs).
 * /new and /topic can return a fresh conversation with a task for the model.
 * Unknown `/words` fall through to the assistant as ordinary text.
 */

/** /skills and /approve skill while the skills module is off (the skill catalog is closed). */
const SKILLS_OFF = "技能模块已关闭。";

const commands: Record<string, Command> = {
  help: {
    usage: "/help [all]",
    help: "列出命令",
    run: ({ app, args, inb }) => args.toLowerCase() !== "all" || inb.asker || inb.speaker ? [
      line("topic"), "/<后端> [模型] [强度] [任务] — 换 AI，带任务时立刻开做，之后的对话也接着用（/ai off 恢复）；也可用组名",
      "/跟进 [AI] 任务 — 让指定的 AI 持续跟进", line("stop"), line("new"), "后端名、启动命令名、你加的别名都能当命令。完整清单见 /help all，或网页 设置 → 系统 → 命令。",
    ].join("\n") : [
        "/<后端或组名> [模型] [强度] [任务] — 换 AI。后端名、启动命令名、你加的别名都能当命令。",
        "**会话**",
        ...["new", "topic", "status", "stop", "sessions", "resume", "link", "summary", "compact", "context", "idle", PAIR_COMMAND_ALIASES.name].map(line),
        "",
        "**路由**",
        ...["space", "agent", "model", "ai", "as", "guest", "agents", "skills", "approve", "mode", "watch"].map(line),
        "",
        "**快捷**",
        ...["remember", "todo", "search", "review", "复盘", "跟进", "调研", "runs", "whoami", "login", "演示", "演示结束"].map(line),
        "",
        ...((s) => s.length ? ["**我的命令**", ...s.map(c => `/${c.name} — ${c.description || c.text}`), ""] : [])(app.config.commands?.shortcuts ?? []),
        "其他文字照常交给助理。",
      ].join("\n"),
  },
  ...sessionCommands,
  ...chatContextCommands,
  ai: {
    chain: "sets",
    usage: "/ai off | save <后端或组名> [模型] [强度]",
    help: "恢复会话默认 AI，或保存这类任务的默认 AI",
    run: async ({ app, thread, args, inb }) => {
      if (args.toLowerCase() !== "off") {
        const parsed = await parseAiCommand(app, "/ai " + args, inb.userId);
        if (!parsed || typeof parsed === "string") return refuse(parsed ?? "用法：/ai save 后端 模型 强度，或 /ai off。");
        if (parsed.spec.unknown) return refuse(parsed.spec.unknown);
        return (await aiCommand(app, thread, "/ai " + args, inb))!;
      }
      const userId = inb.userId;
      if (userId !== OWNER) {
        if (!await isAiMember(app, userId)) return refuse("这个账号不能设置会话 AI。");
        await setMemberThreadAi(app, thread.id, userId, { profile: undefined, model: undefined, effort: undefined });
      } else {
        await updateThread(app, thread.id, { settings: { profile: undefined, model: null, effort: null, ownerNamedAi: undefined, auto: null } });
        await releaseThreadSession(thread.id);
      }
      return "已清除你在本会话指定的 AI。";
    },
  },
  model: {
    chain: "sets",
    usage: "/model [模型名] [effort=low|medium|high] | off | save <模型> [effort=…] | save off",
    help: "查看或更换会话模型及思考强度。成员用 save 保存个人默认，off 清除会话选择，save off 清除个人模型和强度",
    run: async ({ app, thread, args, inb, chained }) => {
      const text = args.trim();
      const profiles = allProfiles(app.config);
      const userId = inb.userId;
      if (userId !== OWNER) {
        if (!await isAiMember(app, userId)) return refuse("这个账号不能设置会话模型。");
        const personal = await memberAi(app, userId);
        const local = await memberThreadAi(app, thread, userId);
        const profile = await resolveRunProfile(app, { userId, actor: threadActor(app, thread).actor, profileId: local.profile ?? thread.settings.profile });
        const probe = usesMemberModels(profile) ? null : await cachedProbeSync(app, profile.id, userId);
        if (!text) return [
          `当前后端：${backendLabel(profile.id)} · ${await modelLabel(local.model ?? thread.settings.model ?? profile.model, profile.id) || "默认模型"}`,
          probe?.models.length ? `可选模型：${(await seqMap(probe.models, (m) => idAndName(m, profile.id))).join("、")}` : "",
          "用 /model 模型名 指定你在本会话的模型，用 /model save 模型名 保存为个人默认。",
        ].filter(Boolean).join("\n");
        if (text === "off") {
          await setMemberThreadAi(app, thread.id, userId, { model: undefined, effort: undefined });
          return "已清除你在本会话指定的模型和思考强度。";
        }
        if (text === "save off") {
          await setMemberAi(app, userId, { model: "", effort: "" });
          return "已清除你的个人默认模型和思考强度。";
        }
        const save = text.startsWith("save ");
        const { model, effort } = parseModelArgs(save ? text.slice(5) : text);
        if (!model && !effort) return refuse("用法：/model 模型名 effort=low|medium|high");
        const target = save && personal.profile ? (usesMemberModels({id:personal.profile}) ? null : await cachedProbeSync(app, personal.profile, userId)) : probe;
        const named = model && target?.models.length ? resolveModelOption(model, target.models).value : model;
        if (save) await setMemberAi(app, userId, { model: named ?? personal.model ?? "", effort: effort ?? "" });
        else await setMemberThreadAi(app, thread.id, userId, { model: named, effort });
        return `已设置${save ? "你的个人默认" : "你在本会话的"}模型：${named ? await modelLabel(named, profile.id) : "默认模型"} / ${effort ?? "默认强度"}。`;
      }
      const profileId = thread.settings.profile ?? app.config.agents.roles.assistant ?? app.config.agents.default ?? profiles[0]?.id;
      const profile = profiles.find((p) => p.id === profileId);
      const probe = usesMemberModels(profile) ? null : await cachedProbeSync(app, profileId, thread.userId);
      if (!text) {
        // In Feishu the bare command opens the interactive model card; elsewhere, and among other commands, text.
        if (inb.channel === "lark" && !chained) {
          const card = await chatModelCard("lark")?.modelCard(app, thread.id);
          if (card) return JSON.stringify({ __omem_card: card });
        }
        const models = probe?.models ?? (profile?.model ? [profile.model] : []);
        return [
          `后端：${backendLabel(profileId) || "未配置"}`,
          `本会话：${await modelLabel(thread.settings.model, profileId) || "默认模型"} / ${thread.settings.effort ?? "默认强度"}${thread.settings.model || thread.settings.effort ? "（仅本会话生效）" : ""}`,
          models.length ? `可选模型：${(await seqMap(models, (m) => idAndName(m, profileId))).join(", ")}` : "还没探测过可选模型（网页 Agent 页点“检测模型”，或 /model save 直接填名字）",
          await (async (m) => {
            const list = effortsFor(probe, m);
            if (probe?.effortsByModel && m && !list.length) return `${await modelLabel(m, profileId)} 没有思考强度设置`;
            return list.length ? `可选强度${m && probe?.effortsByModel ? `（${await modelLabel(m, profileId)}）` : ""}：${list.join(", ")}` : "";
          })(thread.settings.model ?? profile?.model),
          "用法：/model gpt-6.1-sol effort=high（本会话）｜/model save gpt-6.1-sol effort=low（存为这类任务默认）｜/model off（恢复默认）",
        ].filter(Boolean).join("\n");
      }
      if (text === "off") {
        await updateThread(app, thread.id, { settings: { model: null, effort: null, ownerNamedAi: thread.settings.profile ? thread.settings.ownerNamedAi : undefined } });
        await releaseThreadSession(thread.id);
        return "本会话恢复使用默认模型和思考强度。";
      }
      const persist = text.startsWith("save ");
      const { model, effort } = parseModelArgs(persist ? text.slice(5) : text);
      if (!model && !effort) return refuse("没看出要改成什么。用法：/model 模型名 effort=low|medium|high");
      if (persist) {
        const { actor } = threadActor(app, thread);
        const prior = "spec" in actor ? actor.spec : app.config.agents.roleModels.assistant?.[profileId!];
        const target = await resolveRunProfile(app, { userId, actor, profileId: "spec" in actor ? undefined : profileId,
          model: model ?? prior?.model, effort: effort ?? prior?.effort });
        const conflict = await policyReason(actorScope(app, actor, "ask"), target);
        if (conflict) return refuse(conflict);
        // An agent spec answering here carries its own model/effort: save it on the spec, since
        // role defaults never apply to spec runs.
        const answering = "spec" in actor ? actor.spec : null;
        if (answering) {
          saveAgentSpec(app, { name: answering.name, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }, "user");
          return `已把 Agent 档案 ${answering.name} 的默认改为 ${model ? await modelLabel(model) : "模型不变"} / ${effort ?? "强度不变"}。`;
        }
        const role = "assistant";
        const next = structuredClone(app.config) as Config;
        const roles = new Map(Object.entries(next.agents.roleModels ?? {}));
        const byProfile = new Map(Object.entries(roles.get(role) ?? {}));
        const cur = byProfile.get(profileId!) ?? {};
        byProfile.set(profileId!, { ...cur, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
        roles.set(role, Object.fromEntries(byProfile));
        next.agents.roleModels = Object.fromEntries(roles);
        await saveConfig(next, app.home);
        Object.assign(app.config, next);
        return `已把 ${role} 类任务用 ${backendLabel(profileId)} 时的默认改为 ${model ? await modelLabel(model, profileId) : "模型不变"} / ${effort ?? "强度不变"}（不影响其他任务和其他会话）。`;
      }
      await updateThread(app, thread.id, { settings: { model: model ?? null, effort: effort ?? null, ownerNamedAi: true } });
      await releaseThreadSession(thread.id);
      return `本会话改用 ${model ? await modelLabel(model, profileId) : "默认模型"} / ${effort ?? "默认强度"}，下一条消息生效。群里只影响这个群/话题；/model off 恢复。`;
    },
  },
  agent: {
    chain: "sets",
    usage: "/agent [后端id|default] | save <后端id|default>",
    help: "本会话使用哪个后端 Agent（codex、claude…）",
    run: async ({ app, thread, args, inb }) => {
      const id = args.trim();
      const profiles = allProfiles(app.config);
      const userId = inb.userId;
      if (userId !== OWNER) {
        if (!await isAiMember(app, userId)) return refuse("这个账号不能设置会话后端。");
        const local = await memberThreadAi(app, thread, userId);
        const available = await seqFilter(profiles, p => backendAvailable(p, app.home, app, userId));
        if (!id) return `当前：${backendLabel(local.profile ?? thread.settings.profile) || "自动选择"}\n可选：${(await seqMap(available, (p) => backendChoice(p))).join("、")}\n用 /agent 后端id 指定本会话，或用 /agent save 后端id 保存个人默认。`;
        const save = id.startsWith("save ");
        const value = save ? id.slice(5).trim() : id;
        if (value !== "default" && !available.some(p => p.id === value)) return refuse(`后端 ${value} 不可用。可选：${(await seqMap(available, (p) => backendChoice(p))).join("、")}`);
        if (save) {
          await setMemberAi(app, userId, { profile: value === "default" ? "" : value, model: "", effort: "" });
          return value === "default" ? "已清除你的个人默认 AI。" : `已将 ${backendLabel(value)} 保存为你的个人默认后端。`;
        }
        await setMemberThreadAi(app, thread.id, userId, { profile: value === "default" ? undefined : value, model: undefined, effort: undefined });
        return value === "default" ? "已清除你在本会话的 AI 选择。" : `你在本会话将使用 ${backendLabel(value)}。`;
      }
      if (!id) return `当前：${backendLabel(thread.settings.profile) || "默认"}\n可选：${(await seqMap(profiles, (p) => backendChoice(p, true))).join(", ")}`;
      if (id !== "default" && !profiles.some((p) => p.id === id)) return refuse(`没有后端 ${id}。可选：${(await seqMap(profiles, (p) => backendChoice(p))).join(", ")}`);
      await updateThread(app, thread.id, { settings: { profile: id === "default" ? undefined : id, ownerNamedAi: id !== "default" || thread.settings.model || thread.settings.effort ? true : undefined } });
      await releaseThreadSession(thread.id);
      return `本会话改用 ${id === "default" ? "默认后端" : backendLabel(id)}。`;
    },
  },
  as: {
    chain: "sets",
    usage: "/as <档案名|off> [任务]",
    help: "让某个 Agent 档案接管本会话；带任务时只交给它做这一件事",
    run: async ({ app, thread, args, inb }) => {
      const [name, ...rest] = args.trim().split(/\s+/);
      if (!name) return `当前回答者：${thread.settings.spec ?? "助理"}。可用档案：${listAgentSpecs(app).map((a) => a.name).join(", ") || "（还没有）"}`;
      if (name === "off") {
        await updateThread(app, thread.id, { settings: { spec: undefined } });
        await releaseThreadSession(thread.id);
        if (thread.key) await setChatSettings(app, thread.channel, chatKey(thread), { spec: undefined });
        return "本会话恢复由助理回答。";
      }
      const spec = findAgentSpec(app, name);
      if (!spec) return refuse(`没有档案 ${name}。可用：${listAgentSpecs(app).map((a) => a.name).join(", ") || "（还没有，可以让助理帮你建）"}`);
      if (spec.status !== "active") return refuse(`档案 ${name} 还是草稿，先 /approve agent ${name}。`);
      if (spec.space && !await can(app, inb.userId, "space.read", spec.space)) return refuse("你不能访问这个档案使用的空间。");
      const task = rest.join(" ");
      if (task) {
        const r = await createRun(app, { kind: "agent", spaceId: spec.space ?? await turnSpaceFor(app, inb.userId, thread.spaceId), userId: inb.userId, title: `${spec.name}：${truncate(task, 50)}`, input: { spec: spec.name, task, threadId: thread.id } });
        return `已交给 ${spec.name}（${r.id}），完成后结果会发回这里。`;
      }
      await updateThread(app, thread.id, { settings: { spec: spec.name } });
      await releaseThreadSession(thread.id);
      return `本会话改由 ${spec.name} 回答：${spec.description}\n（/as off 恢复助理）`;
    },
  },
  agents: {
    usage: "/agents",
    help: "Agent 档案列表（含草稿）",
    run: async ({ app, inb }) => {
      const list = listAgentSpecs(app, { includeDrafts: await can(app, inb.userId, "agents.manage") });
      return list.length ? list.map((a) => `- ${a.name}${a.status === "draft" ? "（草稿）" : ""}：${a.description}`).join("\n") : "还没有 Agent 档案。可以对助理说“建一个负责 xx 的 Agent”。";
    },
  },
  skills: {
    usage: "/skills",
    help: "技能列表（含停用的）",
    run: async ({ app, inb }) => {
      if (!moduleEnabled("skills")) return SKILLS_OFF;
      const list = listSkills(app, { includeDrafts: await can(app, inb.userId, "agents.manage") });
      return list.length ? list.map((s) => `- ${s.name}${s.status === "draft" ? "（停用）" : ""}：${s.description}`).join("\n") : "还没有技能。可以对助理说“把刚才的做法记成技能”。";
    },
  },
  approve: {
    usage: "/approve <agent|skill> <名称>",
    help: "启用助理起草的档案，或停用了的技能",
    run: async ({ app, args, inb }) => {
      if (!await can(app, inb.userId, "agents.manage")) return "没有管理权限，不能启用档案或技能。";
      const [kind, name] = args.trim().split(/\s+/);
      if (kind === "skill" && !moduleEnabled("skills")) return SKILLS_OFF;
      if (kind === "skill" && name && findSkill(app, name)) return (setSkillStatus(app, name, "active", "user"), `技能 ${name} 已启用。`);
      if (kind === "agent" && name && findAgentSpec(app, name)) return (saveAgentSpec(app, { name, status: "active" }, "user"), `Agent 档案 ${name} 已启用。`);
      return "用法：/approve agent <名称> 或 /approve skill <名称>";
    },
  },
  idle: {
    usage: "/idle <小时>",
    help: "此聊天空闲多久后自动开始新会话（0 表示不自动）",
    run: async ({ app, thread, args }) => {
      if (!thread.key) return "网页会话不会自动更换。";
      const h = Number(args.trim());
      if (!args.trim() || !Number.isFinite(h) || h < 0) return `当前：${(await chatSettings(app, thread.channel, chatKey(thread))).idleHours ?? app.config.sessions.idleHours} 小时。用法：/idle 12`;
      await setChatSettings(app, thread.channel, chatKey(thread), { idleHours: h });
      return h ? `空闲超过 ${h} 小时后的消息会开始新会话（会带上上一段的摘要）。` : "此聊天不再自动开始新会话。";
    },
  },
  ...knowledgeCommands,
  watch: {
    usage: "/watch <档案|off> [all|mention|keyword:<正则>] [none|draft|auto]",
    help: "（在群里或带 oc_ 群 id）把这个群的消息交给某个 Agent 档案处理",
    run: async ({ app, thread, args, inb }) => {
      if (inb.userId !== OWNER) return `只有${await nameForOthers(app, OWNER)}可以设置群监听。`;
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const chatId = parts[0]?.startsWith("oc_") ? parts.shift()! : thread.channel === "lark" ? chatKey(thread) : "";
      if (!chatId) return "在飞书群里发这个命令，或写上群 id：/watch oc_xxx 档案名 …";
      const watch = chatWatch("lark");
      const { contextsOfChat } = await import("../intake/listen.ts");
      const spec = parts[0];
      if (!spec) {
        const rs = await contextsOfChat(app, chatId, OWNER);
        return rs.length ? rs.map((r) => `${chatId} 在关注「${r.name}」里，交给 ${r.spec} 处理：${r.knobs.listen}${r.knobs.pattern ? ` ${r.knobs.pattern}` : ""}，回复 ${r.knobs.reply}`).join("\n") : `${chatId} 没有设置关注。`;
      }
      if (spec === "off") {
        await watch?.unwatch(app, chatId);
        return `已取消 ${chatId} 的关注。`;
      }
      const onArg = parts.find((p) => /^(all|mention|keyword:)/.test(p)) ?? "all";
      const reply = (parts.find((p) => /^(none|draft|auto)$/.test(p)) ?? "draft") as "none" | "draft" | "auto";
      const on = onArg.startsWith("keyword:") ? "keyword" : (onArg as "all" | "mention");
      await watch?.watch(app, chatId, { spec, on, pattern: on === "keyword" ? onArg.slice(8) : undefined, reply });
      return `已设置：${chatId} 的${on === "all" ? "新消息" : on === "mention" ? " @ 消息" : `匹配 ${onArg.slice(8)} 的消息`}交给 ${spec}，回复方式 ${reply}${reply === "auto" ? "（机器人需要在群里）" : ""}。`;
    },
  },
  [PAIR_COMMAND_ALIASES.name]: {
    usage: pairUsage(),
    help: `查看或设置这个会话的 ${PAIR_LABELS.name}，单独打开可越过总开关`,
    run: async ({ app, thread, args, inb }) => {
      if (inb.asker || inb.speaker) return `${PAIR_LABELS.name} 只跟本人和成员自己的提问。`;
      const doubleWord = Object.entries(PAIR_COMMAND_ALIASES.actions).find(([, action]) => action === "double")![0];
      const words = args.trim().match(/^(\S+)(?:\s+([\s\S]*))?$/);
      const doubleQuestion = words?.[1] === doubleWord && args.trim().replace(/\s+/g, " ") !== doubleWord + " 关" ? words[2]?.trim() ?? "" : "";
      if (args.trim() === doubleWord || doubleQuestion) {
        if (!app.config.pairing.double.enabled) return PAIR_LABELS.doubleDisabled;
        if (!doubleRequestAllowed(app, thread, inb.userId)) return `${PAIR_LABELS.double} 没有对这个渠道或成员打开。`;
        if (doubleQuestion) return { thread, task: doubleQuestion, pairDouble: true };
        await updateThread(app, thread.id, { settings: { pairing: { ...thread.settings.pairing, double: { pendingFor: inb.userId } } } });
        return `下一问${PAIR_LABELS.double}，用掉一次后恢复平时的回答。`;
      }
      const action = PAIR_COMMAND_ALIASES.actions[args.trim().replace(/\s+/g, " ") as keyof typeof PAIR_COMMAND_ALIASES.actions];
      if (args && !action) return `用法：${pairUsage()}`;
      const pairing = { ...thread.settings.pairing };
      if (action === "off" || action === "steady" || action === "frugal") {
        pairing.scout = { ...pairing.scout, enabled: action !== "off" };
        pairing.check = { ...pairing.check, enabled: action === "steady" };
        pairing.watch = { enabled: false };
        pairing.rewrite = { enabled: false };
        pairing.double = { pendingFor: null };
      } else if (action === "double-off") {
        if (inb.userId !== OWNER && pairing.double?.pendingFor !== inb.userId) return `本会话没有你待用的${PAIR_LABELS.double}。`;
        pairing.double = { pendingFor: null };
      } else if (action === "watch" || action === "watch-off") {
        pairing.watch = { enabled: action === "watch" };
      } else if (action === "rewrite" || action === "rewrite-off") {
        pairing.rewrite = { enabled: action === "rewrite" };
      } else if (action?.startsWith("scout")) {
        pairing.scout = { enabled: true, deliver: action === "scout-hold" ? "hold" : action === "scout-followup" ? "followup" : pairing.scout?.deliver };
      } else if (action?.startsWith("check")) {
        pairing.check = { enabled: true, deliver: action === "check-hold" ? "hold" : action === "check-followup" ? "followup" : pairing.check?.deliver };
      }
      if (action) await updateThread(app, thread.id, { settings: { pairing } });
      const status = (part: "scout" | "check") => {
        const cfg = app.config.pairing[part], override = pairing[part];
        const enabled = override?.enabled ?? cfg.enabled, deliver = override?.deliver ?? cfg.deliver;
        return `${enabled ? `${PAIR_LABELS[part]} · ${deliver === "hold" ? part === "check" ? PAIR_LABELS.checkHold : PAIR_LABELS.hold : PAIR_LABELS.followup}` : "关"}（${override ? "会话设置" : "跟随总设置"}）`;
      };
      const onOff = (part: "watch" | "rewrite") => `${(pairing[part]?.enabled ?? app.config.pairing[part].enabled) ? "开" : "关"}（${pairing[part] ? "会话设置" : "跟随总设置"}）`;
      return `本会话 ${PAIR_LABELS.name}：${status("scout")}；${PAIR_LABELS.check}：${status("check")}；${PAIR_LABELS.watch}：${onOff("watch")}；${PAIR_LABELS.rewrite}：${onOff("rewrite")}；${PAIR_LABELS.double}：${pairing.double?.pendingFor === inb.userId ? "下一问待用" : "没有待用的一次"}。`;
    },
  },
  调研: {
    usage: "/调研 <问题>",
    help: "开长任务交给调研角色，核对来源后把结论交回当前会话",
    run: async ({ app, thread, args, inb }) => {
      if (inb.asker || inb.speaker) return "请在本人或成员自己的会话里发起调研。";
      if (!args) return "用法：/调研 <问题>";
      const { startResearchLongTask } = await import("../../adapters/web-search/command.ts");
      const { task } = await startResearchLongTask(app, thread, inb.userId, args);
      return `已交给调研角色，[查看进度](${webLink(app, `#/ask/${task.threadId}`)})。结论和报告会回到本会话。`;
    },
  },
  whoami: {
    usage: "/whoami",
    help: "我是谁、能访问哪些空间",
    run: async ({ app, inb }) => {
      const id = inb.userId;
      const spaces = await accessibleSpaces(app, id);
      return `${await userName(app, id)}（${id}）· 可访问空间：${spaces ? spaces.join(", ") || "无" : "全部"}`;
    },
  },
  login: {
    usage: "/login",
    help: "在私聊里取一个网页登录链接（5 分钟内有效，只能用一次）",
    run: async ({ app, inb, thread }) => {
      if (inb.isGroup || !/^(lark|telegram|onebot)(:|$)/.test(thread.channel)) return "登录链接只在和机器人的私聊里发。";
      const base = app.config.webUrl?.trim().replace(/\/+$/, "");
      if (!app.config.auth.enabled || !base) return "omem 还没有打开多人登录，或没有填网页地址（设置 → 成员 / 渠道）。";
      const { createLoginLink } = await import("../../kernel/identity/login/login.ts");
      const code = await createLoginLink(app, inb.userId, thread.channel);
      return `在浏览器里打开，点“登录”：${base}/api/auth/link/${code}\n\n5 分钟内有效，只能用一次，不要转发给别人。`;
    },
  },
  跟进: {
    usage: "/跟进 [AI] 任务",
    help: "开长任务；在任务话题里看状态、暂停、继续、结束、加时或换 AI",
    run: async ({ app, thread, args, inb }) => (await import("../supervise/supervisor-command.ts")).supervisorCommand(app, thread, args, inb),
  },
  演示: {
    usage: "/演示 <要教什么>",
    help: "开始一次演示：之后在 Chrome 扩展里选中页面上的内容、录制，和你在飞书里发的消息都记进这次演示，/演示结束 后交给助手整理（在关注的群里发会连上那个关注）；不带内容看现在的演示",
    run: async ({ app, thread, args, inb }) => {
      if (inb.userId !== OWNER) return `只有${await nameForOthers(app, OWNER)}可以演示。`;
      const demos = await import("../../adapters/remote/demos.ts");
      const goal = args.trim();
      if (!goal || goal === "结束") {
        if (goal === "结束") return commands["演示结束"].run({ app, thread, args: "", inb });
        const d = await demos.currentDemo(app, inb.userId);
        return d ? `正在演示「${d.goal}」（${d.id}${d.context ? `，关注「${d.context.name}」` : ""}），${demoCounts(d)}。做完发 /演示结束。` : "现在没有在演示。用法：/演示 要教什么（例如 /演示 值班群里有人报退款失败时怎么查）";
      }
      const L = await import("../intake/listen.ts");
      // Sent in a 关注's handling conversation or in one of its groups: the demonstration is about it.
      const context = await L.contextOfConversation(app, thread.id) ?? (thread.key ? (await L.contextsOfChat(app, chatKey(thread), OWNER))[0] ?? null : null);
      const d = await demos.startDemo(app, OWNER, { goal, contextId: context?.id ?? null });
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
      if (inb.userId !== OWNER) return `只有${await nameForOthers(app, OWNER)}可以演示。`;
      const demos = await import("../../adapters/remote/demos.ts");
      const d = await demos.currentDemo(app, inb.userId);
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
    run: async ({ app, inb }) =>
      (await listRuns(app, { limit: 10, visibleTo: await runAudience(app, inb.userId), reviewAudience: await runAudience(app, inb.userId, "code.review.view") }))
        .map((r) => `- ${r.id} [${r.kind}/${r.status}] ${truncate(r.title, 40)}`)
        .join("\n") || "没有任务。",
  },
};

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

/**
 * The commands written together at the start of a message (`/opus5.5 /topic 问题`), with the words
 * they leave for the task. A `/word` after the first command starts the next one only when it is a
 * command that may be chained (`chain` set) or an AI name; any other `/word` (a path such as /tmp/a.txt,
 * `/status`, an unknown word) stays in the words of the command before it. The chain ends at the first
 * command that takes words as its task: a command without `chain`, `/new` or `/topic` with words of their
 * own, an AI name followed by a question. Null when the text does not start with a command.
 */
export async function parseCommandChain(app: App, text: string, userId: string): Promise<{ steps: ChainStep[]; task: string } | null> {
  const src = text.trim();
  const starts = [...src.matchAll(/(?:^|\s)\//g)].map(m => m.index + m[0].length - 1);
  if (starts[0] !== 0) return null;
  const until = (k: number) => (k < starts.length ? starts[k] : src.length);
  const headOf = async (piece: string, first: boolean): Promise<{ name: string } | { ai: true } | null> => {
    const p = parseCommand(piece);
    if (p && Object.hasOwn(commands, p.name) && (first || commands[p.name].chain)) return { name: p.name };
    const a = await parseAiCommand(app, piece, userId);
    return a && typeof a !== "string" ? { ai: true } : null;
  };
  const steps: ChainStep[] = [];
  let task = "";
  for (let i = 0; i < starts.length;) {
    const head = await headOf(src.slice(starts[i], until(i + 1)).trim(), i === 0);
    if (!head) break;
    const all = src.slice(starts[i]).trim();
    if ("name" in head && !commands[head.name].chain) {
      steps.push({ kind: "command", name: head.name, args: parseCommand(all)!.args, text: all });
      break;
    }
    let j = i + 1;
    while (j < starts.length && !await headOf(src.slice(starts[j], until(j + 1)).trim(), false)) j++;
    const own = src.slice(starts[i], until(j)).trim();
    if ("ai" in head) {
      const p = await parseAiCommand(app, own, userId) as { spec: AiSpec; save: boolean };
      if (p.spec.rest || p.spec.unknown) {
        // A question (or words that do not name a model) after the AI: the rest of the message is its.
        const whole = await parseAiCommand(app, all, userId) as { spec: AiSpec; save: boolean };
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
  const userId = inb.userId;
  const isOpener = (s: ChainStep) => s.kind === "command" && commands[s.name].chain === "opens";
  const openers = steps.filter(isOpener);
  const none = "这条消息里的命令都没有执行。";
  if (openers.length > 1) return `一条消息只能开一个新会话或话题：${openers.map(s => s.text.split(/\s/, 1)[0]).join("、")} 选一个。${none}`;
  for (const s of steps) {
    if (s.kind !== "ai") continue;
    if (s.spec.unknown) return `${s.text}：${s.spec.unknown}\n${none}`;
    if (s.spec.ambiguous) return `${s.text} 对得上几个模型（${s.spec.ambiguous.map(p => p.model).join("、")}），和别的命令连着写时请写完整的模型名。${none}`;
    try {
      await checkCommandPick(app, thread, userId, s.spec.ai!, s.save);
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
        ? await applyAiSpec(app, current, userId, { ...s.spec, rest: s === lastAi ? task : "" }, s.save ? "save" : "chat")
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
export async function runCommand(app: App, thread: Thread, text: string, inb: Inbound & { guestCommands?: string[] }): Promise<CommandResult | null> {
  if (!inb.userId?.trim()) throw new HttpError(400, "执行会话命令需要明确发送人");
  const p = parseCommand(text);
  const cmd = p && Object.hasOwn(commands, p.name) ? commands[p.name] : undefined;
  // Quoted material and answers to host questions must not act as the receiving account.
  if (inb.fromAsk || inb.meta) return null;
  const guest = !!(inb.asker || inb.speaker || inb.guestCommands);
  if (inb.guestCommands) {
    if (!p || !cmd || !guestCommands.has(p.name) || !inb.guestCommands.includes(p.name)) return "访客模式下不能使用这条指令。";
    if (p.name === "help") return inb.guestCommands.map(line).join("\n");
  }
  if (guest && (!cmd || !p || !guestCommands.has(p.name))) return null;
  try {
    if (!guest) {
      const chain = await parseCommandChain(app, text, inb.userId);
      if (chain && chain.steps.length > 1) return await runChain(app, thread, chain.steps, chain.task, inb);
    }
    if (cmd && p) {
      const r = await cmd.run({ app, thread, args: p.args, inb });
      return isRefusal(r) ? r.refused : r;
    }
    return await aiCommand(app, thread, text, inb);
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
    ["会话", ["new", "topic", "status", "stop", "sessions", "resume", "link", "summary", "compact", "context", "idle"]],
    ["选 AI 与路由", ["ai", "model", "agent", "as", "guest", "agents", "skills", "approve", "space", "mode", "watch"]],
    ["快捷", ["remember", "todo", "search", "review", "复盘", "跟进", "演示", "演示结束", "runs", "whoami", "login", "help"]],
  ];
  const listed = new Set(groups.flatMap(([, names]) => names));
  const others = commandNames.filter(n => !listed.has(n));
  if (others.length) groups.push(["其他", others]);
  return groups.map(([group, names]) => ({ group, commands: names.filter(n => commands[n]).map(name => ({ name, usage: commands[name].usage, help: commands[name].help })) }));
};

/** Message history helper for /status-like views elsewhere. */
export async function lastMessages(app: App, threadId: string, n = 5) {
  return threadMessages(app, threadId, { limit: n });
}


// /model helpers: probe cache and loose "name effort=high" parsing.
/** What the thread's person can choose: their own account's models when they are logged in to the backend. */
async function cachedProbeSync(app: App, profileId?: string, userId?: string): Promise<ProbeInfo | null> {
  return profileId ? await userProbe(app, userId, profileId) : null;
}
export function parseModelArgs(text: string): { model?: string; effort?: string } {
  const effort = /\beffort\s*[=:]\s*([a-z0-9.-]+)/i.exec(text)?.[1]?.toLowerCase();
  const model = text.replace(/\beffort\s*[=:]\s*[a-z0-9.-]+/i, "").trim() || undefined;
  return { model, effort };
}
