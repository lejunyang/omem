import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { type RouteRule, cap } from "../../../kernel/identity/routes/rule.ts";

// 工作页和线的页（work/work-http.ts registerLineRoutes）：全开时 kernel/identity/routes/work.ts 里的生效值原样搬来。
// 同在那个文件里、留在核心的：待处理列表 /api/pending、成员的助手（/api/members/assist、/api/me/assist）、
// 成员的例行推进 /api/work/routine（流程的接手和检查也按它跑）、事项的上层 /api/items/:id/parent、变化的“对我没用”
// /api/item-changes/:id/noise（这两条写的是事项的树和时间线）。
const rules: Record<string, RouteRule> = {
  "GET /api/work": cap("work.view", "list"),
  "GET /api/work/activities": cap("work.view", "list"),
  "GET /api/work/:id": cap("work.view", "list"),
  "GET /api/work/lines/:id/overview": cap("work.view", "list"),
  "POST /api/work/:id/refresh": cap("items.operate", "item:p.id"),
  "POST /api/work/:id/tentative": cap("items.operate", "item:p.id"),
  "GET /api/work/ended": cap("work.view", "list"),
  "PUT /api/work/:id/phase": cap("items.operate", "item:p.id"),
  "PUT /api/item-next/:id": "self",
  "POST /api/work/:id/next": cap("items.edit", "item:p.id"),
  "POST /api/work/:id/people": cap("work.view", "list"),
  "PATCH /api/work/:id/people/:user": cap("work.view", "list"),
  "DELETE /api/work/:id/people/:user": cap("work.view", "list"),
  "PUT /api/work/:id/owner": "owner",
  "POST /api/line-joins/:id/undo": "self",
  "GET /api/work/today": "self",
};

export const http: Partial<ModuleManifest> = {
  routes: {
    // /api/work/ 和工作近况（work 模块）、核心共用，各自只关自己登记的路径。新接口用 /api/lines/。
    legacy: Object.keys(rules),
    rules: { ...rules, "PUT /api/lines/:id/settings": "self" },
    async register(server, app, who) {
      (await import("../work/work-http.ts")).registerLineRoutes(server, app, who);
    },
  },
};
