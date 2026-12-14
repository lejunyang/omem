// The designs module's routes (http.ts): list and read designs in the spaces the person may read, start
// an assessment, confirm an own design, set a concern's state. The list and the start are
// `/api/designs` itself, outside the module prefix `/api/designs/`: those two are existing routes.
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { cap, type RouteRule } from "../../../kernel/identity/routes/rule.ts";

// The handlers keep to the spaces the person may read, and writers confirm.
const rules: Record<string, RouteRule> = {
  "GET /api/designs": cap("designs.view", "list"),
  "GET /api/designs/:id": cap("designs.view", "design:p.id"),
  "GET /api/designs/:id/diff": cap("designs.view", "design:p.id"),
  "POST /api/designs": "self",
  "POST /api/designs/:id/decide": "self",
  "POST /api/designs/:id/concerns/:cid": "self",
};

export const http: Partial<ModuleManifest> = {
  routes: {
    legacy: ["GET /api/designs", "POST /api/designs"],
    rules,
    async register(server, app, who) {
      (await import("../http.ts")).registerDesignRoutes(server, app, who);
    },
  },
};
