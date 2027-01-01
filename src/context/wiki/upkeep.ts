/**
 * Keeping a space's wiki current without anyone asking. Two things are noticed from data the host
 * already has, and handed to the ordinary job machinery (runs, roles, the owner's AI settings):
 *
 *  - pages whose cited originals changed or went away → a `wiki-lint` run (role wiki-linter) for a
 *    bounded batch of them;
 *  - pages left at the top level or folders holding too many pages → a `wiki-organize` run
 *    (role wiki-organizer).
 *
 * The host only decides *when* and *how much*: a changed original must have been quiet for a
 * while, a page is not looked at again within a day, a space gets at most one automatic check
 * every few hours and a batch is capped. What to do about a page is the role's judgment.
 */
import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { spaceJobUser } from "../../kernel/identity/space-jobs.ts";
import { all, iterate, one, run, dbEvent } from "../../core/db.ts";
import { createRun } from "../../kernel/agent/run/runs.ts";
import { json } from "../../core/util.ts";
import { getSpace, listSpaces } from "../../core/spaces.ts";
import { backupOnly } from "../../kernel/base/node-mode.ts";
import { kindList } from "../../kernel/modules/plugins/catalog/formats.ts";
import type { SearchResult } from "../search/search-log.ts";
import { awaitsRewrite } from "../shared/erased.ts";
import { wikiWritesItself } from "./auto-writing.ts";
import { isWikiKnowledgePage } from "./checks.ts";
import { sectionRechecks } from "./outline/pages.ts";
import { listSections, readOutline } from "./outline/sections.ts";
import { inspectOrganization } from "./organize/inspect.ts";
import { organizationDue } from "./organize/batches.ts";
import { outlineHeld } from "./outline/state.ts";
import { APPEND_ONLY, changedPages, organizeNeeds, staleDetail, type Page } from "./store.ts";

/** The periodic check waits for the changed original to settle. */
export const SETTLE_MS = 30 * 60_000;
/** A page already looked at is not looked at again within this time, whatever changes. */
export const PAGE_COOLDOWN_MS = 24 * 3_600_000;
/** Minimum interval for periodic checks (manual checks count too). */
export const SPACE_GAP_MS = 3 * 3_600_000;
/** Pages per automatic check; the rest wait for the next one. */
export const BATCH = 10;
const IDLE_DAYS = 30;
/** Folder upkeep: a pass at most this often while there is work, and after a pass that moved nothing, a week. */
export const ORGANIZE_GAP_MS = 6 * 3_600_000;
export const ORGANIZE_IDLE_GAP_MS = 7 * 86_400_000;
export { APPEND_ONLY };

type Checked = Record<string, string>;
const key = (spaceId: string) => `wiki-checked:${spaceId}`;
const readChecked = async (app: App, spaceId: string): Promise<Checked> => json<Checked>((await one<{ value: string }>(app.db, "select value from kv where key = ?", key(spaceId)))?.value, {});
async function writeChecked(app: App, spaceId: string, checked: Checked) {
  const live = new Set((await all<{ slug: string }>(app.db, "select slug from pages where space_id = ?", spaceId)).map(p => p.slug));
  const keep = Object.fromEntries(Object.entries(checked).filter(([slug]) => live.has(slug)));
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key(spaceId), JSON.stringify(keep));
}

/** 用已有的引用状态判定。材料变化后才搜到这页，要等打开才查，单是命中不能让下一轮巡检把它排进去。 */
async function idlePages(app: App, at: number, spaceId?: string, slug?: string) {
  const since = new Date(at - IDLE_DAYS * 86_400_000).toISOString();
  const changed = await changedPages(app, spaceId, { since: since.slice(0, 10), slug });
  const waiting = new Map<string, { id: string; spaceId: string; slug: string; title: string; at: string }>();
  for (const p of changed) {
    if (!isWikiKnowledgePage(p.spaceId, p.slug, p.kind)) continue;
    const first = p.sources.reduce((a, b) => a.updatedAt < b.updatedAt ? a : b);
    waiting.set(`page:${p.id}`, { id: p.id, spaceId: p.spaceId, slug: p.slug, title: p.title, at: first.updatedAt });
  }
  if (!waiting.size) return [];
  const prefix = spaceId ? `${spaceId}/${slug ?? ""}` : "";
  for await (const log of iterate<{ at: string; results: string }>(app.db,
    "select at, results from search_log where at >= ? and results like ?", since, `%"page:${prefix}%`)) {
    for (const { ref } of JSON.parse(log.results) as SearchResult[]) {
      const page = waiting.get(ref);
      if (page && log.at <= page.at) waiting.delete(ref);
    }
    if (!waiting.size) break;
  }
  return [...waiting.values()];
}

