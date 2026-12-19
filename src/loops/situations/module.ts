import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { recoveredSituationReplyAllowed } from "./state.ts";
import { consumers } from "./consumers.ts";

// The runtime keeps the existing ask, first-look and item-settle kinds. The two keys mark only
// work created by this module. Existing round history and the explicit end action stay readable.
const start = "POST /api/listen/:id/start";
const observe = "POST /api/situation-instances/:id/metric-observation";
export const situationsModule: ModuleManifest = {
  id: "situations",
  requires: ["rules", "intake"],
  label: "持续跟进",
  description: "持续跟进的开始、会话认领、观察、升级和学习；不影响历史记录及手动结束",
  consumers,
  askHandlers: ["situation-enable", "situation-teach", "situation-teach-edit"],
  runInputKeys: ["situation", "situationTeaching"],
  recoveredReplyAllowed: recoveredSituationReplyAllowed,
  routes: {
    sharedPrefix: true,
    legacy: [start, observe],
    rules: { [start]: "owner", [observe]: "owner" },
    async register(server, app, who) {
      (await import("./http.ts")).registerSituationStartRoute(server, app, who);
    },
  },
};
