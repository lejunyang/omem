import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { type RouteRule, s, cap, AGENTS } from "../../../kernel/identity/routes/rule.ts";

const rules: Record<string, RouteRule> = {
  // memories
  // Without a space: what this person can read (the handler narrows it).
  "GET /api/memories": cap("memories.view", "list"),
  "GET /api/memories/:id": cap("memories.view", "mem:p.id"),
  "POST /api/memories": s("memory.write", "b.space"),
  "POST /api/memories/:id/supersede": s("memory.write", "mem:p.id"),
  "PATCH /api/memories/:id": s("memory.write", "mem:p.id"),
  "PUT /api/memories/:id/asks": { s: "memory.write", at: "mem:p.id", visible: "memories.view" },
  "DELETE /api/memories/:id": s("memory.write", "mem:p.id"),
  "GET /api/memory-folders": cap("memories.view", "list"),
  "POST /api/memory-folders": s("memory.write", "b.space"),
  "PATCH /api/memory-folders": s("memory.write", "b.space"),
  "DELETE /api/memory-folders": s("memory.write", "q.space"),
  "POST /api/memory-folders/move": s("memory.write", "b.space"),
  "POST /api/memory-folders/organize": s("memory.write", "b.space"),
  "GET /api/memory-tags": cap("memories.view", "list"),
  "GET /api/memory-recall-stats": AGENTS,
  "GET /api/shortcomings": AGENTS,
  "GET /api/dream/status": AGENTS,
  "GET /api/memory-quality": AGENTS,
};

export const http: Partial<ModuleManifest> = {
  routes: {
    legacy: Object.keys(rules), rules,
    async register(server, app) {
      (await import("../http/memories.ts")).registerMemoryRoutes(server, app);
    },
  },
};
