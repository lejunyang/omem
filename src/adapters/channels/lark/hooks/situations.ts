import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import type {} from "../../../../loops/situations/channel-points.ts";
import { requireHostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { larkUser } from "../bot/lark-bots.ts";

extend("lark", "guestIdentity", {
  channel: "lark",
  userOf: (app, senderId, bot) => larkUser(app, { open_id: senderId }, bot),
});

// Binding a situation's group reads it through lark-cli with the login the call runs under; only the host's own account gets here.
extend("lark", "situationChats", {
  channel: "lark",
  readChat: async (app, userId, chatId) => {
    requireHostAccount(app, userId);
    const { readChat } = await import("../identity/lark-invite.ts");
    return readChat(chatId, true);
  },
});
