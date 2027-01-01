import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { codingRouteRules } from "./http/rules.ts";
import { consumers } from "./consumers.ts";

const roles = ["req-splitter", "business-analyst", "coding-environment", "coder", "reviewer", "review-lead", "review-business", "review-arch", "review-history", "review-simplify", "review-style", "coding-tour"] as const;
type CodingRole = (typeof roles)[number];

declare module "../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities {
    "coding.repositories": true;
    "coding.branches.edit": true;
    "coding.apply": true;
    "coding.commit": true;
    "coding.push": true;
    "coding.merge": true;
    "coding.rewrite": true;
  }
}

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles extends Record<CodingRole, true> {}
}
declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { code: true; "coding-check": true; review: true; "req-split": true; "coding-tour": true; "coding-trial": true }
}

export const codingModule: ModuleManifest = {
  id: "coding",
  label: "编码与评审",
  capabilities: {
    "coding.branches.edit": ["space", "管理交办分支", "在自己交办的仓库上改分支名、检出或压缩。改写历史另需授权。", { explicitOnly: true, denyOnMirror: true }],
    "coding.apply": ["space", "应用交办改动", "确认自己的编码交办，将补丁应用到独立工作区。推送或合入另行授权。", { explicitOnly: true, denyOnMirror: true }],
    "coding.commit": ["space", "提交代码", "提交自己交办工作区中已检查的暂存修改。", { explicitOnly: true, denyOnMirror: true }],
    "coding.push": ["space", "推送代码", "把自己交办的提交推到登记的远端，实际登录要有授权。", { explicitOnly: true, denyOnMirror: true }],
    "coding.merge": ["space", "合入本地分支", "把自己的交办成果合入没有远端的仓库的目标分支。", { explicitOnly: true, denyOnMirror: true }],
    "coding.rewrite": ["space", "改写交办历史", "配合分支管理或推送权限压缩提交、覆盖远端，执行前要确认。", { explicitOnly: true, denyOnMirror: true }],
    "coding.repositories": ["global", "接入代码仓库", "在自己管理的空间关联仓库。新建空间另需新建空间权限，本机目录另需全局交办编码权限。使用机器账号要由持有人批准。", { explicitOnly: true }],
  },
  description: "编码交办、需求拆分、评审、工作区和 CI；关闭后保留历史、材料和需求读取",
  modelTasks: () => [
    { id: "req-split:req-splitter", label: "需求拆分", lane: "P0" },
    { id: "coding-tour:coding-tour", label: "代码导读", lane: "P0" },
    ...["code", "review", "coding-check"].map(kind => ({ id: `${kind}:coding-environment`, label: "仓库环境识别", lane: "P0" as const })),
    { id: "code:business-analyst", label: "编码需求预判", lane: "P0" },
    { id: "code:coder", label: "交办编码", lane: "P0" },
    { id: "agent:coder", label: "并行编码", lane: "P0" },
    ...["code", "review", "agent"].flatMap(kind => roles.filter(role => role.startsWith("review")).map(role => ({
      id: `${kind}:${role}`, label: kind === "agent" ? "编码复看" : "编码评审", lane: "P0" as const,
    }))),
  ],
  adopts: { roles, runKinds: ["code", "review", "req-split"], schedules: ["review-thread-sync"] },
  roles: roles.map(name => ({ name, file: new URL(`./roles/${name}.md`, import.meta.url), group: "code", upkeep: name === "req-splitter" })),
  toolGroups: [
    { id: "code-environment", label: "编码环境与检查", capability: "code.delegate", doc: "code", tools: ["code_environment"] },
    { id: "code-toolchain", label: "项目工具与依赖", capability: "code.delegate", doc: "code", tools: ["submit_environment", "request_install"] },
    { id: "code-tour", label: "代码导读交结果", capability: "code.delegate", doc: "code", tools: ["submit_tour"] },
  ],
  toolMarks: { startsCode: ["code_environment"], handIn: ["submit_environment", "request_install", "submit_tour"] },
  runKinds: {
    "coding-check": async ctx => (await import("./checks/recheck.ts")).runRecheck(ctx),
    code: async ctx => (await import("./code.ts")).runCodeTask(ctx),
    review: async ctx => (await import("./review/review-chain.ts")).runCodeReview(ctx),
    "req-split": async ctx => (await import("./tasks/req-split.ts")).runReqSplit(ctx),
    "coding-tour": async ctx => (await import("./tour/tour.ts")).runTour(ctx),
    "coding-trial": async ctx => (await import("./tour/trial.ts")).runTrial(ctx),
  },
  schedules: [{
    id: "review-thread-sync", kind: "review-thread-sync", cron: "4-59/5 * * * *",
    enabled: true, label: "读回平台上的评审讨论",
    async run(app) {
      try { await (await import("./review/review-sync.ts")).refreshThreads(app); }
      catch (e) { console.warn("[omem] 讨论同步失败", e); }
    },
  }, {
    id: "code-tour-auto", kind: "code-tour-auto", cron: "2-59/10 * * * *",
    enabled: true, label: "大改动评审完自动写代码导读",
    async run(app) { await (await import("./tour/auto.ts")).writeDueTours(app); },
  }],
  // 旧并行编码助手和第二意见都是通用 agent 运行，分别靠这两个专用输入恢复。
  runInputKeys: ["helperOf", "secondLookOf"],
  askHandlers: [
    "coding-install", "code-question", "code-stop-retry", "code-ci", "code-sync", "work-deliver", "code-task",
    "review-plan", "review-retry", "review-done", "review-escalation", "review-publish", "review-resolve",
  ],
  consumers,
  extends: {
    previewPreparation: [async (app, root, space, folder) => (await import("./environment/prepare.ts")).previewPreparation(app, root, space, folder)],
    runBlocker: [async (app, job) => {
      if (!["code", "review", "coding-check"].includes(job.kind)) return;
      return (await import("./environment/approvals.ts")).installationBlocker(app, job);
    }],
    worktreeTools: [async (app, id, user, trees) => (await import("./environment/bindings.ts")).selectedTools(app, id, user, trees)],
  },
  routes: {
    rules: codingRouteRules, legacy: Object.keys(codingRouteRules),
    async register(server, app) {
      (await import("./http/environment.ts")).registerEnvironmentRoutes(server, app);
      (await import("./http/delegations.ts")).registerDelegationActions(server, app);
      (await import("./http/repositories.ts")).registerRepositoryActions(server, app);
    },
  },
};
