import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";
import { hooks } from "./module/hooks.ts";

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { dreamer: true; "memory-reviewer": true; "memory-organizer": true }
}

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { dream: true; "memory-review": true; "memory-organize": true }
}

export const memoryModule: ModuleManifest = {
  id: "memory", label: "记忆",
  description: "长期记忆：记、改、召回、复核、整理和做梦",
  modelTasks: () => [
    { id: "memory-review:memory-reviewer", label: "记忆复核", lane: "P2" },
    { id: "memory-organize:memory-organizer", label: "记忆目录整理", lane: "P3" },
    { id: "dream:dreamer", label: "做梦整理", lane: "P3" },
  ],
  adopts: { roles: ["dreamer"], runKinds: ["dream"], schedules: ["memory-review", "memory-organize", "dream"] },
  roles: [
    { name: "dreamer", file: new URL("./roles/dreamer.md", import.meta.url), group: "memory", upkeep: true },
    { name: "memory-reviewer", file: new URL("./roles/memory-reviewer.md", import.meta.url), group: "memory", upkeep: true },
    { name: "memory-organizer", file: new URL("./roles/memory-organizer.md", import.meta.url), group: "memory", upkeep: true },
  ],
  toolGroups: [
    { id: "memory", capability: "memory.write", label: "记忆", doc: "memory", tools: ["recall", "remember", "supersede", "forget", "review_memories", "list_memory_folders", "organize_memories"] },
  ],
  // 材料标注复核留在核心，其余四个消费者跟着记忆模块。
  consumers: consumers.filter(c => c.id !== "note-review"),
  ...data, ...http, ...hooks,
};
