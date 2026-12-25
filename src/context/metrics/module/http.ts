import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { cap, type RouteRule } from "../../../kernel/identity/routes/rule.ts";

// Readable spaces only. The write handlers check write access to the metric's space.
const rules: Record<string, RouteRule> = {
  "GET /api/metrics": cap("metrics.view", "list"),
  "GET /api/metrics/providers": cap("metrics.view", "list"),
  "GET /api/metrics/scripts": cap("metrics.view", "list"),
  "GET /api/metrics/files": cap("metrics.view", "list"),
  "GET /api/metrics/:id": cap("metrics.view", "metric:p.id"),
  "GET /api/metrics/:id/trial": cap("metrics.view", "metric:p.id"),
  "PUT /api/metrics/:id": cap("metrics.edit", "metric:p.id"),
  "POST /api/metrics/:id/take": cap("metrics.edit", "metric:p.id"),
  "POST /api/metrics/decide": "self",
};

export const http: Partial<ModuleManifest> = {
  routes: {
    legacy: Object.keys(rules),
    rules,
    async register(server, app, who) {
      (await import("./routes.ts")).registerMetricRoutes(server, app, who);
    },
  },
};
