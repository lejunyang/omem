// N13: stage execution belongs to flows; generic item follow-up and takeover do not.
import { dbAfter } from "../../kernel/db/turn.ts";
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { cap, STAGE_HOLDER, type RouteRule } from "../../kernel/identity/routes/rule.ts";
import { consumers } from "./context/consumers.ts";

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { "flow-reconcile": true }
}
declare module "../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities { "flows.edit": true; "flows.templates": true }
}
declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds {
    "flow-stage": true; "flow-runner": true; "flows-request": true; "flow-reconcile": true; "flow-blocker-check": true; "flow-review": true;
  }
}

const rules: Record<string, RouteRule> = {
  "GET /api/flows": cap("flows.view", "list"),
  "GET /api/flows/board": cap("flows.view", "list"),
  "PUT /api/flows/:id/checks": "owner",
  "DELETE /api/flows/:id/gates/:stage": "self",
  // 哪份流程归谁改在 team/access.ts：归空间的用 flows.edit，通用的用 flows.templates。
  "POST /api/flows/validate": "self",
  "PUT /api/flows/:id": "self",
  "DELETE /api/flows/:id": "self",
  "POST /api/flows/:id/copy": "self",
  "GET /api/flows/:id/source": cap("flows.view", "list"),
  "GET /api/flows/:id/reading": cap("flows.view", "list"),
  // 每段实际花了几个工作日、停住过几件：只有数，不写是哪几件。
  "GET /api/flows/:id/times": cap("flows.view", "list"),
  // 自己答应过哪些流程以后都自动开始，和收回。
  "GET /api/flows/agreed": "self",
  "DELETE /api/flows/agreed/:flow": "self",
  "GET /api/items/:id/flow/receipt": "owner",
  "PUT /api/items/:id/flow/receipt": "owner",
  "GET /api/items/:id/flow/reviewers": cap("flows.view", "item:p.id"),
  "GET /api/items/:id/flow": cap("flows.view", "item:p.id"),
  "POST /api/items/:id/flow/changes/:change": cap("flows.operate", "item:p.id"),
  "POST /api/items/:id/flow": cap("flows.operate", "item:p.id"),
  "DELETE /api/items/:id/flow": cap("flows.operate", "item:p.id"),
  // 自己的事自己改；标了 fixed 的阶段由空间管理者改，他对这件事只有查看（team/steps.ts）。
  "GET /api/items/:id/flow/carriers": cap("flows.view", "item:p.id"),
  "POST /api/items/:id/flow/steps": cap("flows.view", "item:p.id"),
  "POST /api/items/:id/flow/stages/:stage/confirm": STAGE_HOLDER,
  "POST /api/items/:id/flow/stages/:stage/hold": STAGE_HOLDER,
  "POST /api/items/:id/flow/stages/:stage/skip": cap("flows.operate", "item:p.id"),
  "POST /api/items/:id/flow/stages/:stage/done": STAGE_HOLDER,
  "POST /api/items/:id/flow/stages/:stage/reopen": cap("flows.operate", "item:p.id"),
  "POST /api/items/:id/flow/stages/:stage/record": STAGE_HOLDER,
  "POST /api/items/:id/flow/stages/:stage/tests/:test": cap("flows.operate", "item:p.id"),
  "POST /api/items/:id/flow/round": cap("flows.operate", "item:p.id"),
  "POST /api/items/:id/flow/follow": cap("flows.operate", "item:p.id"),
  "POST /api/items/:id/flow/stages/:stage/budget": cap("flows.operate", "item:p.id"),
};

