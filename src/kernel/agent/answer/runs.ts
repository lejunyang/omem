// 几类运行各自知道些什么：从运行、会话和消息里取出提问人、群和选了模板的地方，交给 chooseAnswer，并把结果写进运行的状态事件。
// 只有回答或消息会给人看的运行走这里（docs/v2/kernel/answer-style.md 第 2 节）：对话、关注、持续跟进、规则触发的 Agent、访客，和它们的唤醒。
import type { App } from "../../../core/app.ts";
import { sha256, stableJson } from "../../../core/util.ts";
import { runBeneficiary } from "../../identity/run-subjects.ts";
import { contextActive } from "../../modules/context-state.ts";
import type { AgentSpec } from "../prompt/specs.ts";
import { setRunOutput, type RunContext } from "../run/runs.ts";
import { personOfMessage } from "../session/person-sessions.ts";
import { threadMessages, type Thread, type ThreadMessage } from "../session/threads.ts";
import type { RunAnswerStyle } from "./check/outputs.ts";
import { chooseAnswer, type AnswerFacts, type AnswerStyle, type Person } from "./choose.ts";

/** 一个 Agent 会话已经读过哪两份：内容变了才再给一遍。 */
export type AnswerSeen = { template: string; audience: string; document?: string };
/** 升级前就开着的会话：两份都没读过。 */
export const NOTHING_SEEN: AnswerSeen = { template: "", audience: "" };
const hash = (value: unknown) => sha256(stableJson(value)).slice(0, 16);
export const seenOf = (a: AnswerStyle): AnswerSeen => ({ template: hash(a.template), audience: hash([a.audiences, a.extra ?? ""]), ...(a.document ? { document: hash(a.document) } : {}) });

type RuleInput = { rule?: { name?: string; template?: string; docTemplate?: string }; template?: string; docTemplate?: string };
/** 设唤醒的那次运行按规则选的模板写，唤醒回到会话里还按它。 */
export const inheritedTemplate = (input: Record<string, unknown>) => (input as RuleInput).rule?.template ?? (input as RuleInput).template;
export const inheritedDocTemplate = (input: Record<string, unknown>) => (input as RuleInput).rule?.docTemplate ?? (input as RuleInput).docTemplate;

/** 这一种 context 关着时不选也不记，提示词里就没有这两段。 */
async function choose(ctx: RunContext, facts: AnswerFacts, again = false): Promise<AnswerStyle | undefined> {
  if (!contextActive("answers")) return;
  const style = await chooseAnswer(ctx.app, facts);
  if (!again) {
    const answerStyle: RunAnswerStyle = { template: style.template.id, audiences: style.audiences.map(a => a.id), ...(style.document ? { document: style.document.id } : {}) };
    ctx.event("status", { text: style.why, answer: answerStyle });
    // 写出去之前按它查（check/outputs.ts）。
    await setRunOutput(ctx.app, ctx.run.id, { answerStyle });
  }
  return style;
}
const specPick = (spec: AgentSpec | undefined) => ({ by: `档案 ${spec?.name}`, id: spec?.template, doc: spec?.docTemplate });

function personFrom(meta: Record<string, unknown>): Person {
  const who = personOfMessage(meta);
  return who.startsWith("guest:") ? { openId: who.slice("guest:".length) } : { userId: who };
}
const typed = (m: ThreadMessage) => m.role === "user" && typeof m.meta.speaker !== "string" && !m.meta.wake;

/**
 * 一轮对话、关注或持续跟进。有人说话就跟着这个人；关注收来的群消息按那个群；唤醒和后台任务的结果沿用会话里上一个提问的人。
 * `posts`：这一轮能发到哪些群（null 是不限）；只看不回的关注发不到群里，结论是写给本人的。`again`：同一轮里宿主请它重写，不再记一次。
 */
export async function conversationAnswer(ctx: RunContext, t: Thread, messages: ThreadMessage[], opts: { guest: boolean; spec?: AgentSpec; watch?: { name: string; knobs: { template?: string; docTemplate?: string } } | null; posts: string[] | null; again?: boolean }): Promise<AnswerStyle | undefined> {
  const { app } = ctx;
  const watched = messages.some(m => typeof m.meta.speaker === "string");
  const said = messages.filter(typed).at(-1) ?? (watched ? undefined : (await threadMessages(app, t.id, { limit: 60 })).filter(typed).at(-1));
  const group = t.settings.group && t.key && t.channel.split(":")[0] === "lark" ? [t.key.split("#")[0]] : [];
  const from = [...new Set(messages.flatMap(m => typeof m.meta.chatId === "string" ? m.meta.chatId : group))];
  const to = from.filter(chat => opts.posts?.includes(chat) ?? true);
  return choose(ctx, {
    picks: [{ by: "设唤醒的规则", id: inheritedTemplate(ctx.run.input), doc: inheritedDocTemplate(ctx.run.input) }, { by: `「${opts.watch?.name}」`, id: opts.watch?.knobs.template, doc: opts.watch?.knobs.docTemplate }, specPick(opts.spec)],
    ...(said ? { asker: personFrom(said.meta) } : {}),
    chats: to.length ? to : opts.posts ?? group, reader: { userId: await runBeneficiary(app, ctx.run.id), guest: opts.guest },
  }, opts.again);
}

/** 规则触发的 Agent 和它自己的唤醒：没有人提问，按它能发到的群；只告诉本人的按运行为谁做。 */
export async function ruleAnswer(ctx: RunContext, spec: AgentSpec | undefined) {
  const { rule, lark } = ctx.run.input as RuleInput & { lark?: { chats: string[] | null } };
  return choose(ctx, {
    picks: [{ by: `规则「${rule?.name}」`, id: rule?.template, doc: rule?.docTemplate }, specPick(spec)],
    chats: lark?.chats ?? [], reader: { userId: await runBeneficiary(ctx.app, ctx.run.id) },
  });
}

/** 访客提问；别的机器人来问时没有提问的人，按群。 */
export async function guestAnswer(ctx: RunContext, q: { senderId: string; fromApp: boolean; chatId: string; chatType: "p2p" | "group" }, userId: string, spec: AgentSpec | undefined) {
  return choose(ctx, {
    picks: [specPick(spec)], ...(q.fromApp ? {} : { asker: { openId: q.senderId } }),
    chats: q.chatType === "group" ? [q.chatId] : [], reader: { userId, guest: true },
  });
}
