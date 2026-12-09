import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../core/app.ts";
import { HttpError } from "../core/util.ts";
import { startFix, watchFixes } from "./fix.ts";

/**
 * The style-only delegation over omem's API (docs/v2/ui-design.md §7): what a check page's “改这些”
 * button calls. Same as the tool `uidesign_fix`: who may (the owner, a member with `uidesign.fix` on the
 * repository), the paths, the sandbox and the branch are checked in startFix.
 */
export function registerUiDesignFixRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  // A style-only delegation that passes review gets its findings checked again and its starter told (uidesign/fix.ts).
  watchFixes(app);
  server.post("/api/uidesign/fix", async (req) => {
    const r = z.object({
      repo_space: z.string().trim().min(1).max(100),
      branch: z.string().trim().min(1).max(200),
      request: z.string().trim().max(6000).optional(),
      findings: z.array(z.string().trim().min(1).max(80)).max(200).optional(),
      item_id: z.string().trim().max(80).optional(),
    }).safeParse(req.body ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}：${i.message}`).join("；"));
    const b = r.data;
    const out = await startFix(app, { userId: who(req), repoSpace: b.repo_space, branch: b.branch, request: b.request, findings: b.findings, itemId: b.item_id });
    return { runId: out.runId, branch: out.branch };
  });
}
