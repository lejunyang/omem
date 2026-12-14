import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import type {} from "../../../../loops/situations/channel-points.ts";
import { requireHostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { larkUser } from "../bot/lark-bots.ts";
import { one } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { withBot } from "../bot-context.ts";
import { botAddFailure, larkClientFor } from "../messages/lark-send.ts";
import { resolveMention } from "../identity/lark-people.ts";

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
  resolvePeople: async (app, people, chatId) => withBot("main", async () => Promise.all(people.map(async who => {
    const p = await resolveMention(app, who, chatId);
    if ("all" in p || p.bot) throw new HttpError(400, "升级场景需要具体的真人");
    const known = one<{ user_id: string | null; bot_open_id: string | null; cli_open_id: string | null }>(app.db, "select user_id,bot_open_id,cli_open_id from lark_people where user_id=? or bot_open_id=? limit 1", p.userId, p.userId);
    return { id: p.userId, name: p.name, ids: [...new Set([p.userId, known?.user_id, known?.bot_open_id, known?.cli_open_id].filter((id): id is string => !!id))] };
  }))),
  invitePeople: async function* (chatId, targets) {
    for (const type of ["open_id", "user_id"] as const) {
      const ids = targets.filter(p => p.id.startsWith("ou_") === (type === "open_id")).map(p => p.id);
      if (!ids.length) continue;
      const r = await larkClientFor("main").im.chatMembers.create({ path: { chat_id: chatId }, params: { member_id_type: type, succeed_type: 1 }, data: { id_list: ids } })
        .catch((error: unknown) => { throw new Error(botAddFailure(error)); });
      yield { code: r.code, msg: r.msg, invalidIds: r.data?.invalid_id_list, notExistedIds: r.data?.not_existed_id_list };
    }
  },
});
