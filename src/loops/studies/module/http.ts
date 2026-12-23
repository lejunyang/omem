// The studies module's routes: the study on an item's page, and the trials another of the owner's devices
// sends here. None is under /api/studies/, so each is listed as an existing route.
import type { RouteRule } from "../../../kernel/identity/routes.ts";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

// 事项登记的仓库、原型所在的仓库由处理函数逐个核对。
const CODE: RouteRule = { code: "any" };

const rules: Record<string, RouteRule> = {
  "GET /api/items/:id/study": "self",
  "GET /api/items/:id/study/scope": "self",
  "PUT /api/items/:id/study/scope": "self",
  "POST /api/items/:id/study/findings/:finding/fix": CODE,
  "POST /api/items/:id/study/fix-queue": CODE,
  "DELETE /api/items/:id/study/fix-queue/:finding": CODE,
  "POST /api/items/:id/study/choose": "self",
  "POST /api/items/:id/study/findings/:finding": "self",
  "POST /api/items/:id/study/directions/:direction/close": "self",
  // Another of the owner's devices hands a trial to this one (remote-host.ts): the owner's own devices only.
  "POST /api/peer/trial": "owner",
  "GET /api/peer/trial/:id": "owner",
  "POST /api/peer/trial/:id/cancel": "owner",
};

export const http: Partial<ModuleManifest> = {
  routes: {
    legacy: Object.keys(rules),
    rules,
    async register(server, app, who) {
      (await import("../http.ts")).registerStudyRoutes(server, app, who);
    },
  },
};
