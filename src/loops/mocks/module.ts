// The mock module: mock sets for the browser extension and which site belongs to which space.
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";

import type { RouteRule } from "../../kernel/identity/routes.ts";
import type { Capability } from "../../kernel/identity/capabilities.ts";

const s = (perm: "space.read", at: string): RouteRule => ({ s: perm, at });
const cap = (cap: Capability, at: string): RouteRule => ({ cap, at });

export const mocksModule: ModuleManifest = {
  id: "mocks",
  consumers,
  label: "浏览器 Mock",
  description: "Mock 集、改动提议和站点归属",
  toolGroups: [
    { id: "mock", capability: "sources.view", label: "浏览器 Mock 集与站点归属", doc: "mock", tools: ["list_mock_sets", "read_mock_set", "propose_mock_change", "link_site"], names: true },
  ],
  pull: {
    tables: [
      { name: "mock_sets", key: ["id"], newer: "updated_at", local: ["conversation_id"] },
      { name: "mock_set_revisions", key: ["set_id", "revision"], newer: "updated_at" },
    ],
    device: ["mock_proposals"],
  },
  routes: {
    legacy: ["GET /api/browser/site", "POST /api/spaces/:id/sites", "DELETE /api/spaces/:id/sites", "GET /api/mocks", "POST /api/mocks"],
    rules: {
      "GET /api/browser/site": "self",
      "POST /api/spaces/:id/sites": "owner",
      "DELETE /api/spaces/:id/sites": "owner",
      "POST /api/mocks/assist": cap("ask.send", "global"),
      "GET /api/mocks/:id/conversation": cap("ask.send", "global"),
      "GET /api/mocks/conversation": cap("ask.send", "global"),
      "GET /api/mocks": "self",
      "GET /api/mocks/:id": s("space.read", "mock:p.id"),
      "POST /api/mocks": cap("sources.edit", "b.space"),
      "PUT /api/mocks/:id": cap("sources.edit", "mock:p.id"),
      "DELETE /api/mocks/:id": cap("sources.edit", "mock:p.id"),
      "GET /api/mocks/:id/revisions": s("space.read", "mock:p.id"),
      "POST /api/mocks/:id/revert": cap("sources.edit", "mock:p.id"),
      "GET /api/mocks/:id/proposals": s("space.read", "mockDraft:p.id"),
      "POST /api/mocks/:id/proposals/:pid/accept": cap("sources.edit", "mockDraft:p.id"),
      "POST /api/mocks/:id/proposals/:pid/reject": cap("sources.edit", "mockDraft:p.id"),
    },
    async spaceOf(app, through, value) {
      const { one } = await import("../../core/db.ts");
      if (through === "mockDraft") return (await one<{ space_id: string }>(app.db,
        "select space_id from mock_proposals where set_id=? limit 1", value))?.space_id
        ?? (await one<{ space_id: string }>(app.db, "select space_id from mock_sets where id=? and status='active'", value))?.space_id ?? null;
      if (through === "mock") return (await one<{ space_id: string }>(app.db, "select space_id from mock_sets where id=? and status='active'", value))?.space_id ?? null;
      return null;
    },
    async register(server, app, who) {
      (await import("./http.ts")).registerMockRoutes(server, app, who);
      (await import("./sites.ts")).registerSiteRoutes(server, app, who);
      (await import("./assist.ts")).registerMockAssistRoute(server, app, who);
      if (app.config.preview?.port || app.config.preview?.ports) {
        const stop = await (await import("./preview-mock.ts")).registerPreviewMock(app);
        server.addHook("onClose", async () => stop());
      }
    },
  },
};
