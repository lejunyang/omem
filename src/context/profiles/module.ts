import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { hooks } from "./module/hooks.ts";
import { http } from "./module/http.ts";
import { owned } from "./module/owned.ts";

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "profile-review": true; "role-merge": true }
}

export const profilesModule: ModuleManifest = {
  id: "profiles",
  label: "档案复盘",
  description: "按最近的运行和本人的纠正复盘 Agent 档案和内置角色、统计用量；关掉后档案和内置角色照常加载",
  modelTasks: () => [
    { id: "profile-review:coach", label: "档案复盘", lane: "P3" },
    { id: "role-merge", label: "合并角色说明", lane: "P0" },
  ],
  adopts: { runKinds: ["profile-review", "role-merge"] },
  consumers,
  ...data, ...http, ...hooks, ...owned,
};
