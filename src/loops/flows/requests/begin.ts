import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { HttpError, webLink } from "../../../core/util.ts";
import { addItemEvent, getItem, isClosed } from "../../../context/items/store.ts";
import { createAsk, registerAskHandler, setAskResult } from "../../../kernel/asks/asks.ts";
import { readFlow } from "../definitions.ts";
import { requireItemAction } from "./policy.ts";
import { itemFlow } from "../store.ts";
import { agree, agreed, aiPrint, flowWords, KEEP, reviewScope } from "../team/consent.ts";

/**
 * 受理以后、规则命中以后开始流程。流程用事项主人的身份和额度往下走，所以要他同意过，算法和按级别自动开始是同一处
 * （team/consent.ts）。`nods`：刚在受理卡上点过头的人和他看到的那份流程，这一件就不再问他。
 */
const ASK = "request-flow";
export type Nods = { users: string[]; print: string; review?: string };
export async function beginFlow(app: App, itemId: string, flowId: string, nods?: Nods): Promise<{ started: boolean; note: string; expired?: boolean }> {
  const item = await getItem(app, itemId), f = await readFlow(app, flowId), print = aiPrint(f);
  const pmo = nods ? await requireItemAction(app, item) : undefined;
  if (nods && nods.review !== reviewScope(f)) return { started: false, expired: true,
    note: "受理时的独立验收范围已变化。原确认失效，请在事项里核对新版流程，单独确认要开始的步骤和单据。" };
  if ((await itemFlow(app, itemId))?.endedAt === null) return { started: false, note: "已经在走一个流程" };
  if (nods?.users.includes(item.userId) && nods.print === print || await agreed(app, item, f)) {
    try {
      await (await import("../engine.ts")).startFlow(app, itemId, flowId, { actor: "host", userId: item.userId });
      return { started: true, note: `开始了流程「${f.name}」` };
    } catch (e) {
      const note = `没能开始流程「${f.name}」：${(e as Error).message}`;
      await addItemEvent(app, itemId, "stage", note, "host");
      return { started: false, note };
    }
  }
  // 重启以后重跑、规则又命中一次，都不再发第二张。
  const asked = await one(app.db, "select 1 from asks where status='pending' and user_id=? and context like ? and context like ?", item.userId, `%"handler":"${ASK}"%`, `%"itemId":"${itemId}"%`);
  if (!asked) await createAsk(app, {
    runId: null, conversationId: null, userId: item.userId, allowText: false, options: [{ label: "开始，以后这份流程都自动开始" }, { label: "只这一次" }, { label: "不用" }],
    question: `「${item.title}」归你做，按「${f.name}」开始走流程，可以吗？\n\n${item.detail}\n\n${await flowWords(app, f)}\n\n点“不用”，事项照样留着，随时能在事项页上开始。${KEEP}`,
    ui: { head: { title: "有一件事归你做", subtitle: item.title }, links: [{ text: "看这件事", url: webLink(app, `#/items/${encodeURIComponent(itemId)}`) }, { text: `看「${f.name}」怎么走`, url: webLink(app, `#/flows?flow=${encodeURIComponent(flowId)}`) }] },
    context: { handler: ASK, pmo, itemId, flowId, print, review: reviewScope(f) },
  });
  return { started: false, note: `在等事项主人同意按「${f.name}」开始` };
}
registerAskHandler(ASK, async (app, ask, ctx) => {
  const itemId = String(ctx.itemId), flowId = String(ctx.flowId), f = await readFlow(app, flowId), print = String(ctx.print);
  if (ask.choice === 2) return;
  await requireItemAction(app, await getItem(app, itemId), false, ctx);
  if (ask.choice === 0 && aiPrint(f) === print) await agree(app, ask.userId, f);
  await setAskResult(app, ask.id, (await beginFlow(app, itemId, flowId, { users: [ask.userId], print, review: typeof ctx.review === "string" ? ctx.review : undefined })).note);
}, async (app, ask, ctx, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有事项主人能决定开始流程");
  const item = await getItem(app, String(ctx.itemId));
  await requireItemAction(app, item, false, ctx);
  if (ctx.review !== reviewScope(await readFlow(app, String(ctx.flowId))))
    throw new HttpError(409, "验收流程已经变化，请对照新版重新决定");
  if (item.userId !== ask.userId || isClosed(item.status)) throw new HttpError(409, "这件事已经换人或结束了");
});
