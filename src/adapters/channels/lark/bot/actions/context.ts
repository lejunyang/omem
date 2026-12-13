import { receive } from "../../../../../kernel/agent/session/inbox.ts";
import { getRun } from "../../../../../kernel/agent/runs/read.ts";
import { cardRunAccount } from "../../../../../kernel/identity/run-subjects.ts";
import type { Execution } from "../../../../../kernel/agent/execution.ts";
import { findThread } from "../../../../../kernel/agent/session/threads.ts";
import type { App } from "../../../../../core/app.ts";
import { one, run, tx } from "../../../../../core/db.ts";
import { sameJson } from "../../../../../core/util.ts";
import { nameForOthers, OWNER, canWrite } from "../../../../../core/users.ts";
import { bundledNotifications } from "../../../../../kernel/asks/notify.ts";
import { buildCard, describeAction, interactionForMessage, type Interaction } from "../../messages/lark-send.ts";
import { rawCard, safeJson, quickName, loadLongTaskCard, type CardActionContext, type CardActionResult, type CardActionHandlers } from "./shared.ts";

export const actionHandlers = { agent: handleContextAction, model: handleContextAction } satisfies CardActionHandlers;

export async function handleContextAction(context: CardActionContext): Promise<CardActionResult> {
  const { app, inter, operator, operatorUser, messageId, action, value, notificationId, opName, nameOf } = context;
  if (inter.purpose === "agent" && inter.conversationId && !findThread(app, inter.conversationId)) return expiredAgentCard();
  if (!inter.conversationId || !findThread(app, inter.conversationId)) {
    // Standalone item notification card: resolve the item button without an agent turn.
    const itemId = (inter.payload as { itemId?: string }).itemId;
    const act = (typeof value === "object" && value ? (value as { action?: string }).action : "") ?? "";
    // Item digest: keep one item open, or reopen one that closed by itself. The card stays open for the rest.
    // Nightly replay's suggestions on the same card: only the owner decides them.
    const replay = /^replay:(adopt|ignore):([^:]+)$/.exec(act);
    if ((inter.payload as { digest?: boolean }).digest && replay) {
      const [, op, id] = replay;
      if (!((inter.payload as { effectIds?: string[] }).effectIds ?? []).includes(id)) return { toast: { type: "error", content: "按钮与建议不匹配" } };
      const by = operatorUser();
      if (by !== OWNER) return { toast: { type: "error", content: `只有${nameForOthers(app, OWNER)}可以处理复盘建议` } };
      try {
        const { resolveEffect } = await import("../../../../../loops/improve/replay.ts");
        const r = resolveEffect(app, id, op as "adopt" | "ignore", by);
        return { toast: { type: r.status === "pending" ? "info" : "success", content: r.message } };
      } catch (e) {
        return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
      }
    }
    const digest = /^item:(keep|reopen|take|drop):([^:]+)$/.exec(act);
    if ((inter.payload as { digest?: boolean }).digest && digest) {
      const [, op, id] = digest;
      if (!((inter.payload as { itemIds?: string[] }).itemIds ?? []).includes(id)) return { toast: { type: "error", content: "按钮与事项不匹配" } };
      const { getItem } = await import("../../../../../context/items/store.ts");
      const { keepItem } = await import("../../../../../context/items/changes/expiry.ts");
      const userId = operatorUser();
      const item = getItem(app, id);
      if (!userId || item.userId !== userId || !canWrite(app, userId, item.spaceId)) return { toast: { type: "error", content: "无权处理该事项" } };
      // A candidate the assistant made on its own (items/auto.ts): 留下 opens it, 不要 puts it down.
      if (op === "take" || op === "drop") {
        if (item.status !== "candidate") return { toast: { type: "info", content: `「${item.title}」已经处理过了` } };
        const { decideCandidate } = await import("../../../../../context/items/work/auto.ts");
        decideCandidate(app, id, op === "take", userId, "card");
        return { toast: { type: "success", content: op === "take" ? `已留下「${item.title}」` : `不要了「${item.title}」` } };
      }
      const closed = ["done", "cancelled", "expired"].includes(item.status);
      if (op === "reopen" && !closed) return { toast: { type: "info", content: `「${item.title}」已经是打开的` } };
      keepItem(app, id, "user");
      return { toast: { type: "success", content: op === "reopen" ? `已恢复「${item.title}」` : `已保留「${item.title}」，期限重新计算` } };
    }
    // A long task's own card (long-task-card.ts): pause, resume, end or stop following. The card stays open and is redrawn.
    const longTask = /^long-task:(pause|resume|end|detach|ai|wake):([^:]+)$/.exec(act);
    if (itemId && longTask) {
      const { longTaskCardAction } = await loadLongTaskCard();
      const r = await longTaskCardAction(app, { taskId: longTask[2], op: longTask[1] as "pause" | "resume" | "end" | "detach" | "ai" | "wake", itemId, userId: operatorUser() ?? null });
      return { toast: r.toast, ...(r.card ? { card: rawCard(r.card) } : {}) };
    }
    // An item notice's own answers (items/notice-actions.ts): a next step from its buttons, or the
    // feedback form (a choice from the list, or words for the assistant to go on with).
    const opt = /^item:opt:(\d+)$/.exec(act);
    const form = action.name === "submit" || action.form_value ? (typeof action.form_value === "string" ? safeJson(action.form_value) : action.form_value) as Record<string, unknown> | null : null;
    if (itemId && typeof notificationId === "string" && (opt || form)) {
      const current = interactionForMessage(app, messageId);
      if (!current || current.id !== inter.id || current.status !== "open") return { toast: { type: "warning", content: "卡片已变化或失效，请使用更新后的卡片" } };
      const text = typeof form?.text === "string" ? form.text.trim() : "";
      const feedback = typeof form?.feedback === "string" ? form.feedback : "";
      if (!opt && !text && !feedback) return { toast: { type: "info", content: "先选一项，或写一句要助手做的" } };
      try {
        const { answerNotice } = await import("../../../../../context/items/notice-actions.ts");
        const answer = opt ? { option: Number(opt[1]) } : text ? { text } : { feedback: feedback as import("../../../../../kernel/asks/notify.ts").NoticeFeedback };
        const by = operatorUser();
        if (!by) return { toast: { type: "error", content: "只有这件事的本人能处理" } };
        const r = await answerNotice(app, notificationId, itemId, answer, by, opName === "本人" ? "你" : opName);
        // Words beside a choice from the list: the choice is recorded too, on top of starting the step.
        if (!opt && text && feedback) run(app.db, "update notifications set context = json_set(context, '$.feedback.also', ?) where id = ?", feedback, notificationId);
        run(app.db, "update card_interactions set status='done', handled_at=datetime('now'), handled_by=? where id=?", operator, inter.id);
        const [n] = bundledNotifications(app, [notificationId], by);
        if (!n) return { toast: { type: "success", content: r.toast } };
        const { itemNotificationCard } = await import("../../../../../context/items/item-notification.ts");
        return { toast: { type: "success", content: r.toast }, card: rawCard(itemNotificationCard(app, n, [], { said: r.said })) };
      } catch (e) {
        return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
      }
    }
    // A nudge to finish an item (a reminder, a deadline): 已处理 closes it, 忽略 drops it and is a lesson.
    const m = /^item:(done|cancel):([^:]+)$/.exec(act);
    if (itemId && m) {
      const [, op, id] = m;
      const { getItem, upsertItem } = await import("../../../../../context/items/store.ts");
      const result = tx(app.db, (): { toast: { type: string; content: string }; title?: string } => {
        const current = interactionForMessage(app, messageId);
        if (!current || current.id !== inter.id || current.status !== "open" || !sameJson(current.payload, inter.payload) || !sameJson(current.allowed, inter.allowed))
          return { toast: { type: "warning", content: "卡片已变化或失效，请使用更新后的卡片" } };
        if (id !== itemId || !["done", "cancel"].includes(op)) return { toast: { type: "error", content: "按钮与事项不匹配" } };
        const userId = operatorUser();
        const item = getItem(app, id);
        if (!userId || item.userId !== userId || !canWrite(app, userId, item.spaceId)) return { toast: { type: "error", content: "无权处理该事项" } };
        if (op === "done") upsertItem(app, id, { status: "done", note: `${opName} 在飞书卡片上标记已处理` }, "user");
        else if (op === "cancel") upsertItem(app, id, { status: "cancelled", note: `${opName} 在飞书卡片上忽略` }, "user");
        run(app.db, "update card_interactions set status='done', handled_at=datetime('now'), handled_by=? where id=?", operator, inter.id);
        return { title: getItem(app, id).title, toast: { type: "success", content: "" } };
      });
      if (result.title && op === "cancel" && operatorUser() === OWNER) {
        // "忽略" is a lesson: the model phrases a short "don't ping me for this"
        // rule. Fire-and-forget — card callbacks must answer Feishu within a few
        // seconds; the AI summarization can finish in the background.
        const clicked = typeof notificationId === "string" ? notificationId : null;
        const noteRow = one<{ id: string }>(
          app.db,
          "select id from notifications where user_id = 'owner' and json_extract(context,'$.entityId') = ? and (? is null or id = ?) order by at desc limit 1",
          id, clicked, clicked,
        );
        if (noteRow) {
          void import("../../../../../kernel/asks/notify-reactions.ts")
            .then(({ handleNegativeNotification }) => handleNegativeNotification(app, noteRow.id, "ignore"))
            .catch((e) => console.warn(`[omem] 学习免提醒规则失败：${(e as Error).message}`));
        }
      }
      if (!result.title) return { toast: result.toast };
      const title = result.title;
      return {
        // Feishu callback responses must wrap a replacement card as { type: "raw", data }.
        card: rawCard(buildCard({ title: op === "done" ? "已处理" : "已忽略", color: op === "done" ? "green" : "grey", blocks: [{ markdown: title }, { note: op === "done" ? `${opName} 在飞书卡片上标记已处理` : `${opName} 已忽略（同类提醒将不再推送，应用内仍可查看）` }] })),
        toast: { type: "success", content: op === "done" ? "已标记为已处理" : "已忽略" },
      };
    }
    // A card an agent run posted outside any conversation (a rule's agent replying under the triggering
    // message): the same agent picks the click up, continuing its session, whenever it comes.
    const resumed = await resumeAgentFromCard(app, inter, messageId, describeAction({ tag: action.tag, name: action.name, value, formValue: typeof action.form_value === "string" ? safeJson(action.form_value) : action.form_value, option: action.option, options: action.options, input: action.input_value, checked: action.checked }), opName, operator);
    if (resumed) return resumed;
    return { toast: { type: "warning", content: "找不到对应的会话" } };
  }
  // The /model card changes the thread's model settings directly; no agent turn.
  const buttonAction = value as { action?: string } | undefined;
  const formValue = typeof action.form_value === "string" ? safeJson(action.form_value) : action.form_value;
  const isModelCard = inter.purpose === "model" || buttonAction?.action?.startsWith("model:") || (typeof formValue === "object" && formValue !== null && "modelText" in formValue);
  if (isModelCard) {
    const userId = operatorUser();
    if (userId !== OWNER) return { toast: { type: "warning", content: "用 /agent 或 /model 更改你在本会话的 AI" } };
    const { applyModelCard } = await import(".././lark-model-card.ts");
    const r = applyModelCard(app, inter.conversationId, { value, formValue });
    if (r.probe) {
      const { allProfiles } = await import("../../../../../core/config.ts");
      const { probeProfile, saveProbe } = await import("../../../../../loops/improve/probe.ts");
      const t = findThread(app, inter.conversationId)!;
      const id = t.settings.profile ?? app.config.agents.default ?? allProfiles(app.config)[0]?.id;
      const p = allProfiles(app.config).find((x) => x.id === id);
      if (p) void probeProfile(p, app, userId).then((probe) => { if (!probe.error) saveProbe(app, id, probe); });
    }
    run(app.db, "update card_interactions set status = 'done', handled_at = datetime('now'), handled_by = ? where id = ?", operator, inter.id);
    return { card: rawCard(r.card), toast: { type: "success", content: r.toast } };
  }
  const desc = describeAction({ tag: action.tag, name: action.name, value, formValue, option: action.option, options: action.options, input: action.input_value, checked: action.checked });
  const clicker = operatorUser();
  const origin = conversationCardUser(app, inter);
  if (!origin) return expiredAgentCard();
  // After the callback has answered there is time for the full lookup: the Agent should know who clicked.
  const conversationId = inter.conversationId;
  void (async () => {
    const name = clicker === OWNER || opName !== operator ? opName : await quickName(nameOf, operator, 5000);
    if (conversationCardUser(app, inter) !== origin) return;
    await receive(app, {
      conversationId,
      text: `[卡片操作] ${name}（${operator}）在卡片 ${messageId} 上${desc}`,
      speaker: clicker === origin ? undefined : name,
      userId: origin,
      ...(inter.purpose === "agent" ? { meta: { cardInteractionId: inter.id }, runInput: { cardTurnOf: inter.runId } } : {}),
      externalMessageId: messageId,
    });
    run(app.db, "update card_interactions set handled_at = datetime('now'), handled_by = ? where id = ?", operator, inter.id);
  })().catch((e) => console.warn("[omem] 卡片操作续聊失败", e));
  return { toast: { type: "info", content: "已收到，处理中" } };
}

