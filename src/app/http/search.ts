import { seqFlatMap } from "../../core/seq.ts";
import { dbRead } from "../../core/db.ts";
import { spacesWithCapability } from "../../kernel/identity/capabilities.ts";
import { presentHits } from "../../context/search/present.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { indexBranch } from "../../loops/coding/branch/worktree-index.ts";
import type { App } from "../../core/app.ts";
import { knowledgeFamily } from "../../core/spaces.ts";
import { personalSpaceId } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { hitFilter, visibleHits } from "../../kernel/identity/visibility.ts";
import { browserContext, browserContextSchema } from "../../context/search/browser/browser-context.ts";
import { planGaps } from "../../context/search/plan/change.ts";
import { planFor } from "../../context/search/plan/layers.ts";
import { search } from "../../context/search/search.ts";
import { entryResolver } from "../../context/sources/shared/access.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerSearchRoutes(server: FastifyInstance, app: App) {
  server.get("/api/references/resolve", async req => dbRead(async () => {
    const { href } = q(z.object({ href: z.string().min(1).max(8192) }), req.query);
    const { addressOf } = await import("../../context/shared/addresses/address.ts");
    const { resolveAddress } = await import("../../context/shared/addresses/resolve.ts");
    const address = addressOf(href);
    const result = address && await resolveAddress(app, address, [who(req)]);
    if (!address || !result) throw new HttpError(404, "引用不存在或当前不可见");
    const wikiSlug = address.kind !== "sources" && address.kind !== "wiki"
      ? await (await import("../../context/wiki/records/catalog.ts")).recordSlug(app, who(req), result) : undefined;
    return { ...result, ...(wikiSlug && { wikiSlug }), ...(address.space !== result.space && { fromSpace: address.space }) };
  }));
  // ------------------------------------------------------------------- search
  server.get("/api/browser/context", async req => dbRead(async () => browserContext(app, who(req), q(browserContextSchema, req.query))));
  server.post("/api/browser/context", async req => browserContext(app, who(req), q(browserContextSchema, req.body)));
  // An id pasted into search (the run id under a Feishu answer, src:/mem:/msg:, an item…): what it names.
  server.get("/api/lookup", async (req) => {
    const o = q(z.object({ id: z.string() }), req.query);
    const { lookupId } = await import("../../kernel/base/lookup.ts");
    return { hits: await lookupId(app, o.id, who(req)) };
  });
  server.get("/api/search", async (req) => dbRead(async () => {
    const o = q(z.object({ q: z.string().min(1), space: z.string().optional(), kinds: z.string().optional(), limit: z.coerce.number().optional(), branch: z.string().optional() }), req.query);
    // A business space covers its descendants and repositories, unless a branch of one repository is asked for.
    const requested = o.space && o.space !== "*" ? (o.branch ? o.space.split(",") : [...new Set(await seqFlatMap(o.space.split(","), (id) => knowledgeFamily(app, id)))]) : null;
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
    // 选了一个空间就按那个空间的检索方式，没选或选了几个按本人个人空间的，和在私聊里问助手一样。
    const from = o.space && o.space !== "*" && !o.space.includes(",") ? o.space : personalSpaceId(who(req));
    const only = o.kinds?.split(","), plan = await planFor(app, { spaceId: from, asked: only });
    const found = await visibleHits(app, who(req), await search(app, o.q, { ...plan, userId: who(req), spaces, only, limit: o.limit ?? 30, perSource: 2, visible: await hitFilter(app, who(req), entryOf), entries: true }), entryOf);
    // 看不到的空间怎么设的不说。
    const gaps = !permitted || permitted.includes(from) ? planGaps(plan, only) : "";
    return { hits: await presentHits(app, found, o.q), branch, ...(gaps && { gaps }) };
  }));
}
