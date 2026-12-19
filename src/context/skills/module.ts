import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";
import { start } from "./module/start.ts";

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { "skill-organizer": true }
}

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "skill-organize": true }
}

export const skillsModule: ModuleManifest = {
  id: "skills",
  label: "技能",
  description: "技能目录、个人技能、分组整理、收取 Agent 自带的技能和晋升提示；关掉后角色照常启动",
  modelTasks: () => [
    { id: "skill-organize:skill-organizer", label: "技能目录整理", lane: "P3" },
  ],
  adopts: { roles: ["skill-organizer"], runKinds: ["skill-organize"] },
  roles: [
    { name: "skill-organizer", file: new URL("./roles/skill-organizer.md", import.meta.url), group: "memory", upkeep: true },
  ],
  consumers,
  ...data, ...http, ...start,
};
