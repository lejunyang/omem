import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { AGENTS, cap, type RouteRule } from "../../../kernel/identity/routes/rule.ts";

const rules: Record<string, RouteRule> = {
  // Nightly replay: the status for whoever reads the assistant settings; running one and deciding a suggestion take agent management.
  "GET /api/replays": cap("settings.assistant.view"),
  "POST /api/replays/run": AGENTS,
  "POST /api/replay-effects/:id/:action": AGENTS,
  // The evaluation set (evals/): the owner's cases, their frozen material, evaluations and the retrieval measure.
  "GET /api/evals/status": "owner", "GET /api/evals/options": "owner", "GET /api/evals/cases": "owner", "POST /api/evals/cases": "owner",
  "GET /api/evals/cases/preview": "owner", "GET /api/evals/cases/:id": "owner", "GET /api/evals/cases/:id/frozen": "owner",
  "PATCH /api/evals/cases/:id": "owner", "DELETE /api/evals/cases/:id": "owner", "GET /api/evals/runs": "owner", "POST /api/evals/runs": "owner",
  "GET /api/evals/runs/:id": "owner", "GET /api/evals/runs/:id/compare": "owner", "POST /api/evals/retrieval": "owner",
  // What was measured on frozen libraries (worlds/): it quotes the owner's materials.
  "GET /api/evals/results": "owner", "GET /api/evals/results/:id": "owner", "GET /api/evals/results/:id/file": "owner", "DELETE /api/evals/results/:id": "owner",
};

export const http: Partial<ModuleManifest> = {
  routes: {
    // None of them is under /api/improve/: the paths stay as they were.
    legacy: Object.keys(rules),
    rules,
    async register(server, app) {
      await (await import("../http/evaluations.ts")).registerEvaluationRoutes(server, app);
    },
  },
};