export const flowsModule: ModuleManifest = {
  id: "flows",
  label: "流程",
  description: "流程模板、阶段、关卡和进展核对；关闭后保留已有数据和普通事项",
  modelTasks: roles => [
    { id: "follow", label: "事项有新动静要不要跟进", lane: "P1", onNoJudge: "run" },
    { id: "follow-replay", label: "事项有新动静要不要跟进（回放）", lane: "P3" },
    { id: "step-ask", label: "下一步要不要来问你", lane: "P1", onNoJudge: "skip" },
    { id: "step-ask-replay", label: "下一步要不要来问你（回放）", lane: "P3" },
    { id: "item-follow:item-follow", label: "事项跟进", lane: "P1", onNoJudge: "run" },
    { id: "item-takeover:assistant", label: "流程接手", lane: "P1" },
    { id: "commit-claim:commit-claim", label: "认领代码提交", lane: "P1" },
    { id: "flow-blocker", label: "流程卡点复核", lane: "P1", onNoJudge: "run" },
    { id: "flow-reconcile:flow-reconcile", label: "核对流程进展", lane: "P1", onNoJudge: "run" },
    { id: "flow-done", label: "流程完成判断", lane: "P1", onNoJudge: "run" },
    { id: "flow-when", label: "流程条件判断", lane: "P1", onNoJudge: "run" },
    { id: "flow-review:coach", label: "流程复盘", lane: "P3" },
    ...roles.map(role => ({ id: `flow-stage:${role}`, label: "流程阶段执行", lane: "P1" as const })),
  ],
  requires: ["items"],
  capabilities: {
    "flows.templates": ["global", "改通用流程", "起草和修改未归入特定空间的流程模板，不能改某个空间专用的流程。", { explicitOnly: true }],
    "flows.edit": ["space", "改流程", "新建、改和删归这个空间的流程，去掉事项上团队定死的阶段。通用模板另需“改通用流程”。", { observerDefault: false, legacySpacePermission: "space.manage", denyOnMirror: true }],
  },
  adopts: { roles: ["flow-reconcile"], runKinds: ["flow-stage", "flow-runner", "flow-reconcile", "flow-blocker-check", "flow-review"] },
  roles: [{ name: "flow-reconcile", file: new URL("./roles/flow-reconcile.md", import.meta.url), group: "work" }],
  runKinds: {
    "flow-stage": async ctx => (await import("./engine.ts")).runFlowStage(ctx),
    "flows-request": async ctx => (await import("./requests/tickets.ts")).runRequestWork(ctx),
    "flow-runner": async ctx => (await import("./plugins/runner.ts")).runPluginStage(ctx),
    "flow-reconcile": async ctx => (await import("./reconcile.ts")).runFlowReconcile(ctx),
    "flow-blocker-check": async ctx => (await import("./blocker-review.ts")).runFlowBlockerCheck(ctx),
    "flow-review": async ctx => (await import("./review.ts")).runFlowReview(ctx),
  },
  // 对象状态单独一个定时，不跟着巡检：每种对象按自己的间隔读，间隔最短也就到这里。
  schedules: [{
    id: "object-poll", kind: "object-poll", cron: "3-59/5 * * * *", enabled: true, label: "读外部系统里的对象（需求单、合并请求等）现在到哪了",
    async run(app) {
      if (!(await import("../../kernel/modules/context-state.ts")).consumerActive("flows.engine")) return;
      await (await import("./plugins/objects.ts")).pollObjects(app).catch(e => console.warn("[omem] 读取外部对象失败", e));
      // 替人建的单子：有了分支的、上次断在半路的，接着建。
      await (await import("./requests/tickets.ts")).sweepTickets(app);
      // 单子变了、绑了新群的，机器人当轮去看要不要进。
      await (await import("../../context/items/tracking/groups/join.ts")).joinRound(app).catch(e => console.warn("[omem] 需求群没有看完", e));
      // 外部单子上写着的先后、计划的日期、里程碑到了没有：提醒的事实里带着在等哪一件，所以在它前面。
      await import("../../context/items/tracking/plan/milestones.ts").then(m => m.planRound(app)).catch(e => console.warn("[omem] 先后和里程碑没有看完", e));
      // 每天一遍：最近几件连着把同一处步骤改成一样的，提议模板也这样改。
      await import("./team/template-proposal.ts").then(m => m.reviewTemplates(app)).catch(e => console.warn("[omem] 流程没有复盘完", e));
      // 刚读到的加上过去的时间，各件需求现在有哪些提醒；一句话的标准要问模型，不等它。
      void import("../../context/items/tracking/signals/round.ts").then(m => dbAfter(() => m.signalRound(app))).catch(e => console.warn("[omem] 需求的提醒没有算完", e));
    },
  }],
  askHandlers: ["flow-stage", "flow-auto-start", "flow-plugin-gate", "flow-save", "flow-reconcile-step", "request-accept", "request-acceptance", "request-ticket", "request-flow", "request-tell", "request-finish"],
  // 本地试验仍用 study-trial；与某一轮阶段绑定的旧队列也不能在流程关闭后跑。
  runInputKeys: ["flowStartedAt"],
  consumers: consumers.filter(c => c.id.startsWith("flow-") || c.id === "flows.engine"),
  extends: { flowQuestionCard: [async (...args) => (await import("./stages/dependencies.ts")).flowQuestionCard(...args)], workHeartbeat: [
    { phase: "stage-git", consumer: "flows.engine", async run(app) {
      (await import("./engine.ts")).attachFlows(app);
      await (await import("./signals.ts")).checkStageGitSignals(app);
    } },
    { phase: "stage-reconcile", consumer: "flows.engine", async run(app, at) {
      await (await import("./engine.ts")).flowReminders(app, at);
    } },
  ] },
  routes: {
    legacy: Object.keys(rules).filter(key => key === "GET /api/flows" || key.includes(" /api/items/")),
    rules,
    async register(server, app, who) {
      (await import("./http.ts")).registerFlowRoutes(server, app, who);
    },
  },
};
