import { dbAfter } from "../../../core/db.ts";
import { z } from "zod";
import { listBrowserWatches } from "../../../adapters/remote/watch/watches.ts";
import type { App } from "../../../core/app.ts";
import { accessibleSpaces, OWNER, scopeFor } from "../../../core/users.ts";
import { spacesWithCapability } from "../../../kernel/identity/capabilities.ts";
import { can, isOwner, spacesWith } from "../../../kernel/identity/permissions.ts";
import { visibleHits } from "../../../kernel/identity/visibility.ts";
import { privateReader } from "../../../kernel/identity/visibility/private.ts";
import { skillsOutsideScope } from "../../../kernel/agent/prompt/specs.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { browserContentQuery, normalizeBrowserUrl } from "./browser-url.ts";
import { readProcess } from "../read-process.ts";
import { presentHits } from "../present.ts";
import { search } from "../search.ts";
import type { BrowserContextResult, BrowserRelated } from "./browser-context-query.ts";
import { closedClassRules } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";

export const browserContextSchema = z.object({
  url: z.string().min(1).max(2000).refine(s => normalizeBrowserUrl(s) !== null, "地址必须是 http(s) URL"),
  title: z.string().max(300).optional(),
  heading: z.string().max(300).optional(),
});
export const BROWSER_SEARCH_TIMEOUT_MS = 800;

/** Read-only context: local full-text search, no Agent, model, provider or query diagnostics. */
export async function browserContext(app: App, userId: string, input: z.infer<typeof browserContextSchema>): Promise<BrowserContextResult> {
  const permitted = await scopeFor(app, userId, await spacesWithCapability(app, userId, "search.use"));
  const scope = async (cap: "sources.view" | "wiki.view") => {
    const readable = await spacesWithCapability(app, userId, cap);
    return permitted === null ? readable : permitted.filter(id => readable === null || readable.includes(id));
  };
  // Reuse the worker warmed by the address lookup within the original budget for related results.
  const relatedDeadline = performance.now() + BROWSER_SEARCH_TIMEOUT_MS;
  // The recorded skills of the page's site: none while the skills module is off.
  const skills = moduleEnabled("skills");
  // Kinds that are off: only sent while something is.
  const off = { sources: closedClassRules("sources"), pages: closedClassRules("pages"), pagesOff: !contextActive("pages") };
  const closed = off.sources.length || off.pages.length || off.pagesOff ? { off } : {};
  const result = await readProcess(app).request<BrowserContextResult>({ op: "browser-context", url: input.url,
    scope: { sources: await scope("sources.view"), pages: await scope("wiki.view"), manages: await spacesWith(app, userId, "space.manage"), userId, privateOf: await privateReader(app, userId), ...closed },
    libraryDir: app.libraryDir, skills: skills && !!await can(app, userId, "agents.view"),
    outsideSkills: skills ? [...await skillsOutsideScope(app, undefined, await accessibleSpaces(app, userId))] : [],
  });
  const query = browserContentQuery(input.title, input.heading);
  const budget = relatedDeadline - performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hits = query && budget > 0 ? await Promise.race([
    search(app, query, { userId, spaces: permitted ?? undefined, only: ["pages", "memory"], limit: 30,
      routes: { vector: false, asks: false, symbol: false, plugins: false }, rerank: false, record: false,
    }).then(hits => dbAfter(async () => presentHits(app, await visibleHits(app, userId, hits), query))).catch(() => []),
    new Promise<[]>(resolve => { timer = setTimeout(() => resolve([]), budget); }),
  ]).finally(() => clearTimeout(timer)) : [];
  const cited = new Set(result.groups.flatMap(g => g.id === "wiki" ? g.items.map(p => p.id) : []));
  const items: BrowserRelated[] = hits.filter(h => !cited.has(h.id)).map(h => ({
    type: h.type as "page" | "memory", id: h.id, title: h.display.title, spaceId: h.spaceId, snippet: h.display.text,
    ...(h.type === "page" ? { slug: h.path } : { ref: `mem:${h.id}` }),
  }));
  if (items.length) {
    const index = result.groups.findIndex(g => g.id === "skills");
    result.groups.splice(index < 0 ? result.groups.length : index, 0, { id: "related", total: items.length, items: items.slice(0, 5) });
  }
  if (userId === OWNER && await isOwner(app, userId)) {
    const watches = (await listBrowserWatches(app, userId, input.url)).filter(w => permitted === null || permitted.includes(w.space));
    if (watches.length) result.groups.push({ id: "watches", total: watches.length, items: watches.slice(0, 5).map(w => ({
      type: "watch", id: w.id, title: w.label, label: w.label, state: w.state, paused: w.paused,
      url: w.url, locator: w.locator, condition: w.condition, intervalMinutes: w.intervalMinutes,
      lastChangedAt: w.lastChangedAt, spaceId: w.space, ruleId: w.ruleId,
    })) });
  }
  return result;
}
