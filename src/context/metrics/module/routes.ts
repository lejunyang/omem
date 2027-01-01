import { seqMap } from "../../../core/seq.ts";
import { itemScope } from "../../items/access.ts";
import { spacesWithCapability } from "../../../kernel/identity/capabilities.ts";
import { restrictedSourceFilter } from "../../../kernel/identity/visibility.ts";
import { itemAccess, requireItem } from "../../items/access.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { can, isOwner } from "../../../kernel/identity/permissions.ts";
import { all, tx } from "../../../core/db.ts";
import { HttpError, json } from "../../../core/util.ts";
import { metricProviders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import { getItem } from "../../items/store.ts";
import { visibleBranchIds } from "../../items/members/member-work.ts";
import { rootOf } from "../../items/tree.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { listDefinitions } from "../definitions.ts";
import { wakeScripts } from "../../../kernel/runs/script-watch.ts";
import { nextTake } from "../collect.ts";
import { changeOf, defineMetric, latestOf, listMetrics, metricPoints, metricTable, metricViewSchema, readMetric, requireMetric, tileSeries, type Metric } from "../metrics.ts";
import { ofBasis } from "../basis.ts";
import { trialThreshold } from "../trial.ts";
import { metricScriptSchema, saveMetric, scriptVersion, takeByScript, takeText } from "../script-take.ts";

/**
 * Metrics on the web: the list (an item's and those under it, a 关注's, or all one may read), one metric
 * with its points and the charts its view draws, the work files behind them (catalog, observation plans,
 * collection notes, reports), and a person keeping, changing or dropping a metric. Background collection is in
 * src/context/metrics/collect.ts.
 */
export function registerMetricRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const readable = (req: FastifyRequest) => spacesWithCapability(app, who(req), "metrics.view");
  const visibleBranch = async (id: string, req: FastifyRequest) => {
    const user = who(req);
    return visibleBranchIds(app, await requireItem(app, id, user, "read"), user);
  };
  server.get("/api/metrics/providers", async (req) => {
    const spaces = await readable(req);
    return [...metricProviders].filter(([, entry]) => !entry.spaces.length || !spaces || entry.spaces.some(id => spaces.includes(id)))
      .map(([id, { def }]) => ({ id, label: def.label, querySchema: z.toJSONSchema(def.querySchema, { io: "input" }) }));
  });

  // The owner's saved scripts, to pick one that takes a metric; nobody else runs or sees them.
  server.get("/api/metrics/scripts", async (req) => (await isOwner(app, who(req)) ? await wakeScripts()?.list(app) ?? [] : []));
  /** How the script's takes went, for its owner; another reader learns only that a script takes it. */
  const shown = async (m: Metric, userId: string) => {
    const { take, script, ...rest } = m;
    if (!script) return rest;
    if (!await isOwner(app, userId)) return { ...rest, ...(rest.lastError ? { lastError: "脚本没取成" } : {}), script: { name: script.name } };
    const lib = wakeScripts();
    return { ...rest, script, take: take && { ...take, recent: take.recent.map((t) => ({ ...t, words: takeText(t) })) }, scriptState: await scriptVersion(app, m) ? "ready" : await lib?.proposed(app, script.name) ? "waiting" : "gone" };
  };

  server.get("/api/metrics", async (req) => {
    const q = z.object({ item: z.string().optional(), context: z.string().optional(), source: z.string().optional(), dropped: z.string().optional() }).parse(req.query ?? {});
    // An item's metrics are its own and those of the items under it (a line shows its requirements').
    const itemIds = q.item ? await visibleBranch(q.item, req) : undefined;
    const root = q.item ? await getItem(app, await rootOf(app, q.item)) : null;
    const visibleRoot = root && await itemAccess(app, who(req), root, "read") ? root.id : null;
    const list = (await listMetrics(app, { itemIds, contextId: q.context, spaces: await readable(req), includeDropped: q.dropped === "1" })).filter((m) => !q.source || m.source === q.source);
    const scope = await itemScope(app, who(req));
    const items = new Map((await all<{ id: string; title: string }>(app.db, `with recursive ancestors(id) as (
      select value from json_each(?) union select i.parent_id from items i join ancestors a on a.id=i.id where i.parent_id is not null
    ) select id,title from items where id in (select id from ancestors)
      and (? is null or space_id in (select value from json_each(?)))
      and (? is null or user_id=? or space_id in (select value from json_each(?)))`,
      JSON.stringify(list.map(m => m.itemId).filter(Boolean)), scope.spaceIds ? 1 : null, JSON.stringify(scope.spaceIds ?? []),
      scope.userId ?? null, scope.userId ?? null, JSON.stringify(scope.sharedSpaces ?? []))).map(r => [r.id, r.title]));
    const planId = (ref: string | null) => ref?.match(/^src:([\w-]+)/)?.[1] ?? "";
    const sourceSpaces = await spacesWithCapability(app, who(req), "sources.view");
    const filter = await restrictedSourceFilter(app, who(req));
    const plans = new Map((await all<{ id: string; title: string }>(app.db, `select id,title from sources where id in (select value from json_each(?))
      and deleted_at is null and ${filter.sql} and (? is null or space_id in (select value from json_each(?)))
      and (?='owner' or kind!='doc' or json_extract(meta,'$.documentId') is null or (visibility!='lark-access' and not exists (
        select 1 from spaces s where s.id=sources.space_id and json_extract(s.settings,'$.larkAccess')))
        or exists(select 1 from source_access a where a.user_id=? and a.source_id=sources.id and a.allowed=1 and a.checked_at>?))`,
      JSON.stringify(list.map(m => planId(m.planRef))), ...filter.params, sourceSpaces ? 1 : null, JSON.stringify(sourceSpaces ?? []),
      who(req), who(req), new Date(Date.now() - 86400000).toISOString())).map(row => [row.id, row]));
    // The last six weeks of points, enough for a tile's course however many ways a metric is split.
    const since = new Date(Date.now() - 42 * 86400_000).toISOString();
    return seqMap(list, async (m) => {
      const pts = ofBasis(m, await metricPoints(app, m.id, { since, limit: 4000 }));
      const fig = tileSeries(m, pts);
      // Which matter, and which work line above it, the metric watches: the data page groups by the line.
      const line = q.item ? visibleRoot : m.itemId ? await rootOf(app, m.itemId) : null;
      return {
        ...await shown(m, who(req)), change: changeOf(m, fig.values.map((value) => ({ value }))), spark: fig.values.slice(-30), figure: fig.name, groups: fig.groups, latest: latestOf(metricTable(m, pts)), points: pts.length, nextAt: await nextTake(app, m),
        plan: plans.get(planId(m.planRef)) ?? null, itemTitle: items.get(m.itemId ?? "") ?? null, lineId: line && items.has(line) ? line : null, lineTitle: items.get(line ?? "") ?? null,
      };
    });
  });

  // The work files behind the metrics: the data-source catalog, observation plans, collection notes (paths
  // under 数据/ or 观测/, as the built-in skills data-sources and observation-plan write them), and reports:
  // files under 数据/报表/, or any work file with a ```chart block (drawn on the page). `item`: the files
  // linked to that item or to one under it.
  server.get("/api/metrics/files", async (req) => {
    const q = z.object({ item: z.string().optional(), space: z.string().min(1).optional() }).parse(req.query ?? {});
    const spaces = await readable(req);
    const under = q.item ? new Set(await visibleBranch(q.item, req)) : null;
    const filter = await restrictedSourceFilter(app, who(req));
    const sources = await spacesWithCapability(app, who(req), "sources.view");
    const shared = spaces ? spaces.filter(id => !sources || sources.includes(id)) : sources;
    const allowed = q.space ? [q.space].filter(id => !shared || shared.includes(id)) : shared;
    if (allowed?.length === 0) return [];
    const rows = await all<{ id: string; title: string; uri: string; space_id: string; meta: string; updated_at: string; charts: number }>(
      app.db,
      `select id, title, uri, space_id, meta, updated_at, instr(text, '\`\`\`chart') > 0 charts from sources
       where kind = 'work' and deleted_at is null and ${filter.sql} ${allowed ? "and space_id in (select value from json_each(?))" : ""} and uri not like 'work/数据/口径/%' and (uri like 'work/数据/%' or uri like 'work/观测/%' or instr(text, '\`\`\`chart') > 0) order by updated_at desc limit 300`, ...filter.params, ...(allowed ? [JSON.stringify(allowed)] : []),
    );
    // Collection notes must never push the only definition for a table out of the catalog.
    const definitions = await listDefinitions(app, allowed ?? null, who(req));
    const files = rows.filter(r => !closedClassOf("sources", { kind: "work", uri: r.uri })).map(r => {
      const path = r.uri.replace(/^work\//, "");
      const kind = /数据源目录/.test(path) ? "catalog" : /^观测\//.test(path) ? "plan" : /^数据\/报表\//.test(path) || r.charts ? "report" : "note";
      const meta = json<{ links?: { item?: string }; process?: boolean }>(r.meta, {});
      return {
        id: r.id, title: r.title, path, kind, charts: !!r.charts, spaceId: r.space_id, itemId: meta.links?.item ?? null, updatedAt: r.updated_at, process: !!meta.process,
      };
    });
    const entries = definitions.map(d => ({
      id: d.id, title: d.object, path: d.path, kind: "definition", charts: false, spaceId: d.spaceId, itemId: d.item, updatedAt: d.updatedAt,
      ...(d.table && { tableName: d.table.name, nameIssues: d.nameIssues }), aliases: d.aliases,
      ...(d.restricted && { restricted: true }),
      system: d.system || "其他", layout: d.layout, lastConfirmed: d.lastConfirmed, unsettled: d.unsettled.length, uses: d.uses,
    }));
    return [...files, ...entries].filter(f => !under || (f.itemId !== null && under.has(f.itemId)));
  });

  /** One metric to look at, by its id in the address. */
  const visible = async (req: FastifyRequest) => {
    const m = await requireMetric(app, (req.params as { id: string }).id), spaces = await readable(req);
    if (spaces && !spaces.includes(m.spaceId)) throw new HttpError(404, "没有这个指标");
    return m;
  };
  // Another threshold, or another figure to compare with, tried on the last month while the form is open.
  server.get("/api/metrics/:id/trial", async (req) => {
    const m = await visible(req);
    const q = z.object({ threshold: z.coerce.number().min(0.01).max(10), baseline: z.union([z.literal(""), z.coerce.number()]) }).parse(req.query ?? {});
    return trialThreshold(app, m, { threshold: q.threshold, baseline: q.baseline === "" ? undefined : q.baseline });
  });

  server.get("/api/metrics/:id", async (req) => {
    const m = await visible(req);
    const q = z.object({ days: z.coerce.number().int().min(1).max(365).optional() }).parse(req.query ?? {});
    const r = await readMetric(app, m.id, { days: q.days });
    return { ...r, metric: await shown(r.metric, who(req)) };
  });

  // The script now, instead of at its time.
  server.post("/api/metrics/:id/take", async (req) => {
    const m = await requireMetric(app, (req.params as { id: string }).id), userId = who(req);
    if (!await can(app, userId, "metrics.edit", m.spaceId)) throw new HttpError(403, "不能改这个指标");
    if (!await isOwner(app, userId)) throw new HttpError(403, "脚本以本人的登录执行，只有本人能现在取一次");
    const t = await takeByScript(app, m.id);
    if (!t) throw new HttpError(409, "现在不能用脚本取：指标停了，或者脚本不在预查库里");
    return { ...t, words: takeText(t) };
  });

  // Several proposals decided at once (a group, or all of them): kept, or dropped with an optional word why.
  // All or nothing: a metric one may not change stops the batch before any write.
  server.post("/api/metrics/decide", async (req) => {
    const b = z.object({ ids: z.array(z.string().min(1)).min(1).max(200), status: z.enum(["active", "dropped"]), note: z.string().trim().max(300).optional() }).safeParse(req.body ?? {});
    if (!b.success) throw new HttpError(400, `参数错误：${b.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
    const ms = await seqMap([...new Set(b.data.ids)], (id) => requireMetric(app, id));
    const userId = who(req);
    for (const m of ms) {
      if (!await can(app, userId, "metrics.edit", m.spaceId)) throw new HttpError(403, "不能修改所选指标");
    }
    const done = await tx(app.db, () => seqMap(ms, (m) => defineMetric(app, { id: m.id, name: m.name, status: b.data.status, ...(b.data.note ? { ownerNote: b.data.note } : {}) }, { by: "owner", userId })));
    return { changed: done.map((m) => ({ id: m.id, status: m.status })) };
  });

  // Keep (status active), drop (dropped, with an optional word why), pause, or change what it is and how it is drawn.
  server.put("/api/metrics/:id", async (req) => {
    const m = await requireMetric(app, (req.params as { id: string }).id);
    if (!await can(app, who(req), "metrics.edit", m.spaceId)) throw new HttpError(403, "不能改这个指标");
    const b = z.object({
      name: z.string().trim().min(2).max(120).optional(),
      providerId: z.string().min(1).nullable().optional(),
      providerQuery: z.unknown().optional(),
      query: z.string().max(4000).optional(),
      script: metricScriptSchema.nullable().optional(),
      acceptDiff: z.boolean().optional(),
      basisChanged: z.boolean().optional(),
      unit: z.string().trim().max(20).optional(),
      why: z.string().trim().max(300).optional(),
      description: z.string().max(2000).optional(),
      schedule: z.enum(["none", "hourly", "daily", "weekly"]).optional(),
      threshold: z.number().min(0.01).max(10).optional(),
      baseline: z.number().finite().nullable().optional(),
      direction: z.enum(["up-good", "down-good", "neutral"]).optional(),
      status: z.enum(["active", "paused", "dropped"]).optional(),
      view: metricViewSchema.nullable().optional(),
      note: z.string().trim().max(300).optional(),
    }).safeParse(req.body ?? {});
    if (!b.success) throw new HttpError(400, `参数错误：${b.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
    // Changes to text sent to the collector bind the next round to this editor's account.
    const { note, name, ...rest } = b.data;
    const { metric, note: said } = await saveMetric(app, { id: m.id, name: name ?? m.name, ...rest, ...(note !== undefined ? { ownerNote: note } : {}) }, { by: "owner", userId: who(req) });
    return { ...await shown(metric, who(req)), ...(said ? { said } : {}) };
  });
}
