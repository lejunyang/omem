import { setImmediate } from "node:timers/promises";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { dbRead, dbTurn, one, setKv, tx } from "../../core/db.ts";
import { deleteSpace, getSpace, kindLabel, spaceDir } from "../../core/spaces.ts";
import { HttpError, now } from "../../core/util.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { catalogChanged } from "../../context/sources/catalog.ts";
import { vectorIndex } from "../../context/search/vectors/vectors.ts";
import { checkSlug, fileChanges, spaceGuide } from "../../context/wiki/store.ts";
import { mergeRows, moveBatch, planRows, sourceConflicts, type Pair } from "./rows.ts";
import { moveDefinitions } from "./definitions.ts";
import { moveWiki, pageConflicts } from "./pages.ts";
import { changeConfig, settings } from "./settings.ts";

async function preview(app: App, pair: Pair, dryRun: boolean) {
  const { from, into } = pair;
  const blockers: string[] = [];
  if (await one(app.db, "select 1 from spaces where business_parent_id = ? limit 1", from))
    blockers.push("原空间还有业务子空间，请先把它们移出再合并");
  if (from === into) blockers.push("请选择另一个目标空间");
  for (const id of [from, into]) {
    const s = await getSpace(app, id);
    if (["personal", "repo", "worktree"].includes(s.kind) || s.settings.mirror)
      blockers.push(`${id} 的类型是${s.settings.mirror ? "镜像" : kindLabel(s.kind)}，不能合并`);
  }
  if (await one(app.db, "select 1 from runs where space_id = ? and status in ('queued','running') limit 1", from))
    blockers.push(`${from} 还有运行在排队或执行`);
  const collisions = await pageConflicts(app, pair);
  if (collisions.length) blockers.push("目标路径已有页面，请换一个目录");
  const rows = await planRows(app, pair);
  const { change, review, counts } = await settings(app, pair);
  const sections = join(spaceDir(app, from), "sections");
  const outline = (existsSync(sections) ? readdirSync(sections) : []).filter(name => name.endsWith(".md"))
    .map(name => ({ name, text: readFileSync(join(sections, name), "utf8") }));
  return { ...pair, ...rows, counts: { ...rows.counts, ...counts }, change, ...(dryRun && { review }), blockers, collisions,
    guide: spaceGuide(app, from), outline };
}

type Progress = Awaited<ReturnType<typeof preview>> & {
  phase: "sources" | "content" | "delete" | "done"; done: number; total: number; startedAt: string; error?: string;
};
const active = new WeakMap<App, Set<string>>();
const key = (from: string, into: string) => `space-merge/${from}/${into}`;

async function save(app: App, progress: Progress) {
  await setKv(app.db, key(progress.from, progress.into), JSON.stringify(progress));
}

export async function mergeProgress(app: App, from: string, into: string) {
  const id = key(from, into);
  const row = await one<{ value: string }>(app.db, "select value from kv where key = ?", id);
  return row ? { ...JSON.parse(row.value) as Progress, running: !!active.get(app)?.has(id) } : null;
}

async function execute(app: App, state: Progress, actor: string) {
  const { from, into } = state;
  // Read again: something may have been collected into either space since the preview or the last attempt.
  const conflicts = new Map((await sourceConflicts(app, state)).map(c => [c.id, c]));
  while (state.phase === "sources") {
    await setImmediate();
    await tx(app.db, async () => {
      const n = await moveBatch(app, state, conflicts);
      // Until none is left, not until the previewed number: more may have arrived, or some may be gone.
      state = { ...state, done: state.done + n, phase: n ? "sources" : "content" };
      await save(app, state);
    });
    vectorIndex().evict([from, into]);
    for (const id of [from, into]) await catalogChanged(app, id);
  }
  if (state.phase === "content") {
    await setImmediate();
    const files = fileChanges(app.libraryDir);
    try {
      await tx(app.db, async () => {
        await moveDefinitions(app, state, files, await moveWiki(app, state, files));
        await settings(app, state, files);
        await mergeRows(app, state, true);
        state = { ...state, phase: "delete" };
        await save(app, state);
      });
    } catch (e) {
      files.undo();
      throw e;
    }
  }
  await changeConfig(app, state);
  // deleteSpace checks the remaining content and commits all library changes together.
  await deleteSpace(app, from);
  await tx(app.db, async () => {
    await audit(app, actor, "space.merge", from, { into, dir: state.dir, counts: state.counts, kept: state.kept, merged: state.duplicates.filter(d => d.mergeInto).length });
    await save(app, { ...state, phase: "done" });
  });
  await app.emit({ type: "changed", entity: "space", id: into });
}

export async function mergeSpace(app: App, from: string, input: { into: string; dir?: string; dryRun?: boolean }, actor: string, background: boolean) {
  const { into } = input;
  const pair = { from, into, dir: input.dir ? checkSlug(input.dir) : "" };
  if (input.dryRun !== false) return dbRead(async () => ({ dryRun: true, ...await preview(app, pair, true) }));
  return dbTurn(async () => {
    const previous = await mergeProgress(app, from, into);
    if (previous?.running || previous?.phase === "done") return previous;
    const plan = previous ?? await preview(app, pair, false);
    if (plan.blockers.length) throw new HttpError(409, [...plan.blockers, ...plan.collisions].join("，"));
    // Every phase can be done again; from the start it also takes along what arrived in between.
    const state: Progress = previous ? { ...previous, phase: "sources", error: undefined } :
      { ...plan, phase: "sources", done: 0, total: plan.counts.sources, startedAt: now() };
    await save(app, state);
    const id = key(from, into);
    const jobs = active.get(app) ?? new Set<string>();
    active.set(app, jobs);
    jobs.add(id);
    const work = dbTurn(async () => {
      try {
        await execute(app, state, actor);
      } catch (error) {
        const saved = (await mergeProgress(app, from, into))!;
        await save(app, { ...saved, error: (error as Error).message });
        throw error;
      } finally {
        jobs.delete(id);
      }
    });
    if (!background) {
      await work;
      return (await mergeProgress(app, from, into))!;
    }
    void work.catch(error => console.warn("[omem] 空间合并中断", error));
    return { ...state, running: true };
  });
}
