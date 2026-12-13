import { registerRuleContext } from "../../../../loops/rules/channel-points.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { ownerOpenId } from "../lark-personal.ts";
import { fromCli, search, waitMessages } from "../messages/rule-context.ts";

registerRuleContext("lark", {
  id: "lark", label: "飞书",
  discussion: (app, identity, chatId, topicId, sinceMs) => asLarkUser(app, identity.loginUserId, () => fromCli(app, chatId, topicId, sinceMs)),
  searchAvailable: (app, identity) => asLarkUser(app, identity.loginUserId, async () => !!await ownerOpenId()),
  search: (app, identity, queries, sinceMs, endMs) => asLarkUser(app, identity.loginUserId, () => search(app, queries, sinceMs, endMs)),
  waitMessages: (app, identity, chatId, sinceMs, endMs) => asLarkUser(app, identity.loginUserId, () => waitMessages(app, chatId, sinceMs, endMs)),
});
