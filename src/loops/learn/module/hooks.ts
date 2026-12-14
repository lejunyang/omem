import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import type {} from "../../../kernel/agent/jobs/periodic.ts";
import { bound } from "./bound.ts";

export const hooks: Partial<ModuleManifest> = {
  extends: {
    studySummary: [(app, userId) => {
      if (!bound.studySummary) throw new Error("学习模块的实现还没加载（src/app/module-code.ts）");
      return bound.studySummary(app, userId);
    }],
  },
};
