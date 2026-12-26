import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { listedModelsOf, saveConfig } from "../../../core/config.ts";
import { OWNER } from "../../../core/users.ts";
import { isAiMember, memberAccountPlan } from "../accounts/accounts.ts";
import { parseAiSpec, type AiPick, type AiSpec } from "../prompt/ai-spec.ts";
import { policyReason } from "../prompt/ai-policy.ts";
import { createAsk, registerAskHandler } from "../../asks/asks.ts";
import { memberThreadAi, setMemberAi, setMemberThreadAi } from "../accounts/member-ai.ts";
import { backendAvailable } from "./availability.ts";
import { userProbe } from "../../../loops/improve/probe.ts";
import { aiLine, backendLabel, modelLabel } from "../ai/model-names.ts";
import { actorScope, resolveRunProfile } from "../run/runner.ts";
import { releaseThreadSession, threadActor } from "../session/sessions.ts";
import { saveAgentSpec } from "../prompt/specs.ts";
import { getThread, updateThread, type Thread } from "../session/threads.ts";
import type { Inbound } from "../session/inbox.ts";

/** `quiet`: the command did its work and has nothing to add in the chat (a reaction marks it there). */
export type CommandTask = { thread: Thread; task: string; reply?: string; quiet?: boolean; turnAi?: AiPick; notes?: string[]; pairDouble?: boolean };
type Mode = "chat" | "topic" | "save";

export async function checkCommandPick(app: App, thread: Thread, userId: string, pick: AiPick, save: boolean) {
  const { actor } = threadActor(app, thread);
  const p = await resolveRunProfile(app, { userId, actor, profileId: pick.profile, model: pick.model, effort: pick.effort });
  if (!await backendAvailable(p, app.home, app, userId)) throw new Error(backendLabel(p.id) + " 现在不可用。");
  const scope = actorScope(app, actor, "ask");
  let effective = p;
  if (userId !== OWNER) {
    if (!await isAiMember(app, userId)) throw new Error("这个账号不能选择 AI。");
    const plan = await memberAccountPlan(app, userId, p, scope?.memberOwn ? "prefer" : false);
    if (plan.kind === "blocked") throw new Error(plan.reason);
    if (plan.kind === "ready") effective = plan.profile;
  }
  if (userId !== OWNER || save) {
    const conflict = await policyReason(scope, effective);
    if (conflict) throw new Error(conflict);
  }
  return p;
}

async function applyPick(app: App, thread: Thread, userId: string, pick: AiPick, mode: Mode, rest: string, notes: string[]): Promise<string | CommandTask> {
  if (!pick.effort && mode !== "save") {
    const effort = userId === OWNER ? thread.settings.effort : (await memberThreadAi(app, thread, userId)).effort;
    if (effort) pick = { ...pick, effort };
  }
  const effective = await checkCommandPick(app, thread, userId, pick, mode === "save");
  const named = await aiLine(pick);
  // "/claude opus <question>" also keeps that AI for the later turns of this conversation: people expect
  // the AI they named to stay, not to fall back to the default on the next message. The turn itself
  // still carries the pick (turnAi), so it is queued apart from words for a turn already running.
  if (mode === "chat" && rest) {
    if (userId === OWNER) thread = await updateThread(app, thread.id, { settings: { profile: pick.profile, model: pick.model ?? null, effort: pick.effort ?? null, ownerNamedAi: true } });
    else {
      await setMemberThreadAi(app, thread.id, userId, { profile: pick.profile, model: pick.model, effort: pick.effort });
      thread = await getThread(app, thread.id);
    }
    return { thread, task: rest, turnAi: pick, notes: [...notes, "本会话之后也用 " + named + "，/ai off 恢复自动选择。"] };
  }
  if (mode === "save") {
    if (userId !== OWNER) await setMemberAi(app, userId, { ...pick, model: pick.model ?? "", effort: pick.effort ?? "" });
    else {
      const { actor } = threadActor(app, thread);
      if ("spec" in actor) saveAgentSpec(app, { name: actor.spec.name, agent: pick.profile, model: effective.model ?? "", effort: effective.effort ?? "" }, "user");
      else {
        const next = structuredClone(app.config);
        next.agents.roles[actor.role] = pick.profile;
        next.agents.roleModels[actor.role] = { ...next.agents.roleModels[actor.role], [pick.profile]: { model: effective.model, effort: effective.effort } };
        await saveConfig(next, app.home);
        Object.assign(app.config, next);
      }
    }
    return [...notes, "已保存默认 AI：" + named + "。"].join("\n");
  }
  if (userId === OWNER) {
    thread = await updateThread(app, thread.id, { settings: { profile: pick.profile, model: pick.model ?? null, effort: pick.effort ?? null, ownerNamedAi: true } });
    await releaseThreadSession(thread.id);
  } else {
    await setMemberThreadAi(app, thread.id, userId, { profile: pick.profile, model: pick.model, effort: pick.effort });
    thread = await getThread(app, thread.id);
  }
  if (mode === "topic") return { thread, task: rest, notes };
  return [...notes, "你在本会话将使用 " + named + "。"].join("\n");
}

