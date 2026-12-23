// 团队跟踪模块（docs/v2/loops/team-tracking.md）：团队空间订阅外部系统的单子、看板分列、外部负责人对应到成员、总览、需求上的提醒（signals/）。
// 只读：不建单、不回写；只在读不到时告诉设置来源的人。对象本身由流程模块读（loops/flows/plugins/），这里给出它用谁的登录（./login.ts）。
// 关掉时团队订阅不再同步，它带来的对象也不再读；事项、对应关系和设置都留着，个人的事项同步照常。
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { cap, s, type RouteRule } from "../../../kernel/identity/routes/rule.ts";
import { consumers } from "./consumers.ts";
import { normalizeTracking } from "./schema.ts";

declare module "../../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities { "tracking.manage": true }
}

const MANAGE = cap("tracking.manage", "p.space");
const rules: Record<string, RouteRule> = {
  // 设了来源的空间，只列他进得去的；“-”不会是空间的编号。
  "GET /api/tracking/-/spaces": "self",
  "GET /api/tracking/:space": MANAGE,
  "PUT /api/tracking/:space": MANAGE,
  "GET /api/tracking/:space/chats": MANAGE,
  "PUT /api/tracking/:space/sources": MANAGE,
  "POST /api/tracking/:space/sources/:id/pull": MANAGE,
  // 进得去这个空间就能打开；没有“看事项”的只看到团队订阅来的单子本身（overview.ts）。
  "GET /api/tracking/:space/overview": s("space.read", "p.space"),
  // 需求上的提醒：看得到就能说它不对，看不看得到在 overview.ts 里定。
  "GET /api/tracking/-/items/:id/signals": cap("items.view", "item:p.id"),
  "POST /api/tracking/:space/signals/dispute": s("space.read", "p.space"),
  "POST /api/tracking/:space/standards/try": MANAGE,
};

export const trackingModule: ModuleManifest = {
  id: "tracking",
  label: "团队跟踪",
  description: "团队空间订阅需求系统、发布系统里的单子，按团队分的列看现在到哪；关掉后不再同步和读取，已有的事项留着",
  requires: ["items"],
  capabilities: {
    "tracking.manage": ["space", "管理团队跟踪", "设置这个空间订阅哪些外部单子、用谁的登录读、看板分几列、外部账号是哪位成员、什么情况给提醒", { observerDefault: false, legacySpacePermission: "space.manage", denyOnMirror: true }],
  },
  spaceSettings: { normalize: normalizeTracking },
  // 一句话写的提醒标准（signals/judge.ts）；没有决策模型时不判，照旧显示别的。
  modelTasks: () => [
    { id: "tracking-signals", label: "需求的提醒标准", lane: "P2", onNoJudge: "skip" },
    { id: "tracking-signals-replay", label: "试一条提醒标准", lane: "P0", replayOf: "tracking-signals" },
  ],
  consumers,
  routes: {
    rules,
    async register(server, app, who) {
      (await import("./http.ts")).registerTrackingRoutes(server, app, who);
    },
  },
};
