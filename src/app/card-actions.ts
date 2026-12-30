import type { App } from "../core/app.ts";
import { one } from "../core/db.ts";
import { HttpError, json, sameJson } from "../core/util.ts";
import { getItem, isClosed, addItemEvent } from "../context/items/store.ts";
import { validateItemRefs } from "../context/items/work/evidence.ts";
import { noticeChats } from "../context/items/notice-actions.ts";
import { getNext } from "../context/items/work/lines.ts";
import { notify } from "../kernel/asks/notify.ts";
import { getAsk, setAskResult } from "../kernel/asks/asks.ts";
import { toolRuleApprover } from "../kernel/tools/channel-points.ts";
import type { ToolContext } from "../kernel/tools/context.ts";
import { extend, extensions } from "../kernel/modules/extension-points.ts";
import { decide, digest, operationWho } from "../kernel/agent/commands/operation-policy.ts";
import type { CardOperation } from "../kernel/asks/actions/schema.ts";
import type { CardScope, PreparedCall } from "../kernel/asks/actions/plan.ts";
import { TOOL_GROUPS } from "../agents/tool-help.ts";

// These operations have a self-contained target. Hand-ins, credentials, delegated identities,
// arbitrary commands and approvals granting continuing rights are not replayable calls.
const effects: Record<string, string> = {
  write_file: "写工作文件", upsert_item: "记录或更新事项", save_rule: "保存规则，启用按原权限确认", set_chat_watch: "设置群关注",
  delegate_code: "交办编码", review_branch: "发起分支评审", continue_code_run: "继续编码或评审", settle_code_task: "处理编码修改项",
  lark_send: "发送飞书消息", lark_card: "发送飞书卡片", lark_invite: "邀请进群", lark_chat_create: "建飞书群",
  lark_chat_manage: "管理飞书群", lark_write: "写入飞书", request_command_approval: "向群里申请命令审批",
  lark_doc_create: "新建文档", lark_doc_update: "修改文档", lark_doc_move: "移动文档", lark_doc_copy: "复制文档",
  notify: "发送通知", wake: "安排唤醒",
};

const context = (app: App, scope: CardScope, name: string, runId: string | null): ToolContext => ({
  app, runId, userId: scope.userId, spaceId: scope.spaceId, role: "assistant", actor: "agent",
  spaces: [scope.spaceId], writable: [scope.spaceId], tools: new Set([name]), larkBot: "main", larkChats: [...scope.chats], larkDraft: false,
});

export async function cardPolicy(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  const op = { kind: "tool" as const, name, args };
  const who = await operationWho(ctx);
  const { rule, action } = decide(ctx.app, op, who);
  if (action === "deny" || action === "unavailable") throw new HttpError(403, `操作规则限制了 ${name}，不能从提醒卡直接执行`);
  const approver = rule && action === "approve" ? await toolRuleApprover(ctx.app, rule.approval?.approver) : null;
  const policy = digest([rule, action, approver, ctx.app.config.approvals.tools.includes(name)]);
  const extraApproval = approver && approver !== ctx.userId ? "规则指定的审批人单独批准" : undefined;
  const operationGrant = rule && approver && !extraApproval && ctx.runId ? {
    key: (await import("../agents/tools.ts")).approvalKey(who, op, rule), approver,
    expiresAt: Date.now() + (rule.approval?.expiresSeconds ?? 86400) * 1000,
  } : undefined;
  return { policy, extraApproval, operationGrant };
}

async function prepare(app: App, scope: CardScope, op: CardOperation, runId: string | null): Promise<PreparedCall> {
  const { tool: name } = op;
  const { loadRole } = await import("../kernel/agent/run/runner.ts");
  const { toolList, contextToolNames } = await import("../agents/tools.ts");
  const ctx = context(app, scope, name, runId);
  const tool = toolList().find(t => t.name === name);
  const objectAction = TOOL_GROUPS.some(g => g.id === "object-actions" && g.tools.includes(name));
  if (!tool?.write || !Object.hasOwn(effects, name) && !objectAction || !loadRole("assistant", app).tools.includes(name)
    || !(await contextToolNames(ctx)).has(name)) throw new HttpError(403, `不能从卡片执行 ${name}，请先核实主助手权限，或只提交调查步骤`);
  const args = tool.schema.strict().parse(op.args) as Record<string, unknown>;
  if (args.approval_docs || args.approval_targets || args.for_user || args.as_user || args.follow_up ||
    (name === "notify" && (args.options || args.replaces)) || (name === "wake" && (args.on_script || args.on_message || args.on_run_end || args.approval_id)))
    throw new HttpError(400, "一次确认不能包含批量授权、代办身份或另一张审批卡");
  if (args.space && args.space !== scope.spaceId || [args.repo_spaces, args.read_spaces].some(ids => Array.isArray(ids) && ids.some(id => id !== scope.spaceId)))
    throw new HttpError(403, "目标超出卡片所在空间");
  let binding: string | undefined;
  if (name === "wake") {
    if (!args.agent || !args.after || !args.note || args.skip_if_owner_replies) throw new HttpError(400, "卡片唤醒需要明确的档案、时间和任务");
    const { readAgentSpec } = await import("../kernel/agent/prompt/specs.ts");
    if (readAgentSpec(app, String(args.agent)).status !== "active") throw new HttpError(400, "唤醒的档案不可用");
    args.after = (await import("../loops/supervise/wakes.ts")).wakeTime(String(args.after));
  }
  if (name === "save_rule") {
    if (!args.rule) throw new HttpError(400, "请先提交规则的完整条件和动作，不能批准后再生成");
    const current = args.id ? await (await import("../loops/rules/store.ts")).getRule(app, String(args.id)) : undefined;
    const { ruleInputSchema } = await import("../loops/rules/types.ts");
    const rule = args.rule as Record<string, unknown>;
    if (current) {
      const { requireRuleEdit } = await import("../loops/rules/members/access.ts");
      const { ruleScope } = await import("../loops/rules/visibility.ts");
      await requireRuleEdit(app, scope.userId, current, await ruleScope(app, scope.userId, ctx.spaces));
      binding = digest(current);
    }
    const checked = ruleInputSchema.parse({ ...current, ...rule, name: args.name ?? rule.name ?? current?.name, description: args.description });
    if (current && current.spaceId !== scope.spaceId || checked.spaceId && checked.spaceId !== scope.spaceId ||
        checked.conversationId || checked.actions.some(a => ("space" in a && a.space && a.space !== scope.spaceId) ||
          ("runAs" in a && a.runAs) || ("runAsAnyone" in a && a.runAsAnyone) || a.type === "forward"))
      throw new HttpError(403, "不能用卡片跨空间修改规则、授予成员身份或新增转发");
    args.space = scope.spaceId;
  }
  if (name === "write_file") {
    args.space = scope.spaceId;
    args.mode ??= "replace";
    const { requireOpenWork, workUri } = await import("../context/sources/work.ts");
    await requireOpenWork(app, workUri(String(args.path)), { item: args.item as string | undefined });
  }
  if (name === "upsert_item" && args.id || name === "write_file" && args.item) {
    const item = await getItem(app, String(args.id ?? args.item));
    if (item.spaceId !== scope.spaceId || item.userId !== scope.userId) throw new HttpError(403, "不能修改其他人的事项或跨空间修改");
  }
  let effect = effects[name] ?? "修改关联的外部单据", identity = "你的账号";
  if (name.startsWith("lark_") || name === "request_command_approval" || name === "set_chat_watch") {
    const channel = await extensions("cardChannelReview")[0]?.(ctx, { tool: name, args });
    if (!channel) throw new HttpError(403, "该渠道未提供操作预查");
    effect = channel.effect;
    identity = channel.identity ?? identity;
    binding = channel.binding;
    if (channel.args) Object.assign(args, channel.args);
  }
  const { policy, extraApproval } = await cardPolicy(ctx, name, args);
  return { tool: name, args, effect, identity, policy, ...(extraApproval && { extraApproval }), ...(binding && { binding }) };
}

