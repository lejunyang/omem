import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../core/app.ts";
import { accessibleSpaces } from "../core/users.ts";
import { HttpError } from "../core/util.ts";
import { checkFindings, listChecks, listFindings, readCheck, updateFindings } from "./checks.ts";

/**
 * Interface checks and their findings for the web (docs/v2/ui-design.md §8.5), for the check page to
 * come: lists, one check with its findings, batch status changes. Everything keeps to the spaces the
 * person may read; changing a status needs only that the finding's space is readable.
 */
export function registerUiDesignCheckRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const parse = <S extends z.ZodType>(schema: S, data: unknown): z.output<S> => {
    const r = schema.safeParse(data ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "请求"}：${i.message}`).join("；"));
    return r.data;
  };
  const status = z.enum(["open", "fixed", "ignored"]);

  server.get("/api/uidesign/checks", async (req) => {
    const q = parse(z.strictObject({
      space: z.string().max(100).optional(), work: z.string().max(80).optional(), run: z.string().max(80).optional(), target: z.string().max(2000).optional(),
      kind: z.enum(["source", "page", "compare"]).optional(), limit: z.coerce.number().int().min(1).max(200).optional(),
    }), req.query);
    return { checks: listChecks(app, accessibleSpaces(app, who(req)), q) };
  });

  server.get("/api/uidesign/checks/:id", async (req) => {
    const { status: s } = parse(z.strictObject({ status: status.optional() }), req.query);
    const c = readCheck(app, accessibleSpaces(app, who(req)), (req.params as { id: string }).id);
    return { check: c, findings: checkFindings(app, c.id, s) };
  });

  server.get("/api/uidesign/findings", async (req) => {
    const q = parse(z.strictObject({ space: z.string().max(100).optional(), status: status.optional(), limit: z.coerce.number().int().min(1).max(500).optional() }), req.query);
    return { findings: listFindings(app, accessibleSpaces(app, who(req)), q) };
  });

  // Batch: [{ id, status, note?, exception? }]; exception (with ignored and a note) proposes the spec exception.
  server.post("/api/uidesign/findings/status", async (req) => {
    const { updates } = parse(z.strictObject({
      updates: z.array(z.strictObject({ id: z.string().min(1).max(80), status, note: z.string().max(1000).optional(), exception: z.boolean().optional() })).min(1).max(500),
    }), req.body);
    const user = who(req);
    return { results: updateFindings(app, { userId: user, runId: null, conversationId: null }, accessibleSpaces(app, user), updates) };
  });
}
