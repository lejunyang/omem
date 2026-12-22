import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { type RouteRule, cap, AGENTS } from "../../../kernel/identity/routes/rule.ts";
import { bound } from "./bound.ts";

// The rules as they were in kernel/identity/routes.ts with every module on. Setting up the takeover, putting
// the agents' folders back and sharing one's own skill stay there: they work with this module off.
const rules: Record<string, RouteRule> = {
  // The skill catalog: read by whoever sees the Agent page, changed by whoever manages agents.
  "GET /api/skills": cap("agents.view"),
  "GET /api/skills/:name": cap("agents.view"), "PUT /api/skills/:name": AGENTS, "PUT /api/skills/:name/status": AGENTS, "DELETE /api/skills/:name": AGENTS,
  "GET /api/skills/:name/files": cap("agents.view"), "GET /api/skills/:name/file": cap("agents.view"), "PUT /api/skills/:name/file": AGENTS, "DELETE /api/skills/:name/file": AGENTS,
  "POST /api/skills/:name/builtin-reset": AGENTS,
  // Skill groups and the agents' own skill folders (agent-skills.ts): the owner's machine.
  "GET /api/skill-groups": AGENTS, "GET /api/skill-groups/:id": AGENTS,
  "PUT /api/skill-groups": "owner", "PUT /api/skill-groups/:id": "owner",
  "POST /api/agent-skills/sweep": "owner", "POST /api/agent-skills/organize": "owner",
  // Personal skills are separate from the shared skill catalog and its management permission.
  "GET /api/my/skills": "self",
  "GET /api/my/skills/:name": "self",
  "PUT /api/my/skills/:name": "self",
  "PUT /api/my/skills/:name/status": "self",
  "DELETE /api/my/skills/:name": "self",
  "GET /api/my/skills/:name/file": "self",
  "GET /api/skills/personal-stats": "owner",
  "GET /api/members/:id/skills": "owner",
  "GET /api/members/:id/skills/:name": "owner",
};

export const http: Partial<ModuleManifest> = {
  routes: {
    // The paths stay as they were; the ones outside /api/skills/ are listed here.
    legacy: Object.keys(rules).filter(key => !key.split(" ")[1].startsWith("/api/skills/")),
    rules,
    async register(server, app) {
      bound.registerSkillRoutes!(server, app);
      (await import("../http/personal.ts")).registerPersonalSkillRoutes(server, app);
    },
  },
};
