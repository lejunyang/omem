import { dbBegun, dbTurn } from "../../../../../core/db.ts";
import { credentialLoginPending, startCredentialLogin } from "../../../../../kernel/agent/credentials/credentials.ts";
import { currentBrowserRequest, type BrowserNotice } from "../../../../../kernel/agent/credentials/browser/challenge.ts";
import { decideBrowserLogin } from "../../../../../kernel/agent/credentials/browser/requests.ts";
import { currentBot } from "../../bot-context.ts";
import { buildCard, closeInteraction, updateLarkCard } from "../../messages/lark-send.ts";
import type { CardActionContext, CardActionHandlers, CardActionResult } from "./shared.ts";

export const actionHandlers = { "credential-login": fetchLoginLink } satisfies CardActionHandlers;

/** 获取登录链接: an official link lives for minutes, so it is fetched when the person is there, and shown on this same card. */
async function fetchLoginLink({ app, inter, operatorUser, value, messageId, operator }: CardActionContext): Promise<CardActionResult> {
  const { kind, notificationId, userId, browserLogin, opensLogin } = inter.payload as {
    kind: string; notificationId: string; userId: string; browserLogin?: BrowserNotice; opensLogin?: boolean;
  };
  if (await operatorUser() !== userId) return { toast: { type: "error", content: "这是给别人登录用的卡片" } };
  if (browserLogin) {
    const action = value?.action === "browser-allow" ? "allow" : value?.action === "browser-deny" ? "deny" : null;
    const current = await currentBrowserRequest(app, userId, browserLogin);
    if (!action || !current || !operator || inter.bot !== currentBot() || inter.chatId)
      return { toast: { type: "warning", content: "这条浏览器申请已经失效" } };
    const { origin, requestId } = browserLogin;
    // Never wait for a remote identity check inside the card callback. The final notice edits this card.
    dbTurn(() => decideBrowserLogin(app, userId, browserLogin.kind, { action, origin, requestId })).then(async reply => {
      // The provider may have ended a login that looked valid locally. Reuse this card for its new link.
      if (opensLogin || !("url" in reply) || !reply.url?.startsWith("https://") || !current.request.approving) return;
      const card = buildCard({ title: "还需要完成登录", blocks: [
        { markdown: "原登录已失效，完成验证后助手会自动继续。" },
        { buttons: [{ text: "继续登录", style: "primary", url: reply.url }] },
      ] });
      await updateLarkCard(messageId, { ...card, config: { ...card.config as object, enable_forward: false } }, inter.bot);
    }).catch(() => {}); await dbBegun();
    await closeInteraction(app, inter.id, operator);
    return { toast: { type: "info", content: action === "deny" ? "已拒绝" : opensLogin ? "完成登录后，助手会自动继续" : "正在验证登录" } };
  }
  if (credentialLoginPending(app, userId, kind)) return { toast: { type: "info", content: "正在登录中，用最新那张卡片上的链接" } };
  try {
    // Feishu wants an answer within seconds; how it goes on is shown on the card (settleLoginCard).
    dbTurn(() => startCredentialLogin(app, userId, kind, undefined, true, notificationId)).catch(() => {}); await dbBegun();
  } catch (e) {
    return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
  }
  return { toast: { type: "info", content: "正在获取，几秒后链接会出现在这张卡片上" } };
}
