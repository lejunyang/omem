import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { createAsk, registerAskAction } from "../agents/asks.ts";
import type { ToolContext } from "../agents/tools.ts";
import type { App } from "../core/app.ts";
import { one } from "../core/db.ts";
import { getSpace, listSpaces, siteRepository, updateSpace, type Space } from "../core/spaces.ts";
import { accessibleSpaces, OWNER } from "../core/users.ts";
import { HttpError } from "../core/util.ts";
import { hostCandidates, siteQuerySchema } from "./hosts.ts";
import { browserSiteSchema, siteKey, type BrowserSite } from "./site-settings.ts";
import { listMockSets, parseMock } from "./store.ts";

const configured = (space: Space) => (space.settings.browserSites ?? []) as BrowserSite[];
const environments = { dev: "开发", staging: "预发", prod: "线上" };
const proposalSchema = browserSiteSchema.extend({
  space: z.string().min(1).max(100),
  evidence: z.string().trim().min(1).max(2000).describe("为什么页面属于这个空间或仓库，给出查到的代码位置或页面线索"),
});

export type BrowserSiteMatch = { space: string; repo: string | null; host: string; source: "settings" | "mock"; pathPrefix?: string; environment?: BrowserSite["environment"] };

/** Most specific host, then longest matching path. Equal-ranked distinct destinations require a choice. */
export function resolveBrowserSite(app: App, userId: string, url: string): BrowserSiteMatch[] {
  const page = URL.parse(url);
  if (!page || !["https:", "http:"].includes(page.protocol)) throw new HttpError(400, "请输入 HTTP 或 HTTPS 页面地址");
  const { hostname: site, pathname: path } = page;
  parseMock(siteQuerySchema, { site, path });
  const hosts = hostCandidates(site);
  const allowed = accessibleSpaces(app, userId);
  const visible = new Map(listSpaces(app).filter(s => !allowed || allowed.includes(s.id)).map(s => [s.id, s]));
  const matches = new Map<string, BrowserSiteMatch>();
  let bestHost = Infinity;
  let bestPath = -1;
  function consider(space: Space, repo: string | null, match: Omit<BrowserSiteMatch, "space" | "repo">) {
    const rank = hosts.indexOf(match.host);
    const prefix = (match.pathPrefix ?? "/").replace(/\/+$/, "");
    if (rank < 0 || (path !== match.pathPrefix && !path.startsWith(prefix + "/"))) return;
    if (rank > bestHost || (rank === bestHost && prefix.length < bestPath)) return;
    if (rank < bestHost || prefix.length > bestPath) matches.clear();
    bestHost = rank;
    bestPath = prefix.length;
    const target = visible.get(repo ?? space.id);
    const repoId = target?.kind === "repo" && (target.id === space.id || target.parentId === space.id) ? target.id : null;
    matches.set(JSON.stringify([space.id, repoId]), { space: space.id, repo: repoId, ...match });
  }
  for (const space of visible.values()) {
    for (const { repo, ...rule } of configured(space)) consider(space, repo ?? null, { ...rule, source: "settings" });
  }
  if (!matches.size) {
    let after: string | undefined;
    do {
      const sets = listMockSets(app, { spaces: allowed ?? undefined, site, path, after });
      for (const set of sets) {
        const space = visible.get(set.space);
        if (space) for (const rule of set.sites) consider(space, set.repo, { ...rule, source: "mock" });
      }
      after = sets.length === 100 ? sets[sets.length - 1].id : undefined;
    } while (after);
  }
  return [...matches.values()];
}

function alreadyBound(app: App, space: Space, binding: BrowserSite) {
  const current = configured(space).find(s => siteKey(s) === siteKey(binding));
  if (!current) return false;
  if (siteRepository(app, space, current) !== siteRepository(app, space, binding) || current.environment !== binding.environment)
    throw new HttpError(409, "这个主机和路径已有其他绑定，请在空间设置里核对");
  return true;
}

function addBinding(app: App, space: Space, binding: BrowserSite) {
  if (alreadyBound(app, space, binding)) return;
  updateSpace(app, space.id, { settings: { ...space.settings, browserSites: [...configured(space), binding] } });
}

const action = "link-browser-site";
registerAskAction(action, (app, ask, context) => {
  if (ask.userId !== OWNER || ask.answeredBy !== OWNER) throw new HttpError(403, "只有本人可以确认站点归属");
  if (!ask.approved) return "已放弃绑定站点。";
  const { space, evidence: _evidence, ...binding } = parseMock(proposalSchema, context.proposal);
  addBinding(app, getSpace(app, space), binding);
  return `已将 ${siteKey(binding)} 绑定到空间 ${space}。`;
});

export const linkSiteTool = {
  name: "link_site",
  description: "根据代码或页面线索提议站点归属。本人确认后，主机、环境和对应仓库写入空间设置。",
  write: true,
  schema: proposalSchema,
  handler(ctx: ToolContext, proposal: z.output<typeof proposalSchema>) {
    if ((ctx.userId ?? OWNER) !== OWNER) throw new HttpError(403, "只有本人的助理能提议绑定站点");
    const { space: id, evidence, ...binding } = proposal;
    if ((ctx.spaces && !ctx.spaces.includes(id)) || (ctx.writable && !ctx.writable.includes(id))
      || (binding.repo && ctx.spaces && !ctx.spaces.includes(binding.repo))) throw new HttpError(403, "目标空间或仓库超出本次运行范围");
    const space = getSpace(ctx.app, id);
    if (space.kind === "worktree") throw new HttpError(400, "请选择长期保留的空间");
    const repo = siteRepository(ctx.app, space, binding);
    if (alreadyBound(ctx.app, space, binding)) return "这个站点已绑定。";
    const key = JSON.stringify([id, siteKey(binding), repo, binding.environment]);
    const pending = one<{ id: string }>(ctx.app.db, "select id from asks where user_id=? and status='pending' and json_extract(context,'$.handler')=? and json_extract(context,'$.bindingKey')=?", OWNER, action, key);
    if (pending) return `这项绑定正在等本人确认（${pending.id}）。`;
    const ask = createAsk(ctx.app, {
      runId: ctx.runId, conversationId: null, userId: OWNER, kind: "approval", allowText: false,
      question: [`将 ${siteKey(binding)} 绑定到「${space.name}」吗？`, repo && `仓库：${getSpace(ctx.app, repo).name}`,
        binding.environment && `环境：${environments[binding.environment]}`, `判断依据：${evidence}`].filter(Boolean).join("\n\n"),
      context: { handler: action, proposal, bindingKey: key },
    });
    return `等待本人确认绑定（${ask.id}）。`;
  },
};

export function registerSiteRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  server.get("/api/browser/site", async req => {
    const { url } = parseMock(z.object({ url: z.string().min(1).max(8192) }), req.query);
    return { matches: resolveBrowserSite(app, who(req), url) };
  });
  server.post("/api/spaces/:id/sites", async req => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人可以修改站点设置");
    const space = getSpace(app, (req.params as { id: string }).id);
    addBinding(app, space, parseMock(browserSiteSchema, req.body));
    return configured(getSpace(app, space.id));
  });
  server.delete("/api/spaces/:id/sites", async req => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人可以修改站点设置");
    const space = getSpace(app, (req.params as { id: string }).id);
    const target = parseMock(browserSiteSchema.pick({ host: true, pathPrefix: true }), req.query);
    const browserSites = configured(space).filter(s => siteKey(s) !== siteKey(target));
    updateSpace(app, space.id, { settings: { ...space.settings, browserSites } });
    return browserSites;
  });
}
