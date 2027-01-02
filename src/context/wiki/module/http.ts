// The wiki module's routes and rules, as the core had them. The knowledge graph and the owner's view of
// nominations are outside /api/wiki/: listed as existing routes.
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { cap, s, type RouteRule } from "../../../kernel/identity/routes/rule.ts";

const legacy: Record<string, RouteRule> = {
  "GET /api/graph": cap("search.use", "q.space"),
  "GET /api/distill/nominations": "owner",
  "GET /api/distill/backlog": "owner",
  "POST /api/distill/backlog": "owner",
  "POST /api/distill/nominations/:id": "owner",
};

const rules: Record<string, RouteRule> = {
  "GET /api/wiki/kinds": cap("wiki.view", "list"),
  "PUT /api/wiki/page-sources": "owner",
  "GET /api/wiki/outlines": cap("wiki.view", "list"),
  "GET /api/wiki/contents": cap("wiki.view", "list"),
  "GET /api/wiki/search-kinds": cap("wiki.view", "list"),
  "GET /api/wiki/sections": cap("wiki.view", "list"),
  "GET /api/wiki/outline-samples": "self",
  "GET /api/wiki/:space/records": cap("wiki.view", "p.space"),
  "GET /api/wiki/:space/records/:kind/:tag": cap("wiki.view", "p.space"),
  "PUT /api/wiki/:space/records/definitions/:tag": s("wiki.write", "p.space"),
  "GET /api/wiki/:space/sections": cap("wiki.view", "p.space"),
  "GET /api/wiki/:space/sections/filing": cap("wiki.view", "p.space"),
  "GET /api/wiki/:space/sections/:id/open": cap("wiki.view", "p.space"),
  "POST /api/wiki/:space/sections/filing": { s: "wiki.write", at: "p.space", visible: "wiki.view" },
  "POST /api/wiki/:space/sections/:id/preview": s("wiki.write", "p.space"),
  "PUT /api/wiki/:space/sections/:id": s("wiki.write", "p.space"),
  "DELETE /api/wiki/:space/sections/:id": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/sections/order": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/sections/template": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/sections/derive": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/gate": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/drafts/:run/publish": s("wiki.write", "p.space"),
  "GET /api/wiki/:space": cap("wiki.view", "p.space"),
  "GET /api/wiki/:space/page/*": cap("wiki.view", "p.space"),
  "PUT /api/wiki/:space/page/*": s("wiki.write", "p.space"),
  "PUT /api/wiki/:space/asks/*": { s: "wiki.write", at: "p.space", visible: "wiki.view" },
  "DELETE /api/wiki/:space/page/*": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/shelve": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/unshelve": s("wiki.write", "p.space"),
  "GET /api/wiki/:space/shelved": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/plan": s("wiki.write", "p.space"),
  "GET /api/wiki/:space/planning": { s: "wiki.write", at: "p.space", visible: "wiki.view" },
  "GET /api/wiki/:space/planning/branches": { s: "wiki.write", at: "p.space", visible: "wiki.view" },
  "POST /api/wiki/:space/planning/write": { s: "wiki.write", at: "p.space", visible: "wiki.view" },
  "POST /api/wiki/:space/write": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/lint": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/move": s("wiki.write", "p.space"),
  "GET /api/wiki/:space/organization": { s: "wiki.write", at: "p.space", visible: "wiki.view" },
  "POST /api/wiki/:space/organize": s("wiki.write", "p.space"),
  "GET /api/wiki/:space/questions": cap("wiki.review.view", "p.space"),
  "GET /api/wiki/:space/coverage": cap("wiki.review.view", "p.space"),
  "POST /api/wiki/:space/coverage/run": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/questions/:id/answer": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/questions/:id/drop": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/questions/:id/reopen": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/questions/resolve": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/recheck": s("wiki.write", "p.space"),
  "GET /api/wiki/:space/corrections": s("wiki.write", "p.space"),
  "POST /api/wiki/:space/corrections": s("wiki.write", "p.space"),
  ...legacy,
};

export const http: Partial<ModuleManifest> = {
  routes: {
    legacy: Object.keys(legacy),
    rules,
    async register(server, app) {
      const [pages, outline, distill] = await Promise.all([import("../http/pages.ts"), import("../http/outline.ts"), import("../http/distill.ts")]);
      pages.registerWikiRoutes(server, app);
      outline.registerWikiOutlineRoutes(server, app);
      distill.registerDistillRoutes(server, app);
    },
  },
};