extend("actions", "cardTools", {
  prepare,
  confirmDiscovered: name => Object.hasOwn(effects, name) && !["upsert_item", "write_file", "lark_send", "lark_card", "wake"].includes(name)
    || TOOL_GROUPS.some(g => g.id === "object-actions" && g.tools.includes(name)),
  async execute(app, scope, call, runId, stepId) {
    if (!sameJson(call, await prepare(app, scope, call, runId))) throw new HttpError(409, "操作范围、目标或权限已变化");
    const ctx = context(app, scope, call.tool, runId);
    const { operationGrant, extraApproval } = await cardPolicy(ctx, call.tool, call.args);
    const { callTool } = await import("../agents/tools.ts");
    return callTool({ ...ctx, ...(stepId && { itemStepOperation: { id: stepId, recheck: false } }), approved: !extraApproval, approvedBy: extraApproval ? undefined : scope.userId, operationGrant,
      ...(call.tool === "lark_chat_manage" && { chatManageAppId: call.binding }) }, call.tool, call.args);
  },
  async validate(app, plan, origin, runId) {
    const s = plan.scope;
    if (s.itemId) {
      const item = await getItem(app, s.itemId);
      if (isClosed(item.status) || item.userId !== s.userId || item.spaceId !== s.spaceId) throw new Error("事项已结束、转交或移到其他空间");
      const refs = s.sourceRefs ?? [];
      await validateItemRefs(app, refs, s.userId);
      const chats = await noticeChats(app, refs);
      if (s.chats.some(id => !chats.includes(id))) throw new Error("引用的会话已变化");
    }
    if (origin.kind === "notice") {
      const row = await one<{ context: string }>(app.db, "select context from notifications where id=? and user_id=?", origin.id, s.userId);
      const n = json<{ entityId?: string; replacedBy?: string; feedback?: { runId?: string }; options?: { plan?: unknown }[] }>(row?.context, {});
      if (n.replacedBy || n.entityId !== s.itemId || n.feedback?.runId !== runId || !sameJson(n.options?.[origin.option]?.plan, plan)) throw new Error("原提醒已失效");
    } else if (origin.kind === "next") {
      const step = await getNext(app, origin.id);
      if (step.itemId !== s.itemId || step.status !== "doing" || step.runId !== runId) throw new Error("工作线的下一步已改变");
    } else {
      const ask = await getAsk(app, origin.id);
      if (s.module === "mentions") {
        const { requireMentionRun } = await import("../loops/mentions/subject.ts");
        if (!ask.runId || (await requireMentionRun(app, ask.runId)).userId !== s.userId) throw new Error("原提醒的接收人已变化");
      }
      if (ask.status !== "answered" || ask.answeredBy !== s.userId || ask.choice !== origin.option) throw new Error("审批选项不匹配");
    }
  },
  async finish(app, plan, origin, runId, summary, completed) {
    const { itemId, userId } = plan.scope;
    if (origin.kind === "ask") await setAskResult(app, origin.id, summary);
    if (origin.kind === "next") {
      const { nextRunDone } = await import("../context/items/work/lines.ts");
      await nextRunDone(app, origin.id, runId, summary, completed);
      return;
    }
    if (itemId && (await getItem(app, itemId)).userId === userId) await addItemEvent(app, itemId, "note", summary, "agent", [], runId);
    await notify(app, { userId, title: "卡片操作结果", body: summary, runId, link: `#/runs/${runId}`, sourceRefs: [], waited: true });
  },
});
