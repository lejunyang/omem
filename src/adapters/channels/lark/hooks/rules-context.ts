import { extend } from "../../../../kernel/modules/extension-points.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { capturedUser } from "../auth/lark-readers-sync.ts";
import { ownerOpenId } from "../lark-personal.ts";
import { docSourceOf, linkIsDoc } from "../docs/lark-doc-events.ts";
import { chatBots } from "../identity/forward-group.ts";
import { larkMainIds } from "../identity/open-id.ts";
import { recentMeetingEvents } from "../lark-meetings.ts";
import { fromCli, search, waitMessages } from "../messages/rule-context.ts";

extend("lark", "ruleContext", {
  id: "lark", label: "飞书",
  matchesDoc: (app, link, token) => linkIsDoc(app, link, token),
  docSource: docSourceOf,
  // 保留原调用的 CLI 上下文，不像 discussion 那样重新指定登录用户。
  chatBots: (...args) => chatBots(...args),
  hasOwnApp: app => !!larkMainIds(app).appId,
  isOwnApp: (app, externalId) => {
    const { appId } = larkMainIds(app);
    return !!appId && externalId === appId;
  },
  capturedOwnerId: () => ownerOpenId(),
  capturedGuest: async (app, id) => !await capturedUser(app, id),
  recentMeetings: (app, limit) => recentMeetingEvents(app, limit),
  discussion: (app, identity, chatId, topicId, sinceMs) => asLarkUser(app, identity.loginUserId, () => fromCli(app, chatId, topicId, sinceMs)),
  searchAvailable: (app, identity) => asLarkUser(app, identity.loginUserId, async () => !!await ownerOpenId()),
  search: (app, identity, queries, sinceMs, endMs) => asLarkUser(app, identity.loginUserId, () => search(app, queries, sinceMs, endMs)),
  waitMessages: (app, identity, chatId, sinceMs, endMs) => asLarkUser(app, identity.loginUserId, () => waitMessages(app, chatId, sinceMs, endMs)),
});
