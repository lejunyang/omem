import { dbBegun, dbTurn } from "../../../../../core/db.ts";
import { credentialLoginPending, startCredentialLogin } from "../../../../../kernel/agent/credentials/credentials.ts";
import type { CardActionContext, CardActionHandlers, CardActionResult } from "./shared.ts";

export const actionHandlers = { "credential-login": fetchLoginLink } satisfies CardActionHandlers;

/** 获取登录链接: an official link lives for minutes, so it is fetched when the person is there, and shown on this same card. */
async function fetchLoginLink({ app, inter, operatorUser }: CardActionContext): Promise<CardActionResult> {
  const { kind, notificationId, userId } = inter.payload as { kind: string; notificationId: string; userId: string };
  if (await operatorUser() !== userId) return { toast: { type: "error", content: "这是给别人登录用的卡片" } };
  if (credentialLoginPending(app, userId, kind)) return { toast: { type: "info", content: "正在登录中，用最新那张卡片上的链接" } };
  try {
    // Feishu wants an answer within seconds; how it goes on is shown on the card (settleLoginCard).
    dbTurn(() => startCredentialLogin(app, userId, kind, undefined, true, notificationId)).catch(() => {}); await dbBegun();
  } catch (e) {
    return { toast: { type: "error", content: (e as Error).message.slice(0, 80) } };
  }
  return { toast: { type: "info", content: "正在获取，几秒后链接会出现在这张卡片上" } };
}
