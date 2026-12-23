import type { App } from "../../../core/app.ts";
import { HttpError, webLink } from "../../../core/util.ts";
import { addItemEvent, getItem, isClosed } from "../../../context/items/store.ts";
import { createAsk, registerAskHandler, setAskResult } from "../../../kernel/asks/asks.ts";
import { readFlow } from "../definitions.ts";
import { itemFlow } from "../store.ts";

/**
 * 受理以后、规则命中以后开始流程。流程用事项主人的身份和额度往下走，所以要他点过头：`agreed` 里有他就直接开始，
 * 没有就问他一次。返回做了什么，给规则的记录用。
 */
const ASK = "request-flow";
export async function beginFlow(app: App, itemId: string, flowId: string, agreed: string[]): Promise<{ started: boolean; note: string }> {
  const item = getItem(app, itemId), f = readFlow(app, flowId);
  if (itemFlow(app, itemId)?.endedAt === null) return { started: false, note: "已经在走一个流程" };
  if (agreed.includes(item.userId)) {
    try {
      await (await import("../engine.ts")).startFlow(app, itemId, flowId, { actor: "owner", userId: item.userId });
      return { started: true, note: `开始了流程「${f.name}」` };
    } catch (e) {
      addItemEvent(app, itemId, "stage", `没能开始流程「${f.name}」：${(e as Error).message}`, "host");
      return { started: false, note: `没能开始流程「${f.name}」：${(e as Error).message}` };
    }
  }
  createAsk(app, {
    runId: null, conversationId: null, userId: item.userId, allowText: false, options: [{ label: "开始" }, { label: "先不开始" }],
    question: `「${item.title}」归你做，按流程「${f.name}」开始吗？\n\n${item.detail}\n\n${f.stages.map((s, i) => `${i + 1}. ${s.name}`).join("\n")}\n\n开始以后，由助手做的几段用你的额度。先不开始的话，事项照样留着，随时能在事项页上开始。`,
    ui: { head: { title: "有一件事归你做", subtitle: item.title }, links: [{ text: "看这件事", url: webLink(app, `#/items/${encodeURIComponent(itemId)}`) }] },
    context: { handler: ASK, itemId, flowId },
  });
  return { started: false, note: `问了事项主人要不要按「${f.name}」开始` };
}
registerAskHandler(ASK, async (app, ask, ctx) => {
  if (ask.choice !== 0) return;
  setAskResult(app, ask.id, (await beginFlow(app, String(ctx.itemId), String(ctx.flowId), [ask.userId])).note);
}, (app, ask, ctx, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有事项主人能决定开始流程");
  const item = getItem(app, String(ctx.itemId));
  if (item.userId !== ask.userId || isClosed(item.status)) throw new HttpError(409, "这件事已经换人或结束了");
});
