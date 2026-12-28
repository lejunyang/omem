import { run } from "../../../../../core/db.ts";
import { getRun } from "../../../../../kernel/agent/run/runs.ts";
import { rawCard, safeJson, type CardActionContext, type CardActionHandlers } from "./shared.ts";
import { decideScript, decideProposal, decideCard, continueFromCard, DIRECTION_FIELD } from "../../hooks/rules-cards.ts";
import { proposalCard, scriptDecisionCard, firstLookDecisionCard } from "../../cards/renderers/rules-cards.ts";
import { buildCard, closeInteraction, getInteraction, larkOwnerOpenId } from "../../messages/lark-send.ts";

export const actionHandlers = {
  "rule-script": handleRuleScript,
  "probe-proposal": handleFirstLook,
  "first-look": handleFirstLook,
} satisfies CardActionHandlers;

async function handleRuleScript(context: CardActionContext) {
  const { app, inter, operator, value, opName } = context;
  // A rule's script waiting for its approver (rules/script.ts).
  const approve = (value as { action?: string } | undefined)?.action === "approve";
  await closeInteraction(app, inter.id, operator);
  try {
    const card = scriptDecisionCard(await decideScript(app, inter.payload as { runId: string }, approve, opName));
    return { toast: { type: "success", content: approve ? "已批准，开始执行" : "不执行" }, card: rawCard(buildCard(card as never)) };
  } catch (e) {
    return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
  }
}

export async function handleFirstLook(context: CardActionContext) {
  let { app, inter, operator, action, value, opName } = context;
  // 快速通道 (docs/v2/loops/first-look.md): a proposed probe (保存 / 不要), or a first look's card (发给大家 / 不用查了 / 不用了,
  // and its box: which way to look, submitted with 接着查).
  const form = action.form_value ? (typeof action.form_value === "string" ? safeJson(action.form_value) : action.form_value) as Record<string, unknown> | null : null;
  const direction = form && typeof form.direction === "string" ? form.direction : "";
  const mention = inter.purpose === "ask" || inter.payload.source === "mention";
  const act = mention || (form && inter.purpose === "first-look") ? "continue" : String((value as { action?: string } | undefined)?.action ?? "");
  if (inter.purpose === "probe-proposal") {
    // Legacy cards named one approver. A member proposal always requires the current account holder.
    const { proposal, holder } = inter.payload;
    const stamped = Object.hasOwn(inter.payload, "holder");
    const member = proposal && typeof proposal === "object" && Object.hasOwn(proposal, "proposedBy");
    if (!operator || inter.allowed.length !== 1 || inter.allowed[0] !== operator ||
        (stamped && holder !== operator) || ((stamped || member) && operator !== larkOwnerOpenId(app, "main")))
      return { toast: { type: "error", content: "只有当前本机账号持有人可以处理" } };
    if (act !== "save" && act !== "drop") return { toast: { type: "error", content: "请选择保存或不要" } };
  } else if (act === "continue" && !inter.allowed.length) return { toast: { type: "error", content: "无法确认卡片的主人" } };
  if (!(await run(app.db, "update card_interactions set status = 'done', handled_at = ?, handled_by = ? where id = ? and status = 'open'", new Date().toISOString(), operator, inter.id)).changes)
    return { toast: { type: "info", content: "已经处理过了" } };
  inter = (await getInteraction(app, inter.id))!;
  try {
    if (inter.purpose === "probe-proposal") {
      const decision = await decideProposal(app, inter.payload as never, act, opName);
      const card = proposalCard(inter.payload.proposal as never, decision, app.config.timezone);
      return { toast: { type: "success", content: decision.saved ? "已保存" : act === "save" ? decision.note : "不要了" }, card: rawCard(buildCard(card as never)) };
    }
    // Keep the original reminder and its answer buttons open.
    if (mention) {
      const look = await getRun(app, inter.runId!);
      if (!look.input.mentionLook) throw new Error("这张卡片不能接着查");
      const { toast } = await continueFromCard(app, look, opName, direction);
      await run(app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", inter.id);
      return { toast: { type: "success", content: toast } };
    }
    const r = await decideCard(app, inter.id, inter.payload as never, act, opName, direction);
    if (r.keepOpen) await run(app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", inter.id);
    return { toast: { type: "success", content: r.toast }, card: rawCard(firstLookDecisionCard(r, DIRECTION_FIELD)) };
  } catch (e) {
    // Not done: the card stays usable for another try.
    await run(app.db, "update card_interactions set status = 'open', handled_at = null, handled_by = null where id = ?", inter.id);
    return { toast: { type: "error", content: `没有办成：${(e as Error).message}`.slice(0, 80) } };
  }
}
