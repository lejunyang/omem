import type { App } from "../../../../core/app.ts";
import { can } from "../../../../kernel/identity/permissions.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { larkCli } from "../lark-cli.ts";

/** Whether this open_id (the current app's) is a member of a chat the bot is in. */
export async function memberIn(chatId: string, openId: string | null | undefined, bot = "main"): Promise<boolean> {
  if (!openId) return false;
  const { larkClientFor } = await import("../messages/lark-send.ts");
  const client = larkClientFor(bot);
  let page: string | undefined;
  try {
    for (let i = 0; i < 20; i++) {
      const m = (await client.im.chatMembers.get({ path: { chat_id: chatId }, params: { member_id_type: "open_id", page_size: 100, ...(page && { page_token: page }) } } as never)) as { code?: number; data?: { items?: { member_id?: string }[]; has_more?: boolean; page_token?: string } };
      if (m?.code !== 0) return false;
      if ((m?.data?.items ?? []).some((x) => x.member_id === openId)) return true;
      page = m?.data?.has_more ? m.data.page_token : undefined;
      if (!page) return false;
    }
  } catch {}
  return false;
}

type ListedChat = { chat_id: string; chat_mode: string; name?: string; p2p_target_type?: string; p2p_target_id?: string };

/** A chat id is shared across apps, the other person's open_id is not. Use the submitter's own list. */
export async function privateChatOnList(app: App, userId: string, chatId: string): Promise<ListedChat | null> {
  if (!await can(app, userId, "connector.use")) return null;
  return asLarkUser(app, userId, async () => {
    const args = ["im", "+chat-list", "--types", "p2p", "--sort", "active_time", "--page-size", "100", "--as", "user", "--format", "json"];
    let token: string | undefined;
    for (let page = 0; page < 3; page++) {
      const r = await larkCli(token ? [...args, "--page-token", token] : args, 15_000);
      const d = r?.data ?? r;
      const c = (d?.chats as ListedChat[] | undefined)?.find(c => c.chat_id === chatId);
      if (c) return c.chat_mode === "p2p" ? c : null;
      token = d?.has_more ? d.page_token : undefined;
      if (!token) break;
    }
    return null;
  }).catch(() => null);
}
