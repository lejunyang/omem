import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { findSpace } from "../../../core/spaces.ts";
import { accessibleSpaces } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { deletePairs, listPairs, readPairs, savePairs } from "../compare-check.ts";
import { watchMigratedCompare } from "../compare-migrated.ts";

/**
 * Node pairs of comparison checks for the web (docs/v2/loops/ui-design.md §8.4), for the check page to come:
 * the pairs people gave between a baseline and a page, kept per space, read, replaced and removed in
 * the spaces the person may read. Also starts the comparison after a prototype is migrated.
 */
export function registerUiDesignCompareRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  // Once a confirmed prototype became production code, compare its pages with the confirmed version (loops/uidesign/compare-migrated.ts).
  watchMigratedCompare(app);
  const parse = <S extends z.ZodType>(schema: S, data: unknown): z.output<S> => {
    const r = schema.safeParse(data ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "请求"}：${i.message}`).join("；"));
    return r.data;
  };
  const pair = z.strictObject({ expected: z.string().min(1).max(2000), actual: z.string().min(1).max(2000) });

  server.get("/api/uidesign/pairs", async (req) => {
    const q = parse(z.strictObject({
      space: z.string().max(100).optional(), baseline: z.string().max(2000).optional(), page: z.string().max(2000).optional(), limit: z.coerce.number().int().min(1).max(200).optional(),
    }), req.query);
    return { pairs: await listPairs(app, await accessibleSpaces(app, who(req)), q) };
  });

  server.get("/api/uidesign/pairs/:id", async (req) => ({ pairs: await readPairs(app, await accessibleSpaces(app, who(req)), (req.params as { id: string }).id) }));

  // Replace the pairs of a baseline and a page (path, with `#scene=` when it has one, and the root selector); an empty list removes them.
  server.put("/api/uidesign/pairs", async (req) => {
    const b = parse(z.strictObject({
      space: z.string().min(1).max(100), baseline: z.string().min(1).max(2000), page: z.string().min(1).max(2000), root: z.string().max(2000).optional(),
      pairs: z.array(pair).max(200),
    }), req.body);
    const user = who(req);
    const spaces = await accessibleSpaces(app, user);
    if (!await findSpace(app, b.space) || (spaces && !spaces.includes(b.space))) throw new HttpError(403, "不能在这个空间存对应关系");
    return { pairs: await savePairs(app, { spaceId: b.space, baseline: b.baseline, page: b.page, root: b.root?.trim() || "body", pairs: b.pairs, by: user }) };
  });

  server.delete("/api/uidesign/pairs/:id", async (req) => {
    await deletePairs(app, await accessibleSpaces(app, who(req)), (req.params as { id: string }).id);
    return { ok: true };
  });
}
