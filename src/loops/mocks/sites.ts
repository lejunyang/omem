import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { createAsk, registerAskAction } from "../../kernel/asks/asks.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { getSpace, siteRepository, updateSpace, type Space } from "../../core/spaces.ts";
import { accessibleSpaces, OWNER } from "../../core/users.ts";
import { requirePerm } from "../../kernel/identity/permissions.ts";
import { inScope } from "../../kernel/tools/scope.ts";
import { HttpError } from "../../core/util.ts";
import { hostCandidates, siteQuerySchema } from "./hosts.ts";
import { browserSiteSchema, siteKey, type BrowserSite } from "./site-settings.ts";
import { parseMock } from "./store.ts";

const configured = (space: Space) => (space.settings.sites ?? []) as BrowserSite[];
const environments = { dev: "开发", staging: "预发", prod: "线上" };
const proposalSchema = browserSiteSchema.extend({
  space: z.string().min(1).max(100),
  evidence: z.string().trim().min(1).max(2000).describe("为什么页面属于这个空间或仓库，给出查到的代码位置或页面线索"),
});

export type BrowserSiteMatch = { space: string; repo: string | null; host: string; source: "settings" | "mock"; pathPrefix?: string; environment?: BrowserSite["environment"] };

/** Most specific host, then longest matching path. Equal-ranked distinct destinations require a choice. */
export async function resolveBrowserSite(app: App, userId: string, url: string): Promise<BrowserSiteMatch[]> {
  const page = URL.parse(url);
  if (!page || !["https:", "http:"].includes(page.protocol)) throw new HttpError(400, "请输入 HTTP 或 HTTPS 页面地址");
  const { hostname: site, pathname: path } = page;
  parseMock(siteQuerySchema, { site, path });
  const hosts = JSON.stringify(hostCandidates(site));
  const allowed = await accessibleSpaces(app, userId);
  const spaces = JSON.stringify(allowed);
  async function lookup(source: "settings" | "mock") {
    // Only configured spaces are in the partial index. Set lookups start at the host index
    // and use only metadata, even when many sets share a domain.
    // "pathPrefix" keeps its case: an unquoted alias folds to lowercase in PostgreSQL and the caller reads pathPrefix.
    const candidates = source === "settings"
      ? `select s.id space, rule.value->>'repo' repo, rule.value->>'host' host,
           rule.value->>'pathPrefix' "pathPrefix", rule.value->>'environment' environment
         from spaces s indexed by spaces_with_mock_sites, json_each(s.settings,'$.sites') rule
         where json_type(s.settings,'$.sites')='array' and s.kind!='worktree'`
      : `select m.space_id space,m.repo,ms.host_pattern host,nullif(ms.path_prefix,'/') "pathPrefix",null environment
         from mock_set_sites ms join mock_sets m on m.id=ms.set_id
         join spaces s on s.id=m.space_id where m.status='active' and s.kind!='worktree'`;
    const rows = await all<{space: string; repo: string | null; host: string; pathPrefix: string | null; environment: BrowserSite["environment"] | null}>(app.db,
      `with candidates as (${candidates}), ranked as (
         select c.space,r.id repo,c.host,c."pathPrefix",c.environment,
           dense_rank() over (order by h.key,length(rtrim(coalesce(c."pathPrefix",'/'),'/')) desc) rank
         from json_each(?) h join candidates c on c.host=h.value
         left join spaces r on r.id=coalesce(c.repo,c.space) and r.kind='repo' and (r.id=c.space or r.parent_id=c.space)
           and (? or r.id in (select value from json_each(?)))
         where (? or c.space in (select value from json_each(?))) and
           (c."pathPrefix" is null or c."pathPrefix"='/' or ?=c."pathPrefix" or instr(?,rtrim(c."pathPrefix",'/')||'/')=1)
       ), best as (
         -- One row per space and repository: the equal-ranked rules are the same host with equally
         -- long prefixes, so the prefix text only makes the pick repeatable (SQLite used to let
         -- GROUP BY choose any of them).
         select space,repo,host,"pathPrefix",environment,
           row_number() over (partition by space,repo order by coalesce("pathPrefix",'')) n
         from ranked where rank=1
       ) select space,repo,host,"pathPrefix",environment from best where n=1 order by space,repo`, hosts, Number(allowed === null), spaces, Number(allowed === null), spaces, path, path);
    return rows.map(({ pathPrefix, environment, ...row }) => ({ ...row, source,
      ...(pathPrefix ? { pathPrefix } : {}), ...(environment ? { environment } : {}) }));
  }
  const configuredMatches = await lookup("settings");
  return configuredMatches.length ? configuredMatches : await lookup("mock");
}

