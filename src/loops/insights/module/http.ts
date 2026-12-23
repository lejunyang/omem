import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

export const http: Partial<ModuleManifest> = {
  routes: {
    legacy: ["GET /api/insights"],
    rules: {
      "GET /api/insights": "self",
      "GET /api/insights/usage": "self",
      "GET /api/insights/overview": "self",
      "GET /api/insights/pairing": "owner",
      "GET /api/insights/output-checks": "owner",
      "GET /api/insights/search-funnel": "self",
      "GET /api/insights/search-misses": "owner",
      "GET /api/insights/knowledge-gaps": "owner",
      "GET /api/insights/export": "self",
      "GET /api/insights/records": "self",
      "GET /api/insights/breakdown": "self",
    },
    async register(server, app) {
      (await import("../http.ts")).registerInsightRoutes(server, app);
    },
  },
};
