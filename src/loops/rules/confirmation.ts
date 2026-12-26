import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { OWNER, canWrite } from "../../core/users.ts";
import { HttpError, sha256, stableJson } from "../../core/util.ts";
import { cancelAsk, createAsk, registerAskAction } from "../../kernel/asks/asks.ts";
import { getContext } from "../intake/listen.ts";
import { findRule, getRule, persistRule, saveRule, type RuleSaveInput } from "./store.ts";
import { OMEM_TYPE_LABEL, type Rule } from "./types.ts";
import { describe } from "./conditions.ts";
import { ruleScope, ruleVisible } from "./visibility.ts";
import { ruleInputSchema } from "./types.ts";
import { delegatedDefinition, requireRuleEdit, sharedRuleGrant } from "./members/access.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";

// Key order independent: the rule read back from the database may list its keys in another order.
const revision = (rule: Rule) => sha256(stableJson(rule));
// Confirmations asked before the revision ignored key order.
const legacyRevision = (rule: Rule) => sha256(JSON.stringify(rule));

/** Save from the rules page or save_rule, then request approval for the persisted revision. */
export async function saveRuleWithConfirmation(app: App, input: RuleSaveInput, actor: string, agent?: {
  ownerAsked: boolean; runId: string | null; ownerConversation: string | null; spaces: string[] | null;
  namedAi?: (ai: { profile: string; model?: string }) => boolean | Promise<boolean>;
}) {
  const allowed = await ruleScope(app, actor, agent?.spaces);
  if (input.temporary != null) throw new HttpError(403, "临时唤醒由唤醒功能管理");
  const old = input.id ? await findRule(app, input.id) : null;
  if (old) await requireRuleEdit(app, actor, old, allowed);
  const scoped = !await can(app, actor, "rules.edit");
  if (scoped) {
    if (input.id && !old) throw new HttpError(404, "没有这条规则");
    if (!await sharedRuleGrant(app, actor, input.spaceId, true) || (old && old.spaceId !== input.spaceId)) throw new HttpError(403, "只能在获准的共享空间里维护规则，不能移动规则");
    const parsed = ruleInputSchema.parse(input);
    if (!delegatedDefinition(parsed)) throw new HttpError(403, "空间规则不能监听主人的会议、指定投递会话、跨空间、执行脚本、预查、转发或借用身份");
  }
  const { rule, needsOwnerConfirmation } = await persistRule(app, input, agent ? "agent" : "user", actor, { ...agent, allowed, reconfirm: scoped });
  const confirmation = needsOwnerConfirmation || agent?.runId
    ? await confirmRule(app, rule, agent?.runId ?? null, actor === OWNER ? agent?.ownerConversation ?? null : null)
    : null;
  return { rule, confirmation };
}

export async function confirmRule(app: App, rule: Rule, runId: string | null, ownerConversation: string | null) {
  for (const ask of await all<{ id: string }>(app.db, "select id from asks where status = 'pending' and json_extract(context, '$.handler') = 'rule-enable' and json_extract(context, '$.ruleId') = ?", rule.id)) await cancelAsk(app, ask.id);
  const { userId } = await hostAccount(app);
  if (rule.enabled || !ruleVisible(rule, await ruleScope(app, userId))) return null;
  const actions = await seqMap(rule.actions, async a => a.type === "agent"
    ? `${a.firstLook ? "先帮你回复，要深查再" : ""}交给 ${a.spec ?? "assistant"}${a.handover ? (a.handover !== true && a.handover.thread === "continue" ? "（成员在场时接着访客会话处理）" : "（新开会话接手访客提问）") : ""}${a.task ? `：${a.task}` : ""}（${a.reply === "auto" ? "直接回复" : a.reply === "draft" ? "回复先确认" : a.reply === "silent" ? "静默排查" : "只告诉本人"}）`
    : a.type === "create-item" ? `建一件事项${a.title ? `「${a.title}」` : ""}${a.owner ? `，归${a.owner}` : ""}` : a.type === "start-flow" ? `按流程 ${a.flow} 开始`
    : a.type === "guest" ? `由访客档案「${a.spec}」回答`
    : ({ notify: "通知本人", capture: "优先采集", watch: "持续监听", context: `交给关注「${a.type === "context" ? (await getContext(app, a.context))?.name ?? a.context : ""}」`, "invite-bot": "拉机器人进群", forward: `转发到「${a.type === "forward" ? a.to.name || a.to.chatId : ""}」`, "meeting-bot": "拉机器人入会", wake: "唤醒", delay: "延时", check: "模型判断", script: "执行脚本", probe: `预查「${a.type === "probe" ? a.name : ""}」`, "wait-message": `等「${a.type === "wait-message" ? a.name || a.chatId : ""}」的新消息` })[a.type]);
  return createAsk(app, {
    runId, conversationId: ownerConversation, userId,
    question: [
      `规则「${rule.name}」已保存，是否启用？`, rule.description,
      `触发：${({ message: "新消息", "chat-new": "第一次看到的群", "member-added": "有人进群", meeting: "本人加入会议", doc: "文档变化", object: `对象${(rule.trigger.objectChanges ?? ["status"]).map((c) => c === "updated" ? "有更新" : c === "new" ? "新单子进来" : "状态变化").join(" / ")}${rule.trigger.objectKind ? `（${rule.trigger.objectKind}${rule.trigger.objectStatuses?.length ? ` → ${rule.trigger.objectStatuses.join(" / ")}` : ""}）` : ""}`, omem: `omem 里发生的事（${(rule.trigger.omemTypes ?? []).map((t) => OMEM_TYPE_LABEL[t]).join("、")}）`, schedule: `定时 ${rule.trigger.cron ?? ""}` })[rule.trigger.event]}`,
      `条件：${describe(rule.conditions)}`,
      `判断：${({ code: "按条件", ai: "交给 AI", "code+ai": "条件命中后由 AI 确认" })[rule.judge]}`,
      `动作：${actions.join("；")}`,
    ].join("\n\n"),
    options: [{ label: "启用规则" }, { label: "先不启用" }], allowText: false,
    context: { handler: "rule-enable", ruleId: rule.id, revision: revision(rule), afterReply: !!runId },
  });
}

registerAskAction("rule-enable", async (app, ask, context) => {
  if (ask.userId !== OWNER || ask.answeredBy !== OWNER) throw new HttpError(403, "只有本人可以确认启用规则");
  const rule = await getRule(app, String(context.ruleId ?? ""));
  if (!ruleVisible(rule, await ruleScope(app, ask.userId))) throw new HttpError(403, "不能访问这条规则涉及的空间");
  if (rule.spaceId && !await canWrite(app, ask.userId, rule.spaceId)) throw new HttpError(403, "不能修改这个空间的规则");
  if (revision(rule) !== context.revision && legacyRevision(rule) !== context.revision) throw new HttpError(409, "规则已修改，请核对最新内容后再启用");
  if (ask.choice === 1) return `规则「${rule.name}」保持停用。`;
  if (ask.choice !== 0) throw new HttpError(400, "请选择是否启用规则");
  await saveRule(app, { ...rule, temporary: rule.temporary ?? undefined, enabled: true }, "user", OWNER);
  return `规则「${rule.name}」已启用，即时生效。`;
});
