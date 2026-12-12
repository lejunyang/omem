import { type RouteRule, cap, g } from "./rule.ts";

const desktopControl = g("desktop.control");

export const remoteRoutes: Record<string, RouteRule> = {
  "GET /api/desktop": cap("settings.channels.view"),
  "POST /api/desktop/install": desktopControl,
  "GET /api/device": cap("settings.channels.view"),
  "POST /api/device/install": "owner",
  // remote operation (docs/v2/adapters/remote.md): each person's own sessions and recordings
  "GET /api/remote": "self",
  "GET /api/remote/devices": "handler",
  "POST /api/remote/devices/connect": "handler",
  "GET /api/remote/grant-candidates": "self",
  "GET /api/remote/screens": "handler", // adapters/remote/http.ts: the owner, or someone with remote.browser (a browser only)
  "GET /api/remote/browser-profiles": desktopControl,
  "GET /api/remote/profiles": "handler", // adapters/remote/http.ts: one's own profiles, for whoever may open a browser
  "DELETE /api/remote/profiles/:name": "handler", // adapters/remote/http.ts: same
  "PATCH /api/remote/profiles/:name": "handler", // adapters/remote/http.ts: same
  "POST /api/remote/sessions": "handler", // adapters/remote/http.ts: the owner, or someone with remote.browser (a browser only)
  "POST /api/remote/sessions/:id/view": "handler",
  "POST /api/remote/sessions/:id/grants": "self",
  "PATCH /api/remote/sessions/:id/grants/:grantId": "self",
  "DELETE /api/remote/sessions/:id/grants/:grantId": "self",
  "POST /api/remote/sessions/:id/viewer": desktopControl,
  "GET /api/remote/settings": "handler", // adapters/remote/http.ts: the owner, or someone with remote.browser (a browser only)
  "PUT /api/remote/settings": "handler", // adapters/remote/http.ts: the owner, or someone with remote.browser (a browser only)
  "POST /api/remote/settings/probe": "handler", // adapters/remote/http.ts: the owner, or someone with remote.browser (a browser only)
  "POST /api/remote/sessions/:id/navigate": "handler",
  "DELETE /api/remote/sessions/:id": "handler", // adapters/remote/http.ts: the owner, or someone with remote.browser (a browser only)
  "POST /api/remote/sessions/:id/recording": desktopControl,
  "DELETE /api/remote/sessions/:id/recording": desktopControl,
  "GET /api/remote/recordings": desktopControl,
  "GET /api/remote/recordings/:id": desktopControl,
  "POST /api/remote/recordings/:id/organize": desktopControl,
  // A recording from the owner's own Chrome (the extension's 录制, adapters/remote/import.ts).
  "POST /api/remote/recordings/import": "owner",
};
