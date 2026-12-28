import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { recoveredSituationReplyAllowed } from "./state.ts";
import { consumers } from "./consumers.ts";

// The runtime keeps the existing ask, first-look and item-settle kinds. The keys mark only
// work created by this module. Existing round history and the explicit end action stay readable.
declare module "../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities { "situations.start": true }
}
const start = "POST /api/listen/:id/start";
export const situationsModule: ModuleManifest = {
  id: "situations",
  requires: ["rules", "intake"],
  label: "持续跟进",
  capabilities: {
    "situations.start": ["space", "启动持续跟进", "在这个空间手动启动自己已启用的跟进模板。修改模板另需规则权限。", { explicitOnly: true, denyOnMirror: true }],
  },
  description: "持续跟进的开始、会话认领、观察、升级和学习；不影响历史记录及手动结束",
  modelTasks: () => [
    { id: "situation", label: "持续跟进归属", lane: "P1", onNoJudge: "skip" },
    { id: "situation-awareness", label: "持续跟进进展", lane: "P1", onNoJudge: "run" },
    { id: "situation-recheck", label: "访客答过后有没有新的关键信息", lane: "P1", onNoJudge: "run" },
    { id: "situation-teaching", label: "持续跟进提议", lane: "P1", onNoJudge: "run" },
  ],
  consumers,
  askHandlers: ["situation-enable", "situation-teach", "situation-teach-edit"],
  runInputKeys: ["situation", "situationTeaching", "situationTeam"],
  recoveredReplyAllowed: recoveredSituationReplyAllowed,
  routes: {
    sharedPrefix: true,
    legacy: [start],
    rules: { [start]: "self", "POST /api/situations/instances/:id/restore-owner-relay": "owner" },
    async register(server, app, who) {
      (await import("./http.ts")).registerSituationStartRoute(server, app, who);
    },
  },
};