export async function applyAiSpec(app: App, thread: Thread, userId: string, spec: AiSpec, mode: Mode): Promise<string | CommandTask> {
  if (spec.unknown) return spec.unknown;
  if (mode === "save" && spec.rest) return "保存默认 AI 时请只写后端、模型和强度。";
  if (spec.ambiguous) {
    const options = spec.ambiguous;
    const profileId = options[0].profile;
    const names = (await userProbe(app, userId, profileId))?.modelNames ?? (profileId.includes("@") ? listedModelsOf(profileId.split("@")[1])?.endpoints : undefined);

    await createAsk(app, { runId: null, userId, conversationId: thread.id, question: "有几个模型符合，请选择要用的模型。", allowText: false,
      options: options.length <= 6 ? await seqMap(options, async p => ({ label: names?.[p.model] ?? await modelLabel(p.model, p.profile) }))
        : [...await seqMap(options.slice(0, 5), async p => ({ label: names?.[p.model] ?? await modelLabel(p.model, p.profile) })), { label: "更多型号" }], context: { handler: "ai-command", answersCommand: true, picks: options, mode, rest: spec.rest, notes: spec.notes } });
    return "请选择要用的模型。";
  }
  return applyPick(app, thread, userId, spec.ai!, mode, spec.rest, spec.notes);
}

registerAskHandler("ai-command", async (app, ask, args) => {
  const { deliverToThread, receive } = await import("../session/inbox.ts");
  const thread = await getThread(app, ask.conversationId!);
  const picks = args.picks as NonNullable<AiSpec["ambiguous"]>;
  const mode = args.mode as Mode, rest = String(args.rest), notes = args.notes as string[];
  if (picks.length > 6 && ask.choice === 5) {
    await applyAiSpec(app, thread, ask.userId, { ambiguous: picks.slice(5), rest, notes }, mode);
    return;
  }
  const pick = picks[ask.choice!];
  try {
    const r = await applyPick(app, thread, ask.userId, pick, mode, rest, notes);
    if (typeof r === "string") await deliverToThread(app, thread.id, r);
    else await receive(app, { conversationId: thread.id, text: r.task, userId: ask.userId, fromAsk: true }, r);
  } catch (e) { await deliverToThread(app, thread.id, "选择 AI 失败：" + (e as Error).message); }
}, (_app, ask, _context, by, answer) => {
  if (by !== ask.userId || answer.choice === null) throw new Error("请由发起人选择一个模型。");
});

export async function parseAiCommand(app: App, text: string, userId: string) {
  const word = text.split(/\s/, 1)[0];
  // A path such as /claude/settings.json may start with a backend name.
  if (word.includes("/", 1)) return null;
  const wrapper = word.toLowerCase() === "/ai";
  let specText = wrapper ? text.replace(/^\/ai\s*/i, "") : text.slice(1);
  const save = wrapper ? /^save\s+/i.test(specText) : /^(\S+)\s+save(?:\s|$)/i.test(specText);
  if (save) specText = wrapper ? specText.replace(/^save\s+/i, "") : specText.replace(/^(\S+)\s+save\b/i, "$1");
  const spec = await parseAiSpec(app, specText, { userId, bareModel: true });
  if (!spec.ai && !spec.group && !spec.ambiguous && !spec.unknown)
    return wrapper ? "用法：/ai save 后端 模型 强度，或 /ai off。" : null;
  return { spec, save };
}

export async function aiCommand(app: App, thread: Thread, text: string, inb: Inbound) {
  const parsed = await parseAiCommand(app, text, inb.userId);
  if (!parsed || typeof parsed === "string") return parsed;
  const { spec, save } = parsed;
  return applyAiSpec(app, thread, inb.userId, spec, save ? "save" : "chat");
}
