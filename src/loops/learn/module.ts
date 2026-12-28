import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";
import { hooks } from "./module/hooks.ts";

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { tutor: true }
}

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { tutor: true; "learn-feed": true }
}

export const learnModule: ModuleManifest = {
  id: "learn",
  label: "学习",
  description: "学习目标、每日出卡和间隔重复的复习卡片",
  modelTasks: () => [
    { id: "tutor:tutor", label: "手动制作复习卡", lane: "P0" },
    { id: "learn-feed:tutor", label: "学习补卡", lane: "P3" },
  ],
  adopts: { roles: ["tutor"], runKinds: ["tutor", "learn-feed"], schedules: ["learn"] },
  roles: [{ name: "tutor", file: new URL("./roles/tutor.md", import.meta.url), group: "wiki", upkeep: true }],
  toolGroups: [
    { id: "learning", capability: "ask.send", label: "学习", doc: "learning", tools: ["create_card", "set_learning_goal", "learning_progress"], names: true },
  ],
  consumers,
  ...data, ...http, ...hooks,
};
