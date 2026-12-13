import { run } from "../../../../../core/db.ts";
import { rawCard, safeJson, type CardActionContext, type CardActionHandlers } from "./shared.ts";
import { actionHandlers as asks } from "./ask.ts";
import { decideScript, decideProposal, decideCard, rememberRulesAsk, scriptLegacyCard, probeLegacyCard } from "../../hooks/rules-cards.ts";
import { getAsk, answerAsk } from "../../../../../kernel/asks/asks.ts";
import { proposalAskCard, proposalCard, scriptDecisionCard } from "../../cards/renderers/rules-cards.ts";
import { buildCard, closeInteraction, getInteraction } from "../../messages/lark-send.ts";

export const actionHandlers = {
  ask: handleRulesAsk,
  "rule-script": handleRuleScript,
  "probe-proposal": handleFirstLook,
  "first-look": handleFirstLook,
} satisfies CardActionHandlers;

/** Preserve this batch's button values and clicker's displayed name, then use the ordinary question path. */
async function handleRulesAsk(context: CardActionContext) {
  const purpose = context.inter.payload.rulesCard ?? context.inter.payload.legacyPurpose;
  if (purpose !== "rule-script" && purpose !== "probe-proposal") return asks.ask(context);
  const ask = getAsk(context.app, String(context.inter.payload.askId));
  if (ask.handler !== "rule-script" && ask.handler !== "probe-proposal") return asks.ask(context);
  if (ask.status === "pending") rememberRulesAsk(context.app, ask, { answerName: context.opName });
  // A script click closes its card even when the run's approval check fails, as on the old path.
  if (ask.handler === "rule-script" && ask.status === "pending") closeInteraction(context.app, context.inter.id, context.operator);
  const name = context.named?.[1] ?? context.action.name;
  if (!context.inter.payload.legacyPurpose && !/^(opt_\d+|approve|reject)$/.test(name ?? "") && !/^ask:\d+$/.test(String(context.value?.action ?? ""))) {
    const converter = ask.handler === "rule-script" ? scriptLegacyCard : probeLegacyCard;
    const mapped = converter.click({ ...context.inter, allowedUsers: [ask.userId] }, { name: context.action.name, value: context.value, formValue: context.action.form_value });
    context = { ...context, named: null, action: { ...context.action, name: mapped.name }, value: mapped.value ?? context.value };
  }
  const result = await asks.ask(context);
  if (ask.handler === "probe-proposal" && result.toast.type === "error" && getAsk(context.app, ask.id).status === "pending") {
    run(context.app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", context.inter.id);
    return { ...result, toast: { ...result.toast, content: `没有办成：${result.toast.content}`.slice(0, 80) } };
  }
  return result;
}

async function handleRuleScript(context: CardActionContext) {
  const { app, inter, operator, value, opName } = context;
  // A rule's script waiting for its approver (rules/script.ts).
  const approve = (value as { action?: string } | undefined)?.action === "approve";
  closeInteraction(app, inter.id, operator);
  try {
    const card = scriptDecisionCard(decideScript(app, inter.payload as { runId: string }, approve, opName));
    return { toast: { type: "success", content: approve ? "已批准，开始执行" : "不执行" }, card: rawCard(buildCard(card as never)) };
  } catch (e) {
    return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
  }
}

async function handleFirstLook(context: CardActionContext) {
  let { app, inter, operator, action, value, opName } = context;
  if (inter.purpose === "probe-proposal" && typeof inter.payload.askId === "string") {
    const id = inter.payload.askId;
    const ask = getAsk(app, id);
    if (ask.status !== "pending") return { toast: { type: "info", content: "已经处理过了" } };
    try {
      const save = String((value as { action?: string } | undefined)?.action) === "save";
      const done = await answerAsk(app, id, { choice: save ? 0 : 1, by: context.operatorUser() ?? operator });
      return { toast: { type: "success", content: done.result! }, card: rawCard(proposalAskCard(app, done)) };
    } catch (e) { return { toast: { type: "error", content: `没有办成：${(e as Error).message}`.slice(0, 80) } }; }
  }
  // 快速通道 (docs/v2/loops/first-look.md): a proposed probe (保存 / 不要), or a first look's card (发给大家 / 不用查了 / 不用了,
  // and its box: which way to look, submitted with 接着查).
  const form = action.form_value ? (typeof action.form_value === "string" ? safeJson(action.form_value) : action.form_value) as Record<string, unknown> | null : null;
  const direction = form && typeof form.direction === "string" ? form.direction : "";
  const act = form && inter.purpose === "first-look" ? "continue" : String((value as { action?: string } | undefined)?.action ?? "");
  if (inter.purpose === "first-look") {
    if (act === "continue" && !inter.allowed.length) return { toast: { type: "error", content: "无法确认卡片的主人" } };
    if (!run(app.db, "update card_interactions set status = 'done', handled_at = ?, handled_by = ? where id = ? and status = 'open'", new Date().toISOString(), operator, inter.id).changes) return { toast: { type: "info", content: "已经处理过了" } };
    inter = getInteraction(app, inter.id)!;
  } else closeInteraction(app, inter.id, operator);
  try {
    if (inter.purpose === "probe-proposal") {
      const decision = decideProposal(app, inter.payload as never, act, opName);
      const card = proposalCard(inter.payload.proposal as never, decision, app.config.timezone);
      return { toast: { type: "success", content: act === "save" ? "已保存" : "不要了" }, card: rawCard(buildCard(card as never)) };
    }
    const r = await decideCard(app, inter.id, inter.payload as never, act, opName, direction);
    if (r.keepOpen) run(app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", inter.id);
    return { toast: { type: "success", content: r.toast }, card: rawCard(r.card) };
  } catch (e) {
    // Not done: the card stays usable for another try.
    run(app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", inter.id);
    return { toast: { type: "error", content: `没有办成：${(e as Error).message}`.slice(0, 80) } };
  }
}
