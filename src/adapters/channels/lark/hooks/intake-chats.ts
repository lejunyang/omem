import { larkConfig } from "../module/config.ts";
import { registerWatchChannel } from "../../../../loops/intake/channel-points.ts";
import { requireHostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { groupName, prefilterBatch, seedContext, watchChat, unwatchChat } from "../messages/lark-watch.ts";
import { captureChatNow } from "../lark-personal.ts";
import { all } from "../../../../core/db.ts";
import { larkClientFor } from "../messages/lark-send.ts";

registerWatchChannel("lark", {
  id: "lark",
  label: "飞书",
  async watch(app, userId, chatId, options) {
    await requireHostAccount(app, userId);
    return watchChat(app, chatId, options);
  },
  async unwatch(app, userId, idOrChat) {
    await requireHostAccount(app, userId);
    return unwatchChat(app, idOrChat);
  },
  groupName: (app, chatId) => groupName(app, chatId),
  seedContext: (app, context) => seedContext(app, context),
  defaultPrefilter: (app) => larkConfig(app).watchPrefilter !== false,
  prefilter: prefilterBatch,
  async captureNow(app, userId, chatId, name) {
    await requireHostAccount(app, userId);
    return captureChatNow(app, chatId, name);
  },
  capturedGroups: (app) => all<{ id: string; name: string }>(app.db, "select chat_id id, name from lark_cursors where kind in ('group','topic','') and muted = 0 order by last_time desc limit 500"),
  async botInGroup(_app, chatId) {
    const m = (await larkClientFor("main").request({ method: "GET", url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat` })) as { code?: number; data?: { is_in_chat?: boolean } };
    return !m?.code && m?.data?.is_in_chat === true;
  },
});
