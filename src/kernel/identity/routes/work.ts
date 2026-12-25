import { type RouteRule, g, s, cap, AGENTS } from "./rule.ts";

export const workRoutes: Record<string, RouteRule> = {
  // items and requirements (the handlers check whose item it is)
  "GET /api/work-files/records": "owner",
  "POST /api/work-files/records": "owner",
  // The service's own health (core/health.ts).
  "GET /api/health": "owner",
  "GET /api/incidents": cap("settings.system.view"),
  "GET /api/long-tasks": cap("items.view", "own-list"),
  "GET /api/long-tasks/:id": "self",
  "PATCH /api/long-tasks/:id": "self",
  // What waits for the person across modules, an item's parent, a change marked 对我没用 (items/work/work-http.ts
  // registerWorkCoreRoutes). The work page and a line's page are the lines module's (src/context/items/lines/http.ts).
  "GET /api/pending": "self",
  "PUT /api/items/:id/parent": cap("items.edit", "item:p.id"),
  "PUT /api/item-changes/:id/noise": "self",
  // The routine work on a member's own lines and flows (items/member-routine.ts), and their assistant.
  "GET /api/work/routine": "self",
  "PUT /api/work/routine": "owner",
  "GET /api/me/assist": "self",
  "PUT /api/me/assist": "self",
  // 回答方式 (src/kernel/agent/http/answers.ts): the two lists are read by every picker; changing them is managing agents.
  "GET /api/answers": "self",
  "GET /api/answers/outputs": AGENTS,
  "POST /api/answers/check": AGENTS,
  "GET /api/answers/:kind/:id": "self",
  "PUT /api/answers/:kind/:id": AGENTS,
  "DELETE /api/answers/:kind/:id": AGENTS,
  "GET /api/answers/:kind/:id/history": AGENTS,
  "GET /api/charts": "self",
  "GET /api/charts/preview": "self",
  "GET /api/me/answers": "self",
  "PUT /api/me/answers": "self",
  // The item page, its expiry and the sync of external items are the items module's (src/context/items/module/http.ts).
  "POST /api/items/:id/writeback": g("connector.use"),
  "GET /api/items/:id/objects": "self",
  "POST /api/items/:id/objects": cap("items.edit", "item:p.id"),
  "DELETE /api/items/:id/objects/:object": cap("items.edit", "item:p.id"),
  "POST /api/items/:id/objects/:object/actions/:action": cap("items.edit", "item:p.id"),
  "GET /api/requirements": cap("requirements.view", "q.space"),
  "GET /api/requirements/:id": cap("requirements.view", "req:p.id"),
  "POST /api/requirements": s("memory.write", "b.space"),
};
