import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

export const data: Partial<ModuleManifest> = {
  pull: {
    after: { metrics: "listen_problems", metric_points: "metrics" },
    tables: [
      { name: "metrics", key: ["id"], newer: "updated_at" },
      { name: "metric_points", key: ["metric_id", "at", "dims"], newer: "created_at" },
    ],
  },
};
