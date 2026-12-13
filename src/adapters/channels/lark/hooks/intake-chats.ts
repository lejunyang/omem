import { registerWatchChannel } from "../../../../loops/intake/channel-points.ts";
import { requireHostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { groupName, seedContext, watchChat, unwatchChat } from "../messages/lark-watch.ts";
import { captureChatNow } from "../lark-personal.ts";

registerWatchChannel("lark", {
  id: "lark",
  label: "飞书",
  watch(app, userId, chatId, options) {
    requireHostAccount(app, userId);
    return watchChat(app, chatId, options);
  },
  unwatch(app, userId, idOrChat) {
    requireHostAccount(app, userId);
    return unwatchChat(app, idOrChat);
  },
  groupName: (app, chatId) => groupName(app, chatId),
  seedContext: (app, context) => seedContext(app, context),
  captureNow(app, userId, chatId, name) {
    requireHostAccount(app, userId);
    return captureChatNow(app, chatId, name);
  },
});
