import "./card-actions.ts";
// What the tool path asks of Feishu (kernel/tools/channel-points.ts): the identity of a call, a rule's `lark:` approver,
// the call run as that person, the reconcile draft posted by the bot, and whether an ingest's chats are its person's.
import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/tools/channel-points.ts";
import { larkToolIdentity, larkRuleApprover, runWithLarkIdentity } from "../tools/identity.ts";
import { larkPost } from "../tools/sending.ts";
import { notOwnersChats } from "../tools/maintenance.ts";

extend("lark", "toolIdentities", {
  channel: "lark",
  identityOf: larkToolIdentity,
  approver: larkRuleApprover,
  run: runWithLarkIdentity,
});

extend("lark", "toolPosts", {
  channel: "lark",
  text: (ctx, chat, text) => larkPost({ ...ctx, larkChats: [chat], larkDraft: false }, { chat_id: chat }, { text }),
});

extend("lark", "ownersChats", notOwnersChats);
