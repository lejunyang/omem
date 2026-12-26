import { dbTurn, dbAfter } from "../../core/db.ts";
import { emitChannelEvents, registerChannelEvents } from "../../kernel/channels/events.ts";
import { extend } from "../../kernel/modules/extension-points.ts";
import { dispatchOwnRules, dispatchRuleEvents, replyCandidates } from "./engine.ts";
import { RULES_MODULE } from "./module/activation.ts";

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { replyCandidates: typeof replyCandidates }
}

// 进群事件只供业务规则用。普通消息还要送给临时唤醒。
extend(RULES_MODULE, "replyCandidates", replyCandidates);
extend(RULES_MODULE, "memberAddedEvents", emitChannelEvents);
registerChannelEvents("rules", (app) => (event, pending) => {
  const shared = dbTurn(() => dispatchRuleEvents(app, event.events));
  pending.push(shared);
  // 每个人自己的规则等共用的看完再看，采集和机器人不等它们。
  void shared.catch(() => {}).then(() => dbAfter(() => dispatchOwnRules(app, event.events)));
});
