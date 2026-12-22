// The design module's HTTP routes and their permission rules.
import type { Capability } from "../../../kernel/identity/capabilities.ts";
import type { RouteRule } from "../../../kernel/identity/routes.ts";
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

const cap = (cap: Capability, at = "global"): RouteRule => ({ cap, at });
// 事项登记的仓库、原型所在的仓库由处理函数逐个核对。
const CODE: RouteRule = { code: "any" };

export const http: Partial<ModuleManifest> = {
  routes: {
    rules: {
      // The design assistant's briefs: the handler keeps to the spaces the person may read (loops/uidesign/briefs.ts).
      "GET /api/uidesign/briefs": "self",
      "GET /api/uidesign/briefs/:id": "self",
      // Interface checks and findings: lists and status changes keep to the spaces the person may read (loops/uidesign/checks.ts).
      "GET /api/uidesign/checks": "self",
      "GET /api/uidesign/checks/:id": "self",
      "GET /api/uidesign/findings": "self",
      "POST /api/uidesign/findings/status": "self",
      // Prototypes: read in the spaces the person may read; confirming and dropping check who started it (loops/uidesign/protos/index.ts).
      "GET /api/uidesign/protos": "self",
      "GET /api/uidesign/protos/:id": "self",
      "POST /api/uidesign/protos/:id/confirm": "self",
      "POST /api/uidesign/protos/:id/drop": "self",
      // Turning a confirmed prototype into production code is a delegation; completion stages are confirmed by the people involved (loops/uidesign/protos/promote.ts).
      "POST /api/uidesign/protos/:id/promote": CODE,
      "POST /api/uidesign/protos/:id/stage": "self",
      // Comments on a prototype: read and added in the spaces the person may read; status changes by whoever wrote it, started the prototype, or the owner (loops/uidesign/comments.ts).
      "GET /api/uidesign/protos/:id/comments": "self",
      "POST /api/uidesign/protos/:id/comments": "self",
      "POST /api/uidesign/protos/:id/comments/hand-off": "self",
      "POST /api/uidesign/comments/:id": "self",
      "GET /api/uidesign/comment-target": "self",
      // Node pairs of comparison checks: read, replaced and removed in the spaces the person may read (loops/uidesign/compare-check.ts).
      "GET /api/uidesign/pairs": "self",
      "GET /api/uidesign/pairs/:id": "self",
      "PUT /api/uidesign/pairs": "self",
      "DELETE /api/uidesign/pairs/:id": "self",
      // The style-only delegation: the owner, or a member with uidesign.fix on that repository (checked in loops/uidesign/fix.ts startFix).
      "POST /api/uidesign/fix": "self",
      // Walking a page from the extension: the space must be readable, the checks keep to it (loops/uidesign/walk.ts).
      "POST /api/uidesign/walk": "self",
      // Numbers of the design work for the data page: counted only in the spaces the person may read (loops/uidesign/stats.ts).
      "GET /api/uidesign/stats": "self",
      // omem's Figma plugin (uidesign/figma-plugin/): each person pairs and revokes their own plugins; the
      // plugin's channel takes only its own token (checked in the handler) and never a login session.
      "GET /api/uidesign/figma-plugin/pairings": "self",
      "POST /api/uidesign/figma-plugin/codes": "self",
      "DELETE /api/uidesign/figma-plugin/pairings/:id": "self",
      "OPTIONS /api/uidesign/figma-plugin/*": "public",
      "POST /api/uidesign/figma-plugin/pair": "public",
      "POST /api/uidesign/figma-plugin/hello": "public",
      "GET /api/uidesign/figma-plugin/poll": "public",
      "POST /api/uidesign/figma-plugin/presence": "public",
      "POST /api/uidesign/figma-plugin/result": "public",
      // Design specs (loops/uidesign/http/spec.ts): reading is checked against the spaces a person can read in the handler.
      "GET /api/uidesign/specs": "self",
      "GET /api/uidesign/specs/:name": "self",
      "PUT /api/uidesign/specs/:name/files/*": cap("uidesign.spec.edit"),
      "DELETE /api/uidesign/specs/:name/files/*": cap("uidesign.spec.edit"),
      "PUT /api/uidesign/specs/:name/tokens": cap("uidesign.spec.edit"),
      "GET /api/uidesign/specs/:name/proposals": "self",
      "POST /api/uidesign/specs/:name/proposals/:pid/accept": cap("uidesign.spec.edit"),
      "POST /api/uidesign/specs/:name/proposals/:pid/reject": cap("uidesign.spec.edit"),
    },
    async register(server, app, who) {
      (await import("../http/spec.ts")).registerUiDesignSpecRoutes(server, app, who);
      (await import("../http/briefs.ts")).registerUiDesignRoutes(server, app, who);
      (await import("../http/checks.ts")).registerUiDesignCheckRoutes(server, app, who);
      (await import("../http/protos.ts")).registerUiDesignProtoRoutes(server, app, who);
      (await import("../http/comments.ts")).registerUiDesignCommentRoutes(server, app, who);
      (await import("../http/compare.ts")).registerUiDesignCompareRoutes(server, app, who);
      (await import("../http/fix.ts")).registerUiDesignFixRoutes(server, app, who);
      (await import("../http/walk.ts")).registerUiDesignWalkRoutes(server, app, who);
      (await import("../http/stats.ts")).registerUiDesignStatsRoutes(server, app, who);
      (await import("../figma-plugin/http.ts")).registerFigmaPluginRoutes(server, app, who);
      // startServer is also a standalone entry; it needs the preview hooks before returning.
      const stop = await (await import("./start.ts")).start.start({ app, background: false });
      if (stop) server.addHook("onClose", async () => stop());
    },
  },
};