/**
 * Pages worth an automatic check right now: a cited original changed (or was deleted), it has been
 * quiet for SETTLE_MS, the page has not been looked at within PAGE_COOLDOWN_MS. Oldest change first.
 * `settled: false` leaves out the quiet-time condition: the pages that will be checked once it has passed.
 */
export async function pagesToCheck(app: App, spaceId: string, at = Date.now(), opts: { settled?: boolean } = {}) {
  const checked = await readChecked(app, spaceId);
  const candidates = new Map<string, { slug: string; since: number; note?: string }>();
  const kinds = kindList(spaceId).filter(k => k.upkeep);
  const policies = new Map(kinds.map(k => [k.kind, k.upkeep!]));
  const custom = kinds.length ? await all<{ slug: string; kind: string; updated_at: string }>(app.db,
    `select slug, kind, updated_at from pages where space_id = ? and kind in (${kinds.map(() => "?").join(",")})`, spaceId, ...policies.keys()) : [];
  const skipChanged = new Set<string>();
  for (const page of custom) {
    const policy = policies.get(page.kind)!;
    if (policy.onSourcesChanged === false) skipChanged.add(page.slug);
    const last = Math.max(Date.parse(page.updated_at), Date.parse(checked[page.slug]) || 0);
    if (policy.everyDays && at - last >= policy.everyDays * PAGE_COOLDOWN_MS) {
      candidates.set(page.slug, { slug: page.slug, since: last, note: `已到页面类型规定的 ${policy.everyDays} 天复查周期` });
    }
  }
  for (const p of await sectionRechecks(app, spaceId, checked, at)) if (!candidates.has(p.slug)) candidates.set(p.slug, p);
  for (const p of await staleDetail(app, spaceId)) {
    if (skipChanged.has(p.slug) || candidates.has(p.slug)) continue;
    const relevant = p.sources.filter((s) => s.deleted || !APPEND_ONLY.has(s.kind));
    if (!relevant.length) continue;
    if (opts.settled !== false && relevant.some((s) => !s.deleted && at - Date.parse(s.updatedAt) < SETTLE_MS)) continue;
    const last = checked[p.slug] ? Date.parse(checked[p.slug]) : 0;
    if (at - last < PAGE_COOLDOWN_MS) continue;
    candidates.set(p.slug, { slug: p.slug, since: Math.min(...relevant.map((s) => Date.parse(s.updatedAt))) });
  }
  // One with paragraphs covered for a deletion is written again on its own (context/erasure/rewrite.ts).
  for (const { slug } of await all<{ slug: string }>(app.db, `select slug from pages where space_id = ? and ${awaitsRewrite("page", "pages.id")}`, spaceId)) candidates.delete(slug);
  return [...candidates.values()].sort((a, b) => a.since - b.since);
}

const busy = async (app: App, kind: string, spaceId: string) => !!await one(app.db, "select 1 from runs where kind = ? and space_id = ? and status in ('queued','running')", kind, spaceId);
const lastRun = (app: App, kind: string, spaceId: string) => one<{ at: string; output: string | null; status: string }>(app.db, "select created_at at, output, status from runs where kind = ? and space_id = ? order by created_at desc limit 1", kind, spaceId);

async function pendingChecks(app: App, spaceId: string) {
  return (await all<{ input: string }>(app.db, "select input from runs where kind = 'wiki-lint' and space_id = ? and status in ('queued','running')", spaceId))
    .map(r => JSON.parse(r.input) as { pages?: string[]; recheck?: { page: string }[]; onUse?: boolean });
}

/** 目录同步会立即巡检，和定时巡检一样跳过闲置页。已因打开而排队的页也留给原运行。 */
export async function syncLintPages(app: App, spaceId: string, pages: string[]) {
  const skip = new Set((await idlePages(app, Date.now(), spaceId)).map(p => p.slug));
  for (const check of await pendingChecks(app, spaceId)) if (check.onUse) skip.add(check.pages![0]);
  return pages.filter(slug => !skip.has(slug));
}

export async function waitingForUse(app: App, spaces: string[] | null) {
  const at = Date.now();
  const enabled = new Set((await listSpaces(app)).filter(s => (!spaces || spaces.includes(s.id)) && s.settings.autoLint !== false).map(s => s.id));
  const waiting = (await idlePages(app, at, spaces?.length === 1 ? spaces[0] : undefined)).filter(p => enabled.has(p.spaceId));
  const checked = new Map(await seqMap([...new Set(waiting.map(p => p.spaceId))], async id => [id, await readChecked(app, id)]));
  return waiting.filter(p => at - (Date.parse(checked.get(p.spaceId)![p.slug]) || 0) >= PAGE_COOLDOWN_MS);
}

