import { larkConfig } from "../module/config.ts";
import type { App } from "../../../../core/app.ts";
import { accessToken } from "../../../../kernel/identity/connections/connections.ts";
import { authFetch } from "../../../../kernel/identity/connections/providers.ts";
import { readLarkSecrets } from "../lark-setup.ts";

/** The open platform's address for this tenant's brand (Feishu or Lark). */
export const feishuBase = (app: App) => (readLarkSecrets(app.home)[larkConfig(app).appId ?? ""]?.brand === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn");

/**
 * Ask Feishu, as the person, whether they may view the document (kernel/identity/visibility/doc-access.ts):
 * with their own connection, read-only. Null when there is no connection or Feishu answers with an error
 * code; a failed call throws, which the caller also takes as no answer.
 */
export async function larkCanView(app: App, userId: string, docToken: string, objType: string): Promise<boolean | null> {
  const token = await accessToken(app, userId, "lark");
  if (!token) return null;
  const res = await authFetch(`${feishuBase(app)}/open-apis/drive/v1/permissions/${encodeURIComponent(docToken)}/members/auth?type=${objType}&action=view`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
  const v = (await res.json()) as { code?: number; data?: { auth_result?: boolean } };
  return v.code === 0 ? !!v.data?.auth_result : null;
}
