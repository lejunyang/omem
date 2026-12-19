import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { "work-state": true }
}

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "work-state": true }
}

// Agent 工作会话、派活看板和设备进展是共用的执行基础，仍由核心提供。
// work 种类仍在 src/app/context-list.ts 登记；人物卡的读取属于 people 种类。
export const workModule: ModuleManifest = {
  id: "work",
  label: "工作近况",
  description: "每晚整理本人的工作近况和人物卡，在对话里带上近况",
  modelTasks: () => [
    { id: "work-state:work-state", label: "工作状态", lane: "P2" },
  ],
  requires: ["wiki"],
  adopts: { schedules: ["work-state"] },
  roles: [{ name: "work-state", file: new URL("./roles/work-state.md", import.meta.url), group: "work", upkeep: true }],
  consumers: consumers.filter(c => c.id === "work-state"),
  // 本模块没有接口。/api/work/ 下是工作页和线的页（lines 模块）和成员的例行推进（核心）：关掉时不整段拦这个前缀。
  routes: { rules: {}, sharedPrefix: true, register() {} },
  ...data,
};