async function alreadyBound(app: App, space: Space, binding: BrowserSite) {
  const current = configured(space).find(s => siteKey(s) === siteKey(binding));
  if (!current) return false;
  if (await siteRepository(app, space, current.repo) !== await siteRepository(app, space, binding.repo) || current.environment !== binding.environment)
    throw new HttpError(409, "这个主机和路径已有其他绑定，请在空间设置里核对");
  return true;
}

async function addBinding(app: App, space: Space, binding: BrowserSite) {
  if (await alreadyBound(app, space, binding)) return;
  await updateSpace(app, space.id, { settings: { ...space.settings, sites: [...configured(space), binding] } });
}

const action = "link-browser-site";
registerAskAction(action, async (app, ask, context) => {
  if (ask.answeredBy !== ask.userId) throw new HttpError(403, "只有原提议人可以确认站点归属");
  if (!ask.approved) return "已放弃绑定站点。";
  const { space, evidence: _evidence, ...binding } = parseMock(proposalSchema, context.proposal);
  await requirePerm(app, ask.userId, "space.manage", space);
  if (binding.repo) await requirePerm(app, ask.userId, "space.read", binding.repo);
  await addBinding(app, await getSpace(app, space), binding);
  return `已将 ${siteKey(binding)} 绑定到空间 ${space}。`;
});

export const linkSiteTool = {
  name: "link_site",
  description: "根据代码或页面线索提议站点归属。本人确认后，主机、环境和对应仓库写入空间设置。",
  write: true,
  schema: proposalSchema,
  async handler(ctx: ToolContext, proposal: z.output<typeof proposalSchema>) {
    const { space: id, evidence, ...binding } = proposal;
    await inScope(ctx, id, "站点归属", "space.manage");
    if (binding.repo) await requirePerm(ctx.app, ctx.userId, "space.read", binding.repo);
    if ((ctx.spaces && !ctx.spaces.includes(id)) || (ctx.writable && !ctx.writable.includes(id))
      || (binding.repo && ctx.spaces && !ctx.spaces.includes(binding.repo))) throw new HttpError(403, "目标空间或仓库超出本次运行范围");
    const space = await getSpace(ctx.app, id);
    if (space.kind === "worktree") throw new HttpError(400, "请选择长期保留的空间");
    const repo = await siteRepository(ctx.app, space, binding.repo);
    if (await alreadyBound(ctx.app, space, binding)) return "这个站点已绑定。";
    const key = JSON.stringify([id, siteKey(binding), repo, binding.environment]);
    const pending = await one<{ id: string }>(ctx.app.db, "select id from asks where user_id=? and status='pending' and json_extract(context,'$.handler')=? and json_extract(context,'$.bindingKey')=?", ctx.userId, action, key);
    if (pending) return `这项绑定正在等本人确认（${pending.id}）。`;
    const ask = await createAsk(ctx.app, {
      runId: ctx.runId, conversationId: null, userId: ctx.userId, kind: "approval", allowText: false,
      question: [`将 ${siteKey(binding)} 绑定到「${space.name}」吗？`, repo && `仓库：${(await getSpace(ctx.app, repo)).name}`,
        binding.environment && `环境：${environments[binding.environment]}`, `判断依据：${evidence}`].filter(Boolean).join("\n\n"),
      context: { handler: action, proposal, bindingKey: key },
    });
    return `等待本人确认绑定（${ask.id}）。`;
  },
};

export function registerSiteRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  server.get("/api/browser/site", async req => {
    const { url } = parseMock(z.object({ url: z.string().min(1).max(8192) }), req.query);
    return { matches: await resolveBrowserSite(app, who(req), url) };
  });
  server.post("/api/spaces/:id/sites", async req => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人可以修改站点设置");
    const space = await getSpace(app, (req.params as { id: string }).id);
    await addBinding(app, space, parseMock(browserSiteSchema, req.body));
    return configured(await getSpace(app, space.id));
  });
  server.delete("/api/spaces/:id/sites", async req => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人可以修改站点设置");
    const space = await getSpace(app, (req.params as { id: string }).id);
    const target = parseMock(browserSiteSchema.pick({ host: true, pathPrefix: true }), req.query);
    const browserSites = configured(space).filter(s => siteKey(s) !== siteKey(target));
    await updateSpace(app, space.id, { settings: { ...space.settings, sites: browserSites } });
    return browserSites;
  });
}
