import { RULES_MODULE } from "../../loops/rules/module/activation.ts";
import { z } from "zod";
import { moduleDef } from "../../kernel/tools/registry.ts";
import { changeWords, beforeBehavior, noteBehavior } from "../../loops/improve/behavior-changes.ts";
import { HttpError } from "../../core/util.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { OWNER } from "../../core/users.ts";
import { getRun } from "../../kernel/agent/run/runs.ts";
import { findThread } from "../../kernel/agent/session/threads.ts";
import { requireRuleEdit } from "../../loops/rules/members/access.ts";
import { currentChatIn } from "../../loops/rules/conditions.ts";
import { one } from "../../core/db.ts";
import { saveRuleWithConfirmation } from "../../loops/rules/confirmation.ts";
import { findSpace } from "../../core/spaces.ts";
import { ruleSpace } from "../../loops/rules/tools/manage.ts";
import { ruleScope } from "../../loops/rules/visibility.ts";
import { namedByOwner } from "../../kernel/tools/named-ai.ts";
import { runLarkChat, ownerAskedThisTurn } from "../../kernel/tools/turn.ts";

const def = moduleDef(RULES_MODULE);

export function registerSaveRuleTool() {
  def({
    name: "save_rule",
    description:
      "新建或修改一条规则：遇到某种情况（新消息、第一次看到的群、定时、本人加入飞书会议、飞书文档或表格有改动、事项上挂的合并请求这类平台对象变了状态）就自动做事（交给某个 Agent、开话题处理、拉机器人进群、转发到某个群或某人、拉机器人入会并旁听、优先采集、通知本人）。转发目标（forward 的 to）只能在本人亲自要求的这一轮新加或改：“转到这个群”写 chatId=current，别的会话用 list_lark_chats 查到的 chat_id。本人说“这个群 / 这里 / 当前会话”时不要按群名去查：条件写 {field: chat.id, op: equals, value: current}，保存时换成本会话的飞书群（不在飞书会话里会被拒绝）；定时和文档变化规则的结果默认发回本会话（“发到”，rule.conversationId 写 current 也是本会话），Agent 动作 reply 写 auto 才会在群里说话。会议规则保存后会检查飞书权限，缺的会连同申请链接写在结果里。本人说“以后 xx 群里我被 @ 就…”“报警群里有 xx 卡片就交给 yy 分析”时用。description 写本人的原话；不给 conditions/actions 时由模型从原话生成。默认不启用：在主人会话中，回复后展示启用确认卡片；在成员会话中，启用确认单独交给系统主人；不要用 ask_user 或 suggest_next 重复询问。也可到规则页（#/rules）核对启用；只有系统主人明确要求立即启用时才传 enabled=true。成员新建或更新已停用规则后须由主人确认启用。",
    write: true,
    schema: z.object({
      ...changeWords,
      id: z.string().optional().describe("修改已有规则时填（list_rules）"),
      description: z.string().describe("本人的原话，写全：什么情况、做什么、回复方式"),
      name: z.string().optional(),
      enabled: z.boolean().optional().describe("成员可停用已启用的规则，启用须由系统主人确认"),
      space: z.string().optional().describe("规则属于哪个空间（list_spaces 查 id）：管哪个业务的群、文档、仓库就建在那个业务空间，只和本人自己有关的建在个人空间。不填时改规则沿用原空间、新建用本会话的空间；改规则时填别的空间就是把它挪过去"),
      rule: z.record(z.string(), z.unknown()).optional().describe("可选：完整结构 {trigger, conditions, judge, actions}，格式见 docs/v2/loops/rules.md；agent 动作可带 template（消息模板 id，本人说了结论按哪种写才填）；不填由模型生成"),
    }),
    handler: async (ctx, a) => {
      if (ctx.spec || (ctx.role && ctx.role !== "assistant")) throw new HttpError(403, "规则只能由主助手替本人设");
      const { getRule } = await import("../../loops/rules/store.ts");
      const { describe } = await import("../../loops/rules/conditions.ts");
      const global = await can(ctx.app, ctx.userId, "rules.edit");
      const current = a.id ? await getRule(ctx.app, a.id) : undefined;
      if (current?.spaceId) await ruleSpace(ctx, current.spaceId);
      if (current) await requireRuleEdit(ctx.app, ctx.userId, current, await ruleScope(ctx.app, ctx.userId, ctx.spaces));
      if (!global && !a.rule) throw new HttpError(403, "空间规则请提供完整条件和动作；自动草拟需要实例级规则编辑权");
      let input: Record<string, unknown>;
      if (a.rule) input = { ...(current ?? {}), ...a.rule, description: a.description };
      else {
        const { draftRule } = await import("../../loops/rules/compile.ts");
        const d = await draftRule(ctx.app, ctx.userId, a.description, current, undefined, ctx.spaces);
        if (!d.rule) throw new HttpError(422, d.error ?? "没能从原话生成规则");
        input = d.rule;
      }
      const origin = ctx.runId ? (await getRun(ctx.app, ctx.runId)).input.conversationId as string | undefined : undefined;
      const owner = ctx.userId === OWNER;
      // Which space: the parameter, else one written in the full rule, else the rule's own (a global rule stays
      // global for the owner), else this conversation's. Every space named is one this caller may put rules in.
      const named = a.space ?? (typeof a.rule?.spaceId === "string" ? a.rule.spaceId : undefined);
      const keepGlobal = !!current && !current.spaceId && named === undefined && owner;
      input.spaceId = keepGlobal ? undefined : await ruleSpace(ctx, named ?? current?.spaceId ?? ctx.spaceId);
      if (input.conversationId === "current" && !await runLarkChat(ctx)) throw new HttpError(400, "这个会话不是飞书会话，“发到这个群”无从指定：请本人在规则页选择发到哪个会话");
      const target = input.conversationId === "current" ? origin : input.conversationId;
      if (target != null && target !== current?.conversationId) {
        if (!owner) throw new HttpError(403, "只有主人可以指定投递会话");
        if (target !== origin) throw new HttpError(403, "要更换为其他投递会话，请在规则页选择");
      }
      const ownerConversation = owner && origin && (await findThread(ctx.app, origin))?.userId === OWNER ? origin : null;
      input.conversationId = target ?? current?.conversationId ?? ownerConversation ?? undefined;
      for (const action of (input.actions ?? []) as { space?: string }[]) if (action.space) await ruleSpace(ctx, action.space);
      // Forward targets: "current" is this conversation's chat; new targets only when the owner asked in this turn.
      const here = await runLarkChat(ctx);
      // “This group” in the conditions: chat.id = current is the Feishu chat this conversation is in.
      if (input.conditions) input.conditions = currentChatIn(input.conditions as never, here);
      const ownerAsked = owner && await ownerAskedThisTurn(ctx);
      for (const action of (input.actions ?? []) as { type?: string; to?: { chatId?: string; name?: string; kind?: string } }[]) {
        if (action.type !== "forward" || !action.to) continue;
        if (action.to.chatId === "current") {
          if (!here) throw new HttpError(400, "这个会话不是飞书会话，没有“这个群”可转发：用 list_lark_chats 查目标的 chat_id");
          action.to.chatId = here;
        }
        const seen = await one<{ name: string; chat_mode: string | null }>(ctx.app.db, "select name, chat_mode from lark_cursors where chat_id = ?", action.to.chatId ?? "");
        action.to = { ...action.to, name: action.to.name || seen?.name || "", kind: action.to.kind ?? (seen?.chat_mode === "p2p" ? "p2p" : "group") };
      }
      const oldRule = await beforeBehavior(ctx, { kind: "rule", id: a.id ?? "" });
      const { rule: saved, confirmation } = await saveRuleWithConfirmation(ctx.app, {
        ...input, id: a.id, name: a.name ?? (input.name as string), enabled: a.enabled ?? current?.enabled ?? false,
      } as never, ctx.userId, { ownerAsked, runId: origin ? ctx.runId : null, ownerConversation, spaces: ctx.spaces, namedAi: ai => namedByOwner(ctx, ai) });
      await noteBehavior(ctx, { kind: "rule", id: saved.id }, saved.name, oldRule, a);
      const where = async (id?: string) => (id ? `空间「${(await findSpace(ctx.app, id))?.name ?? id}」（${id}）` : "全局（不属于哪个空间）");
      const placed = current && (current.spaceId ?? null) !== (saved.spaceId ?? null) ? `从${await where(current.spaceId)}挪到了${await where(saved.spaceId)}，它的工作文件一起挪过去` : `建在${await where(saved.spaceId)}`;
      const summary = `已${current ? "更新" : "建好"}规则 ${saved.id}「${saved.name}」${saved.enabled ? "（已启用）" : "（未启用）"}，${placed}：条件 ${describe(saved.conditions)}；判断 ${saved.judge}；动作 ${saved.actions.map((x) => x.type + ("spec" in x && x.spec ? `:${x.spec}` : "")).join("、")}。链接：#/rules?id=${saved.id}`;
      const confirmationNote = ownerConversation
        ? "回复送达后，本会话会展示启用确认卡片，主人可直接点击启用。"
        : "规则由系统主人确认启用，确认卡片会单独发给主人。";
      let result = summary;
      if (current?.enabled && !saved.enabled && a.enabled !== false) result += "\n规则换了空间，要系统主人重新确认后才在新空间启用。";
      if (confirmation) result += `\n${confirmationNote}`;
      else if (!saved.enabled && !owner) result += "\n规则保持停用，系统主人能查看涉及的空间时才可确认启用。";
      // Rules that need Feishu permissions (meetings): what is missing, with the links to apply, for the owner.
      if (!global) return result;
      const { rulePermissions, permissionText } = await import("../../loops/rules/permissions.ts");
      const p = await rulePermissions(ctx.app, saved);
      return p.issues.length || p.notes.length ? `${result}\n\n${permissionText(p)}\n把缺的权限和申请链接原样告诉本人。` : result;
    },
  });
}
