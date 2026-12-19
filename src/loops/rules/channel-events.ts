import { emitChannelEvents, registerChannelEvents } from "../../kernel/channels/events.ts";
import { extend } from "../../kernel/modules/extension-points.ts";
import { dispatchRuleEvents } from "./engine.ts";
import { RULES_MODULE } from "./module/activation.ts";

// 进群事件只供业务规则用。普通消息还要送给临时唤醒。
extend(RULES_MODULE, "memberAddedEvents", emitChannelEvents);
registerChannelEvents("rules", (app) => (event, pending) => {
  pending.push(dispatchRuleEvents(app, event.events));
});
