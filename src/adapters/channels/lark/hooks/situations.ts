import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import { larkUser } from "../bot/lark-bots.ts";

extend("lark", "guestIdentity", {
  channel: "lark",
  userOf: (app, senderId, bot) => larkUser(app, { open_id: senderId }, bot),
});
