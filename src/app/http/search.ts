import { seqFlatMap } from "../../core/seq.ts";
import { dbTurn } from "../../core/db.ts";
import { spacesWithCapability } from "../../kernel/identity/capabilities.ts";
import { presentHits } from "../../context/search/present.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { indexBranch } from "../../loops/coding/branch/worktree-index.ts";
import type { App } from "../../core/app.ts";
import { spaceFamily } from "../../core/spaces.ts";
import { HttpError } from "../../core/util.ts";
import { hitFilter, visibleHits } from "../../kernel/identity/visibility.ts";
import { browserContext, browserContextSchema } from "../../context/search/browser/browser-context.ts";
import { search } from "../../context/search/search.ts";
import { entryResolver } from "../../context/sources/shared/access.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerSearchRoutes(server: FastifyInstance, app: App) {
  // ------------------------------------------------------------------- search
  server.get("/api/browser/context", async req => dbTurn(async () => browserContext(app, who(req), q(browserContextSchema, req.query))));
  server.post("/api/browser/context", async req => browserContext(app, who(req), q(browserContextSchema, req.body)));
  // An id pasted into search (the run id under a Feishu answer, src:/mem:/msg:, an item…): what it names.
  server.get("/api/lookup", async (req) => {
    const o = q(z.object({ id: z.string() }), req.query);
    const { lookupId } = await import("../../kernel/base/lookup.ts");
    return { hits: await lookupId(app, o.id, who(req)) };
  });
  server.get("/api/search", async (req) => dbTurn(async () => {
    const o = q(z.object({ q: z.string().min(1), space: z.string().optional(), types: z.string().optional(), limit: z.coerce.number().optional(), branch: z.string().optional() }), req.query);
    // A business space covers its repositories, unless a branch of one repository is asked for.
    const requested = o.space && o.space !== "*" ? (o.branch ? o.space.split(",") : [...new Set(await seqFlatMap(o.space.split(","), (id) => spaceFamily(app, id)))]) : null;
    const permitted = await spacesWithCapability(app, who(req), "search.use");
    let spaces = (requested ? requested.filter(id => !permitted || permitted.includes(id)) : permitted) ?? undefined;
    // A repository space on one branch: its index of the branch stands in for the files it changed.
    let branch: Awaited<ReturnType<typeof indexBranch>> | undefined;
    if (o.branch) {
      if (requested?.length !== 1 || !spaces?.length) throw new HttpError(400, "按分支检索时 space 填一个代码仓库空间");
      branch = await indexBranch(app, spaces[0], o.branch);
      spaces = [spaces[0], branch.space];
    }
    // Share entries the signed-in person may read (docs/v2/restructure/proposals.md §2.5): search works them out for them,
    // nothing in the request turns them on or names them; their hits are checked through the entry's space.
    const entryOf = entryResolver(app);
    const found = await visibleHits(app, who(req), await search(app, o.q, { userId: who(req), spaces, types: o.types ? (o.types.split(",") as never) : undefined, limit: o.limit ?? 30, perSource: 2, visible: await hitFilter(app, who(req), entryOf), entries: true }), entryOf);
    return { hits: await presentHits(app, found, o.q), branch };
  }));
}