async function queueCheck(app: App, spaceId: string, userId: string, batch: { slug: string; note?: string }[], at: number, onUse: boolean) {
  const checked = await readChecked(app, spaceId);
  const pages: string[] = [];
  const recheck: { page: string; note: string }[] = [];
  for (const { slug, note } of batch) {
    checked[slug] = new Date(at).toISOString();
    if (note) recheck.push({ page: slug, note });
    else pages.push(slug);
  }
  await writeChecked(app, spaceId, checked);
  return createRun(app, { kind: "wiki-lint", spaceId, userId, title: `检查受影响页面（${batch.length} 页）`, input: { pages, recheck, auto: true, ...(onUse && { onUse }) } });
}

/** 打开时只排这一页，读取照常返回原文。网页打开和工具读取共用这条路径。 */
export async function checkOnUse(app: App, page: Page) {
  const { spaceId, slug } = page;
  if (backupOnly(app) || !isWikiKnowledgePage(spaceId, slug, page.meta.kind)) return;
  const notice = "这页引用的材料之后有更新，正在重新核对";
  for (const check of await pendingChecks(app, spaceId)) {
    if (check.pages?.includes(slug)) return check.onUse ? notice : undefined;
    if ((!check.pages && !check.recheck) || check.recheck?.some(p => p.page === slug)) return;
  }
  const at = Date.now();
  if (at - Date.parse((await readChecked(app, spaceId))[slug]) < PAGE_COOLDOWN_MS) return;
  const space = await getSpace(app, spaceId);
  if (space.kind === "worktree" || space.settings.autoLint === false) return;
  if (!(await idlePages(app, at, spaceId, slug)).length) return;
  const userId = await spaceJobUser(app, spaceId);
  if (!userId || !await can(app, userId, "wiki.write", spaceId)) return;
  await queueCheck(app, spaceId, userId, [page], at, true);
  return notice;
}

/** Queue the checks and the folder upkeep that are due, for every space with a wiki. Cheap to call often. */
async function wikiSpaces(app: App) {
  return (await all<{ space_id: string }>(app.db, "select distinct space_id from pages")).map((r) => r.space_id);
}

export async function runWikiUpkeep(app: App, at = Date.now(), onlySpace?: string) {
  const made: { kind: string; spaceId: string; runId: string; pages?: number }[] = [];
  const spaces = onlySpace === undefined ? await wikiSpaces(app) : [onlySpace];
  for (const spaceId of spaces) {
    let space;
    try {
      space = await getSpace(app, spaceId);
    } catch {
      continue;
    }
    if (space.kind === "worktree") continue;
    const userId = await spaceJobUser(app, spaceId);
    if (!userId || !await can(app, userId, "wiki.write", spaceId)) continue;
    // 1. Pages whose originals changed.
    if (space.settings.autoLint !== false && !await busy(app, "wiki-lint", spaceId)) {
      const last = await lastRun(app, "wiki-lint", spaceId);
      if (!last || at - Date.parse(last.at) >= SPACE_GAP_MS) {
        const candidates = await pagesToCheck(app, spaceId, at);
        const idle = candidates.length ? new Set((await idlePages(app, at, spaceId)).map(p => p.slug)) : new Set<string>();
        const batch = candidates.filter(p => !idle.has(p.slug)).slice(0, BATCH);
        if (batch.length) {
          const r = await queueCheck(app, spaceId, userId, batch, at, false);
          made.push({ kind: "wiki-lint", spaceId, runId: r.id, pages: batch.length });
        }
      }
    }
    // 2. 有提纲检查归属和版本。没有提纲时沿用顶层散页和拥挤目录的判断。
    if (wikiWritesItself(app) && space.settings.autoOrganize !== false && !await busy(app, "wiki-organize", spaceId)) {
      const last = await lastRun(app, "wiki-organize", spaceId);
      const definition = readOutline(app, spaceId);
      if (definition.problems.length) continue;
      const outlined = !!definition.sections.length;
      const idle = !outlined && last?.status === "done" && (json<{ moved?: number }>(last.output, {}).moved ?? 1) === 0;
      if (!last || at - Date.parse(last.at) >= (idle ? ORGANIZE_IDLE_GAP_MS : ORGANIZE_GAP_MS)) {
        if (outlined && (await outlineHeld(app, spaceId) || await busy(app, "wiki-write", spaceId) || await busy(app, "wiki-plan", spaceId))) continue;
        const scan = await inspectOrganization(app, spaceId);
        const pending = outlined ? await organizationDue(app, scan) : 0;
        const needs = organizeNeeds(scan.heads);
        if (outlined ? pending : needs.loose.length || needs.crowded.length) {
          const title = outlined ? `按提纲检查 Wiki 目录（${pending} 页）` : needs.crowded.length ? `整理 Wiki 目录（${needs.crowded[0].folder}/ 太挤）` : `整理 Wiki 目录（${needs.loose.length} 页在顶层）`;
          const r = await createRun(app, { kind: "wiki-organize", spaceId, userId, title, input: { auto: true } });
          made.push({ kind: "wiki-organize", spaceId, runId: r.id });
        }
      }
    }
  }
  return made;
}

