import type { App } from "../../../../core/app.ts";
import { registerPermissionCheck, registerRuleAction, type RuleChannelIdentity } from "../../../../loops/rules/channel-points.ts";
import { requireHostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { forwardGroup } from "../identity/forward-group.ts";
import { inviteOwnBot } from "../identity/lark-invite.ts";
import { larkRulePermissions } from "../identity/rule-permissions.ts";
import { captureChatNow } from "../lark-personal.ts";
import { watchChat } from "../messages/lark-watch.ts";

/** 现有规则入口只为本机账号执行；个人登录和会议确认也都属于这个账号。 */
async function asRuleAccount<T>(app: App, identity: RuleChannelIdentity, fn: () => T | Promise<T>): Promise<T> {
  await requireHostAccount(app, identity.userId);
  await requireHostAccount(app, identity.loginUserId);
  await requireHostAccount(app, identity.decisionUserId);
  return asLarkUser(app, identity.loginUserId, fn);
}

registerRuleAction("lark", {
  id: "lark", label: "飞书", type: "invite-bot",
  execute: (app, identity, chatId) => asRuleAccount(app, identity, () => inviteOwnBot(app, chatId)),
});

registerRuleAction("lark", {
  id: "lark", label: "飞书", type: "capture",
  execute: (app, identity, chatId, name) => asRuleAccount(app, identity, () => captureChatNow(app, chatId, name)),
});

registerRuleAction("lark", {
  id: "lark", label: "飞书", type: "meeting-bot",
  execute: (app, identity, request, event) => asRuleAccount(app, identity, async () => {
    const { meetingAction } = await import("../lark-meetings.ts");
    return meetingAction(app, request, event);
  }),
});

registerRuleAction("lark", {
  id: "lark", label: "飞书", type: "forward",
  execute: (app, identity, label, target, person) => asRuleAccount(app, identity, () => forwardGroup(app, label, target, person)),
});

// Reads Feishu as whoever calls now, as before the move: the rules page with lark-cli's own login,
// save_rule with its tool call's identity (a member's own run reads with the member's connection).
// Switching to `identity.loginUserId` here would hand a member the owner's scopes and login link.
registerPermissionCheck("lark", {
  id: "lark", label: "飞书",
  check: (app, _identity, rule) => larkRulePermissions(app, rule),
});

registerRuleAction("lark", {
  id: "lark", label: "飞书", type: "watch",
  execute: (app, identity, chatId, options) => asRuleAccount(app, identity, async () => {
    await watchChat(app, chatId, options);
  }),
});
