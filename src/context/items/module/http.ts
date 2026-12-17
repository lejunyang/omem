import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { type RouteRule, g, cap, AGENTS } from "../../../kernel/identity/routes/rule.ts";
import { bound } from "./bound.ts";

// 全开时 kernel/identity/routes/work.ts 里的生效值原样搬来。外部条目的回写确认、平台对象、需求和从事项拆需求
// 留在核心（src/app/http/items.ts 的 registerItemRoutes）。
const rules: Record<string, RouteRule> = {
  "GET /api/item-sync": g("connector.use"),
  "PUT /api/item-sync": g("connector.use"),
  "POST /api/item-sync/:id/pull": g("connector.use"),
  "GET /api/items": cap("items.view", "own-list"),
  "POST /api/items": cap("items.edit", "item-new"),
  "GET /api/items/:id": cap("items.view", "item:p.id"),
  "GET /api/items/:id/chain": cap("items.view", "item:p.id"),
  "PATCH /api/items/:id": cap("items.edit", "item-update"),
  "POST /api/items/:id/keep": cap("items.operate", "item:p.id"),
  "POST /api/items/:id/candidate": cap("items.operate", "item:p.id"),
  "POST /api/items/:id/materials": cap("items.edit", "item:p.id"),
  "DELETE /api/items/:id/materials/:mid": cap("items.edit", "item:p.id"),
  "GET /api/items-expiry": "self",
  "POST /api/items-expiry/backlog": AGENTS,
  "POST /api/items-expiry/sweep": AGENTS,
};

export const http: Partial<ModuleManifest> = {
  routes: {
    // 路径照旧；不在 /api/items/ 下的列为已有接口。
    legacy: Object.keys(rules).filter(key => !key.split(" ")[1].startsWith("/api/items/")),
    rules,
    // 流程、研究、关注、运行进展、上层、回写、平台对象和拆需求的接口也在 /api/items/:id/ 下，属于核心：
    // 关掉时只关上面这些。
    sharedPrefix: true,
    register(server, app) {
      if (!bound.registerItemRoutes) throw new Error("事项模块的接口实现还没加载（src/app/module-code.ts）");
      bound.registerItemRoutes(server, app);
    },
  },
};