/** The last automatic check of a space and what is waiting, for the Wiki page. */
export async function upkeepStatus(app: App, spaceId: string, at = Date.now()) {
  const last = await lastRun(app, "wiki-lint", spaceId);
  const lastRow = await one<{ id: string; status: string; created_at: string; input: string }>(app.db, "select id, status, created_at, input from runs where kind = 'wiki-lint' and space_id = ? order by created_at desc limit 1", spaceId);
  const space = await getSpace(app, spaceId);
  const idle = new Set((await idlePages(app, at, spaceId)).map(p => p.slug));
  const due = (await pagesToCheck(app, spaceId, at)).filter(p => !idle.has(p.slug));
  const stale = await staleDetail(app, spaceId);
  return {
    auto: space.settings.autoLint !== false,
    lastCheck: lastRow ? { id: lastRow.id, status: lastRow.status, at: lastRow.created_at, auto: !!json<{ auto?: boolean }>(lastRow.input, {}).auto } : null,
    /** Pages that will be checked (maybe after their original has been quiet for a while). */
    waiting: (await pagesToCheck(app, spaceId, at, { settled: false })).filter(p => !idle.has(p.slug)).length,
    /** Pages stale only because a chat grew: not checked automatically. */
    appendOnly: stale.filter((p) => p.sources.every((s) => !s.deleted && APPEND_ONLY.has(s.kind))).length,
    running: await busy(app, "wiki-lint", spaceId),
    nextAt: last && due.length ? new Date(Math.max(at, Date.parse(last.at) + SPACE_GAP_MS)).toISOString() : null,
  };
}

const started = new WeakSet<App>();
/**
 * Watch for changed originals (debounced: the first change arms a timer, the rest wait for it) and
 * look again hourly, so cooldowns that ran out and a restart in the middle are picked up.
 */
export function startWikiUpkeep(app: App, opts: { debounceMs?: number; everyMs?: number; firstMs?: number } = {}) {
  if (started.has(app)) return () => {};
  started.add(app);
  const debounce = opts.debounceMs ?? SETTLE_MS;
  let armed: ReturnType<typeof setTimeout> | undefined;
  let running = false, stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const made: Awaited<ReturnType<typeof runWikiUpkeep>> = [];
      const at = Date.now();
      for (const spaceId of await wikiSpaces(app)) {
        if (stopped) break;
        made.push(...await runWikiUpkeep(app, at, spaceId));
        // Let sockets, agent output and HTTP requests run between spaces.
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      if (made.length) console.log(`[omem] Wiki 自动维护：${made.map((m) => `${m.spaceId} ${m.kind}${m.pages ? ` ${m.pages} 页` : ""}`).join("；")}`);
    } catch (e) {
      console.warn("[omem] Wiki 自动维护失败：", (e as Error).message);
    } finally { running = false; }
  };
  const onEvent = (e: { type: string; entity?: string }) => {
    if (e.type !== "changed" || !["source", "space", "page"].includes(e.entity ?? "") || armed) return;
    armed = setTimeout(() => {
      armed = undefined;
      dbEvent(() => tick());
    }, debounce);
    armed.unref();
  };
  app.events.on("event", onEvent);
  const first = setTimeout(() => dbEvent(() => tick()), opts.firstMs ?? 3 * 60_000);
  const every = setInterval(() => dbEvent(() => tick()), opts.everyMs ?? 3_600_000);
  first.unref();
  every.unref();
  return () => {
    stopped = true;
    app.events.off("event", onEvent);
    clearTimeout(armed);
    clearTimeout(first);
    clearInterval(every);
    started.delete(app);
  };
}

