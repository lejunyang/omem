import { emitChannelEvents, registerChannelEvents } from "../../kernel/channels/events.ts";
import { extend } from "../../kernel/modules/extension-points.ts";
import { dispatchRuleEvents, replyCandidates } from "./engine.ts";
import { RULES_MODULE } from "./module/activation.ts";

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { replyCandidates: typeof replyCandidates }
}

// 进群事件只供业务规则用。普通消息还要送给临时唤醒。
extend(RULES_MODULE, "replyCandidates", replyCandidates);
extend(RULES_MODULE, "memberAddedEvents", emitChannelEvents);
registerChannelEvents("rules", (app) => (event, pending) => {
  pending.push(dispatchRuleEvents(app, event.events));
});
