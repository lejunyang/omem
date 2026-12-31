// 团队跟踪模块（docs/v2/loops/team-tracking.md）：团队空间订阅外部系统的单子、看板分列、外部负责人对应到成员、总览、需求上的提醒（signals/）、
// 机器人自动进需求群（groups/，默认关）、往群里推送和推进（push/，默认全关，每条先给人看）、推送提醒定级有没有用的复盘（effects/）、大需求的先后和里程碑（plan/）、拆分（breakdown/）。对外部系统只读：不建单、不回写；只在读不到时告诉设置来源的人。对象本身由流程模块读（loops/flows/plugins/），这里给出它用谁的登录（./login.ts）。
// 关掉时团队订阅不再同步，它带来的对象也不再读；事项、对应关系和设置都留着，个人的事项同步照常。
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { cap, s, type RouteRule } from "../../../kernel/identity/routes/rule.ts";
import type {} from "../../../kernel/channels/bot-invites.ts";
import { consumers } from "./consumers.ts";
import { normalizeTracking } from "./schema.ts";

declare module "../../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities { "tracking.manage": true }
}

const MANAGE = cap("tracking.manage", "p.space");
const rules: Record<string, RouteRule> = {
  // 设了来源的空间，只列他进得去的；“-”不会是空间的编号。
  "GET /api/tracking/-/spaces": "self",
  // 一件需求的群、机器人进去没有；没有群时由机器人建一个。
  "GET /api/tracking/-/items/:id/groups": cap("items.view", "item:p.id"),
  "POST /api/tracking/-/items/:id/groups": cap("items.edit", "item:p.id"),
  "GET /api/tracking/:space": MANAGE,
  "PUT /api/tracking/:space": MANAGE,
  "GET /api/tracking/:space/chats": MANAGE,
  // 往群里发的：在等人看的、发过的、没处找人的（push/）；改由这台设备发、某一种改回先确认。
  "GET /api/tracking/:space/posts": MANAGE,
  "POST /api/tracking/:space/posts/here": MANAGE,
  "POST /api/tracking/:space/posts/confirm": MANAGE,
  // 效果（effects/）：数给管的人看，打不开的事项只有数没有标题。
  "GET /api/tracking/:space/effects": MANAGE,
  "GET /api/tracking/:space/request-trial": MANAGE,
  "PUT /api/tracking/:space/request-trial": MANAGE,
  "PUT /api/tracking/:space/sources": MANAGE,
  "POST /api/tracking/:space/sources/:id/pull": MANAGE,
  // 进得去这个空间就能打开；没有“看别人的事项”的只看到团队订阅来的单子本身（overview.ts）。
  "GET /api/tracking/:space/overview": s("space.read", "p.space"),
  // 需求上的提醒：看得到就能说它不对，看不看得到在 overview.ts 里定。
  "GET /api/tracking/-/items/:id/signals": cap("items.view", "item:p.id"),
  "POST /api/tracking/:space/signals/dispute": s("space.read", "p.space"),
  "POST /api/tracking/:space/standards/try": MANAGE,
  "GET /api/tracking/items/:id/tier": cap("items.view", "item:p.id"),
  "PUT /api/tracking/items/:id/tier": cap("items.edit", "item:p.id"),
  "POST /api/tracking/items/:id/tier/grade": cap("items.edit", "item:p.id"),
  // 大需求（plan/、breakdown/）：打得开这条线就看得到计划，看得到哪几件在 plan/view.ts 里定；改的人是线的主人和代理负责人，成员只能写自己那件在等谁。
  "GET /api/tracking/-/lines/:id/plan": cap("work.view", "list"),
  "POST /api/tracking/-/lines/:id/milestones": cap("work.view", "list"),
  "PUT /api/tracking/-/lines/:id/milestones/:milestone": cap("work.view", "list"),
  "DELETE /api/tracking/-/lines/:id/milestones/:milestone": cap("work.view", "list"),
  "POST /api/tracking/-/lines/:id/waits": cap("work.view", "list"),
  "DELETE /api/tracking/-/lines/:id/waits/:item/:other": cap("work.view", "list"),
  "POST /api/tracking/-/lines/:id/breakdown": cap("work.view", "list"),
  "POST /api/tracking/-/lines/:id/fold": cap("work.view", "list"),
  "POST /api/tracking/-/items/:id/upgrade": cap("items.edit", "item:p.id"),
  "POST /api/tracking/-/items/:id/unfold": cap("items.edit", "item:p.id"),
};

export const trackingModule: ModuleManifest = {
  id: "tracking",
  label: "团队跟踪",
  description: "团队空间订阅需求系统、发布系统里的单子，按团队分的列看现在到哪；关掉后不再同步和读取，已有的事项留着",
  requires: ["items"],
  capabilities: {
    "tracking.manage": ["space", "管理团队跟踪", "设置这个空间跟踪哪些外部单子、用谁的登录读、看板怎么分列、外部账号对应哪位成员、什么时候提醒、机器人进不进需求群、往群里推什么。", { observerDefault: false, legacySpacePermission: "space.manage", denyOnMirror: true }],
  },
  spaceSettings: { normalize: normalizeTracking },
  // 等群管理员批准的、请了人还没答的群，机器人一进去就接着办（groups/join.ts）。
  extends: { botJoined: [async (app, channel, chatId, by) => {
    const [{ botArrived }, { CHANNEL }] = await Promise.all([import("./groups/join.ts"), import("./report-chats.ts")]);
    if (channel === CHANNEL) await botArrived(app, chatId, by);
  }] },
  // 请人拉机器人、有外部人员先问本人、能不能用本人的身份（groups/asks.ts）；要发到群里的每一条、以后要不要直接发（push/confirm.ts、push/direct.ts）。
  // 拆完大需求以后告诉各人分到了哪几件（breakdown/assign.ts）。
  askHandlers: ["tracking-pull", "tracking-external", "tracking-as-owner", "tracking-posts", "tracking-direct", "breakdown-assign"],
  // 读需求、交拆分表的运行（breakdown/start.ts）。
  runInputKeys: ["lineBreakdown"],
  // 比读外部单子和算提醒的那一轮（object-poll）晚一分钟，拿到的是刚算好的。
  schedules: [{
    id: "tracking-push", kind: "tracking-push", cron: "4-59/5 * * * *", enabled: true, label: "团队跟踪往群里发的整体状态、重要变化和推进：到了时间或有变化就拟好，先给人看再发（没有空间打开时什么都不做）；每个工作日另外看一遍推送、提醒和定级有没有用，同样的情况连着出现才提议改设置",
    async run(app) {
      await (await import("./push/round.ts")).pushRound(app);
      await (await import("./effects/propose.ts")).reviewEffects(app);
    },
  }],
  consumers,
  modelTasks: () => [
    { id: "request-tier", label: "需求定级", lane: "P1", onNoJudge: "hold" },
    // 一句话写的提醒标准（signals/judge.ts）；没有决策模型时不判，照旧显示别的。
    { id: "tracking-signals", label: "需求的提醒标准", lane: "P2", onNoJudge: "skip" },
    { id: "tracking-status", label: "整体状态的说明", lane: "P2" },
    { id: "tracking-nudge", label: "推进的来龙去脉", lane: "P2" },
    { id: "tracking-signals-replay", label: "试一条提醒标准", lane: "P0", replayOf: "tracking-signals" },
  ],
  routes: {
    rules,
    async register(server, app, who) {
      (await import("./http.ts")).registerTrackingRoutes(server, app, who);
    },
  },
};
