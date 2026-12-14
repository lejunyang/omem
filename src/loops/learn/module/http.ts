import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { bound } from "./bound.ts";

export const http: Partial<ModuleManifest> = {
  routes: {
    legacy: [
      "GET /api/cards", "POST /api/cards", "POST /api/cards/:id/review", "PATCH /api/cards/:id",
      "GET /api/cards/export.txt", "POST /api/cards/import",
    ],
    rules: {
      "GET /api/cards": "owner",
      "POST /api/cards": "owner",
      "POST /api/cards/:id/review": "owner",
      "PATCH /api/cards/:id": "owner",
      "GET /api/cards/export.txt": "owner",
      "POST /api/cards/import": "owner",
      "GET /api/learn/goals": "owner",
      "POST /api/learn/goals": "owner",
      "POST /api/learn/generate": "owner",
    },
    register(server, app) {
      bound.registerLearningRoutes!(server, app);
    },
  },
};
