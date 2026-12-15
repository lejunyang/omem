import { z } from "zod";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import type {} from "../../../kernel/peers/peer-commands.ts";

export const hooks: Partial<ModuleManifest> = {
  extends: { peerCommands: [{ commands: {
      "memories-stats": {
        description: "按模型的记忆质量统计",
        schema: z.object({ days: z.number().int().min(1).max(365).default(30) }),
        run: async (app, a) => (await import("../quality.ts")).memoryQualityStats(app, a.days),
      },
      rejections: {
        description: "最近被写入检查拒绝的记忆",
        schema: z.object({ limit: z.number().int().min(1).max(200).default(30) }),
        run: async (app, a) => (await import("../quality.ts")).recentRejections(app, a.limit),
      },
  } }] },
};
