import type { ModuleManifest } from "../../modules/manifest.ts";

declare module "../../agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "actions-execute": true }
}

export const cardActionsModule: ModuleManifest = {
  id: "actions", label: "卡片操作", description: "核对提醒和决策选项里的操作，按确认时列出的参数执行一次。",
  runKinds: { "actions-execute": async ctx => (await import("./execute.ts")).executeCard(ctx) },
};
