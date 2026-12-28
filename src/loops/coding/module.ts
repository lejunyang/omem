import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { codingRouteRules } from "./http/rules.ts";
import { consumers } from "./consumers.ts";

const roles = ["req-splitter", "business-analyst", "coding-environment", "coder", "reviewer", "review-lead", "review-business", "review-arch", "review-history", "review-simplify", "review-style"] as const;
type CodingRole = (typeof roles)[number];

declare module "../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities { "coding.repositories": true }
}

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles extends Record<CodingRole, true> {}
}
declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { code: true; "coding-check": true; review: true; "req-split": true }
}

export const codingModule: ModuleManifest = {
  id: "coding",
  label: "编码与评审",
  capabilities: {
    "coding.repositories": ["global", "接入代码仓库", "在自己管理的空间关联仓库。新建空间另需新建空间权限，本机目录另需全局交办编码权限。使用机器账号要由持有人批准。", { explicitOnly: true }],
  },
  description: "编码交办、需求拆分、评审、工作区和 CI；关闭后保留历史、材料和需求读取",
  modelTasks: () => [
    { id: "req-split:req-splitter", label: "需求拆分", lane: "P0" },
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
  ],
  toolMarks: { startsCode: ["code_environment"], handIn: ["submit_environment", "request_install"] },
  runKinds: {
    "coding-check": async ctx => (await import("./checks/recheck.ts")).runRecheck(ctx),
    code: async ctx => (await import("./code.ts")).runCodeTask(ctx),
    review: async ctx => (await import("./review/review-chain.ts")).runCodeReview(ctx),
    "req-split": async ctx => (await import("./tasks/req-split.ts")).runReqSplit(ctx),
  },
  schedules: [{
    id: "review-thread-sync", kind: "review-thread-sync", cron: "4-59/5 * * * *",
    enabled: true, label: "读回平台上的评审讨论",
    async run(app) {
      try { await (await import("./review/review-sync.ts")).refreshThreads(app); }
      catch (e) { console.warn("[omem] 讨论同步失败", e); }
    },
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
