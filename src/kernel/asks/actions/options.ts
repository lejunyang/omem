import type { App } from "../../../core/app.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { runUser, readersFor } from "../../identity/run-subjects.ts";
import type { ToolContext } from "../../tools/context.ts";
import type { Ask } from "../asks.ts";
import type { CardOperation } from "./schema.ts";
import { checkPlans, planText, prepareCard, type CardPlan, type CardScope } from "./plan.ts";
import { queueCard } from "./execute.ts";

export type DecisionOption = { label: string; message?: string; then?: string; operations?: CardOperation[] };

export async function reviewOptions(app: App, scope: CardScope, options: DecisionOption[]) {
  const plans: Record<number, CardPlan> = {};
  const labels = new Set<string>();
  const details: string[] = [];
  for (const [i, o] of options.entries()) {
    const label = truncate(o.label.trim(), 20);
    if (!label || labels.has(label)) throw new HttpError(400, "按钮名称不能为空或重复");
    labels.add(label);
    if (!o.operations) continue;
    if (o.message || o.then) throw new HttpError(400, "操作选项不能再附 message 或 then");
    const plan = await prepareCard(app, scope, o.operations);
    plans[i] = plan;
    details.push(`**选「${label}」即批准**\n\n${planText(plan)}`);
  }
  checkPlans(Object.values(plans));
  return { plans, details: details.join("\n\n") };
}

// A suggestion with writes needs the full preview, not the inline shortcut at the foot of a reply.
export async function operationQuestion(ctx: ToolContext, options: DecisionOption[], question: string) {
  if (!ctx.runId || ctx.shadow || ctx.view || ctx.actor !== "agent" || readersFor(ctx).length !== 1 ||
    await runUser(ctx.app, ctx.runId) !== ctx.userId || ctx.role === "guest" || ctx.role === "gatekeeper")
    throw new HttpError(403, "只有本人自己的运行能提交操作选项");
  if (options.some(o => o.operations?.some(op => ctx.tools && !ctx.tools.has(op.tool))))
    throw new HttpError(403, "本轮没有该工具，不能借提问扩大权限");
  const requested = options.flatMap(o => (o.operations ?? []).flatMap(({ args }) => [
    args.chat_id, ...(Array.isArray(args.chats) ? args.chats : []),
    ...(Array.isArray(args.invites) ? args.invites.map(invite => invite?.chat_id) : []),
  ].filter((s): s is string => typeof s === "string" && /^oc_[\w-]+$/.test(s))));
  const chats = ctx.larkChats === null ? [...new Set(requested)] : ctx.larkChats ?? [];
  const { plans, details } = await reviewOptions(ctx.app, { userId: ctx.userId, spaceId: ctx.spaceId, chats }, options);
  const full = [question, details].filter(Boolean).join("\n\n");
  return {
    userId: ctx.userId, runId: ctx.runId, conversationId: null, kind: "question" as const, allowText: false, question: full,
    ui: { body: full }, options: options.map(o => ({ label: truncate(o.label.trim(), 20) })), context: { cardPlans: plans },
  };
}

export async function askOperations(ctx: ToolContext, options: DecisionOption[], question: string) {
  const { createAsk } = await import("../asks.ts");
  return createAsk(ctx.app, await operationQuestion(ctx, options, question));
}

export function cardChoice(context: Record<string, unknown>, choice?: number | null, text?: string | null, fromMessage?: boolean) {
  if (choice == null) return;
  const plan = (context.cardPlans as Record<number, CardPlan> | undefined)?.[choice];
  if (!plan) return;
  if (text || fromMessage) throw new HttpError(400, "请在卡片核对操作后单独确认。有补充时先让助手重新拟定。");
  return async (app: App, ask: Ask) => {
    if (ask.answeredBy !== ask.userId || !ask.question.includes(planText(plan))) throw new HttpError(403, "这张卡片没有展示本次操作，不能批准");
    const id = await queueCard(app, ask.userId, { kind: "ask", id: ask.id, option: choice }, plan);
    return `已确认，宿主按卡片执行一次（运行 ${id}）。无需再调用。新操作另行确认。`;
  };
}

/** A request to investigate a step has no approved argument list. Newly discovered external
 * changes go through the same preview. Chat drafts already have their own send confirmation. */
export async function confirmDiscovered(ctx: ToolContext, tool: string, args: Record<string, unknown>) {
  if (!ctx.runId || ctx.approved || ctx.operationGrant || ctx.actor !== "agent" || ctx.itemStepOperation || ctx.shadow || ctx.view) return;
  const { getRun } = await import("../../agent/runs/read.ts");
  const r = await getRun(ctx.app, ctx.runId);
  if (r.kind !== "agent" || !(r.input.lineNext && !r.input.lineNextAuto || r.input.decided)) return;
  const ask = await askOperations(ctx, [
    { label: "确认执行", operations: [{ tool, args }] }, { label: "不执行" },
  ], "查清后还需要这一步，确认执行吗？");
  return `操作还没有执行。已发确认卡（${ask.id}），本人确认后宿主自动执行，不要重复提交。`;
}
