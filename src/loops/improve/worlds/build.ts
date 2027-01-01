import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { App } from "../../../core/app.ts";
import { all, run, sqliteExec, stmt, tx, dbAfter } from "../../../core/db.ts";
import { git, gitAvailable } from "../../../core/git.ts";
import { ensureDefaultSchedules } from "../../../kernel/runs/scheduler.ts";
import { indexItems, reconcileRows } from "../../../context/search/rows/store.ts";
import { resolveCodeRefs } from "../../../context/sources/code/callgraph.ts";
import { backfillDocLinks } from "../../../context/sources/links/doc-links.ts";
import { reindexSource } from "../../../context/sources/store.ts";
import { syncWiki } from "../../../context/wiki/store.ts";
import { safeConfig } from "./settings.ts";
import { eachLine, isBlob, libraryFile, readManifest, rowsFile, worldChanged, worldDir, worldText, type LibraryFile, type Row, type StoredRow } from "./store.ts";
import { TABLES, type Part, type WorldTable } from "./tables.ts";
import { embedWorld } from "./vectors.ts";

export type BuildJob = { evals: string; id: string; home: string; without: Part[]; vectors?: string };
/** `world.json` of an assembled world: which one it is, and what of it was gone. */
export type Stamp = { id: string; at: string; user: string; without: Part[]; vectors?: string; missing: string[]; changed: number };

const BATCH = 100;

/** A world's data directory, by the code there is now: its own database, the rows put in, every index made anew. */
export async function buildWorld({ evals, id, home, without, vectors }: BuildJob) {
  const world = readManifest(evals, id), dir = worldDir(evals, id), changed = worldChanged(evals, id);
  writeFileSync(join(home, "config.json"), JSON.stringify(safeConfig(world.settings, vectors), null, 2));
  const app = await App.open(home);
  try {
    await sqliteExec(app.db, "pragma synchronous = off");
    const missing = new Set<string>(), here = new Set<string>(), sourceRefs = new Set<string>(), known = new Set<string>();
    const partOf = (t: WorldTable, row: Row) => (typeof t.part === "function" ? t.part(row) : t.part);
    /** Rows as today's tables have them: a column no longer there is dropped, one that is new takes its default. */
    const put = async (t: WorldTable, verb = "insert or replace") => {
      const columns = new Set((await all<{ name: string }>(app.db, "select name from pragma_table_info(?)", t.name)).map((c) => c.name));
      let names: string[] | undefined, insert: ReturnType<typeof stmt>;
      for (const stored of eachLine<StoredRow>(rowsFile(dir, t.name))) {
        const row = { ...stored } as Row;
        for (const [k, v] of Object.entries(stored)) if (isBlob(v)) {
          const text = worldText(evals, v.$blob);
          if (text === null) missing.add(v.$blob);
          row[k] = text;
        }
        const part = partOf(t, row);
        // A material whose text is gone is not there, and what hangs on it is not either.
        if (part && without.includes(part) || (t.name === "sources" ? row.text === null : typeof row.source_id === "string" && !here.has(row.source_id))) continue;
        if (typeof row.memory_id === "string" && !known.has(row.memory_id)) continue;
        if (t.name === "sources") here.add(String(row.id));
        if (t.name === "source_entries") sourceRefs.add(String(row.id));
        if (t.name === "source_aliases") sourceRefs.add(String(row.alias_id));
        if (t.name === "source_addresses" && !here.has(String(row.source_ref)) && !sourceRefs.has(String(row.source_ref))) continue;
        if (t.name === "memories") known.add(String(row.id));
        // Every row of a table was written with the same columns: one statement, not one for each of a hundred thousand.
        if (!names) {
          names = Object.keys(row).filter((c) => columns.has(c));
          insert = stmt(app.db, `${verb} into ${t.name}(${names.map((c) => `"${c}"`).join(",")}) values(${names.map(() => "?").join(",")})`);
        }
        await insert!.run(...names.map((c) => row[c] ?? null));
      }
    };
    await tx(app.db, async () => {
      await sqliteExec(app.db, "pragma defer_foreign_keys = on");
      for (const t of TABLES) if (!t.after) await put(t);
    });

    for (const f of eachLine<LibraryFile>(libraryFile(dir))) {
      if (without.includes("pages") && !f.path.startsWith("_") && /^[^/]+\/(?:wiki|sections)\//.test(f.path)) continue;
      const text = worldText(evals, f.text.$blob);
      if (text === null) { missing.add(f.text.$blob); continue; }
      const file = join(app.libraryDir, f.path.split("/").join(sep));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, f.base64 ? Buffer.from(text, "base64") : text);
      utimesSync(file, new Date(f.mtime), new Date(f.mtime));
    }

    const sources = [...here];
    for (let i = 0; i < sources.length; i += BATCH) await tx(app.db, async () => { for (const s of sources.slice(i, i + BATCH)) await reindexSource(app, s); });
    for (const { space_id } of await all<{ space_id: string }>(app.db, "select distinct space_id from sources where kind = 'code'")) await resolveCodeRefs(app, space_id);
    while (await backfillDocLinks(app)) { /* a batch at a time */ }
    for (const s of world.spaces) await syncWiki(app, s.id);
    await tx(app.db, () => afterIndex(app, put, dir));
    await reconcileRows(app);

    await ensureDefaultSchedules(app);
    await run(app.db, "update schedules set enabled = 0");
    commitAt(app.libraryDir, world.at);
    if (vectors) await embedWorld(app);
    await sqliteExec(app.db, "pragma optimize");
    writeFileSync(join(home, "world.json"), JSON.stringify({ id, at: world.at, user: world.user, without, ...(vectors && { vectors }), missing: [...missing], changed } satisfies Stamp));
  } finally { app.db.close(); }
}

/** Indexing a page takes it for written just now and its citations for checked: they are as old as they were. */
async function afterIndex(app: App, put: (t: WorldTable, verb?: string) => unknown, dir: string) {
  await run(app.db, "delete from page_cites");
  await run(app.db, "delete from cite_anchors");
  for (const t of TABLES) if (t.after && t.name !== "pages") await put(t);
  await run(app.db, "delete from page_cites where page_id not in (select id from pages)");
  await run(app.db, "delete from cite_anchors where holder like 'page:%' and substr(holder, 6) not in (select id from pages)");
  await run(app.db, "delete from cite_anchors where holder like 'mem:%' and substr(holder, 5) not in (select id from memories)");
  for (const p of eachLine<Row>(rowsFile(dir, "pages"))) await run(app.db, "update pages set created_at = ?, updated_at = ? where id = ?", p.created_at ?? p.updated_at, p.updated_at, p.id);
  await indexItems(app, "pages", (await all<{ id: string }>(app.db, "select id from pages")).map(p => p.id));
  // Those that are in the table alone, not in the page's own header, were taken out as it was indexed.
  await put(TABLES.find((t) => t.name === "page_aliases")!, "insert or ignore");
}

/** One commit at the world's moment, so that what a run writes shows as a change, and packed: a copy is made for every run. */
function commitAt(library: string, at: string) {
  if (!gitAvailable()) return;
  git(library, ["add", "-A"]);
  git(library, ["commit", "-q", "-m", "冻结库"], undefined, { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  git(library, ["gc", "--quiet", "--prune=now"]);
}

if (process.send) {
  process.on("disconnect", () => process.exit(0));
  process.once("message", (job: BuildJob) => {
    dbAfter(() => buildWorld(job)).then(() => ({}), (e: Error) => ({ error: e.message })).then((m) => process.send!(m, undefined, undefined, () => process.exit("error" in m ? 1 : 0)));
  });
}