const expiredAgentCard = () => ({ toast: { type: "error", content: "原任务的账号、空间或授权已变化，请重新发起" } });

function originalAccount(app: App, inter: Interaction, thread?: NonNullable<ReturnType<typeof findThread>>) {
  if (!inter.runId) return null;
  const account = cardRunAccount(app, inter.runId, thread);
  if (!account || (inter.payload.origin !== undefined &&
    !sameJson(inter.payload.origin, { userId: account.userId, spaceId: account.spaceId }))) return null;
  return account;
}

/** A click is attributed to the operator. Only the original user may supply
 * the conversation's permissions. A regular turn cannot carry a narrower grant. */
function conversationCardUser(app: App, inter: Interaction) {
  const thread = inter.conversationId && findThread(app, inter.conversationId);
  if (!thread) return null;
  if (inter.purpose !== "agent") return thread.userId;
  return originalAccount(app, inter, thread)?.userId ?? null;
}

/** Starts the agent that posted a card again with the click as its next step; null when the card has no such run. */
async function resumeAgentFromCard(app: App, inter: Interaction, messageId: string, desc: string, opName: string, operator: string) {
  if (!inter.runId) return null;
  const { createRun, addRunEvent } = await import("../../../../../kernel/agent/run/runs.ts");
  let prev;
  try { prev = getRun(app, inter.runId); } catch { return null; }
  const input = prev.input as { spec?: string; task?: string; triggers?: unknown; moreTriggers?: unknown; resumeSessionId?: unknown; execution?: Execution; rule?: { id: string }; silent?: unknown; handoff?: { from: string } };
  if (prev.kind !== "agent" || !input.spec) return null;
  const original = originalAccount(app, inter);
  if (!original) return expiredAgentCard();
  const { triggers: _t, moreTriggers: _m, resumeSessionId: _s, execution: oldExecution, ...rest } = input;
  // A tool lent for the previous round is not available on the next click.
  delete (rest as { extraTools?: unknown }).extraTools;
  let execution = oldExecution;
  let originalTask = input.task ?? "";
  if (input.rule && original.userId === OWNER) {
    const { findRule } = await import("../../../../../loops/rules/store.ts");
    const { ruleAI } = await import("../../../../../loops/rules/actions.ts");
    const rule = findRule(app, input.rule.id);
    const action = rule?.actions.find(a => a.type === "agent" && a.spec === (input.handoff?.from ?? input.spec) && (a.reply === "silent") === !!input.silent);
    execution = rule && action?.type === "agent" ? ruleAI(rule, action).execution : undefined;
    // Full access only narrows: turning it off on the rule (or deleting the rule) also stops old cards from using it.
    if (!(rule && action?.type === "agent" && action.fullAccess)) delete (rest as { fullAccess?: unknown }).fullAccess;
    if (rule && action?.type === "agent") originalTask = [
      `# 现行规则「${rule.name}」`,
      "",
      `本人的规则：${rule.description}`,
      action.task ? `\n# 要你做的\n\n${action.task}` : "",
      "\n本轮以现行规则原话和动作任务为准，AI 由宿主按现行动作选择；历史任务里的旧规则要求和 AI 指定已作废。保留原来的回复方式和权限限制，沿着卡片上的选择接着办理，不重做已完成的操作。",
      "\n# 历史任务（事件与办理背景）",
      "",
      originalTask,
    ].filter(x => x !== "").join("\n");
  } else if (input.rule) {
    // A member handoff only carried its own task and delivery address. Do not
    // rehydrate the host's private instructions, execution or switching grants.
    const rule = input.rule as { id: string; name?: string };
    rest.rule = { id: rule.id, ...(rule.name ? { name: rule.name } : {}) };
    delete (rest as { fullAccess?: unknown }).fullAccess;
  }
  const { resumeExecution } = await import("../../../../../kernel/agent/execution.ts");
  const account = originalAccount(app, inter);
  const assistant = prev.input.assistantScope as { userId?: string } | undefined;
  if (!account || account.userId !== original.userId || account.spaceId !== prev.spaceId ||
      (assistant && assistant.userId !== account.userId)) return expiredAgentCard();
  const { userId, spaces } = account;
  const continued = resumeExecution(app, execution, userId);
  const task = [
    "# 卡片操作",
    "",
    `${opName}（${operator}）在你之前（运行 ${prev.id}）发的卡片 ${messageId} 上${desc}。按这个选择接着把事情做完。之前的过程在你的会话里；会话接不上时用 read_run 读运行 ${prev.id}。`,
    "",
    "# 原来的任务",
    "",
    originalTask,
  ].join("\n");
  const next = createRun(app, {
    kind: "agent", userId, spaceId: prev.spaceId, title: `${input.spec}：处理卡片上的选择`, parentId: prev.parentId, lane: prev.lane,
    input: { ...rest, ...(continued.execution ? { execution: continued.execution } : {}), ...(spaces ? { spaces } : {}),
      task, resumeFromRun: prev.id, resumeFromCard: inter.id },
  });
  if (continued.note) addRunEvent(app, next.id, "status", { text: continued.note });
  run(app.db, "update card_interactions set handled_at = datetime('now'), handled_by = ? where id = ?", operator, inter.id);
  return { toast: { type: "info" as const, content: `已收到，${input.spec} 接着处理（运行 ${next.id}）` } };
}
