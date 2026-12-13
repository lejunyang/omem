import { registerChannelEvents } from "../../kernel/channels/events.ts";
import { dispatchRuleEvents } from "./engine.ts";

registerChannelEvents("rules", (app) => (event, pending) => {
  pending.push(dispatchRuleEvents(app, event.events));
});
