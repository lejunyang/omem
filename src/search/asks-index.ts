import type { App } from "../core/app.ts";
import { all, one, run, tx } from "../core/db.ts";
import { json } from "../core/util.ts";
import { pageExists, readPage } from "../wiki/store.ts";
import { indexText } from "./tokenize.ts";

/** Upgrade old FTS rows without scanning the library in a migration or blocking startup. */
export function rebuildAsksIndexBatch(app: App, batch = 100): number {
  const state = one<{ value: string }>(app.db, "select value from kv where key='asks_fts_cursor'");
  if (!state) return 0;
  const { kind, after } = json<{ kind: "page" | "memory"; after: string }>(state.value, { kind: "page", after: "" });
  const limit = Math.max(1, Math.min(500, batch));
  if (kind === "page") {
    const rows = all<{ id: string; space_id: string; slug: string; rowid: number }>(app.db,
      "select p.id,p.space_id,p.slug,r.rowid from pages p join page_rowids r on r.page_id=p.id where p.id > ? order by p.id limit ?", after, limit);
    // Read only this batch's frontmatter. Reindexing must not mark old citations as checked again.
    const pages = rows.flatMap(r => pageExists(app, r.space_id, r.slug) ? [{ ...r, page: readPage(app, r.space_id, r.slug) }] : []);
    tx(app.db, () => {
      for (const { id, rowid, slug, page: { meta, body } } of pages) {
        const asks = meta.asks ?? [];
        run(app.db, "update pages set asks=? where id=?", JSON.stringify(asks), id);
        run(app.db, "delete from pages_fts where rowid=?", rowid);
        run(app.db, "insert into pages_fts(rowid,title,body) values(?,?,?)", rowid,
          indexText(`${meta.title} ${meta.summary ?? ""} ${slug} ${asks.join(" ")}`), indexText(body));
      }
      run(app.db, "update kv set value=? where key='asks_fts_cursor'", JSON.stringify(rows.length ? { kind, after: rows.at(-1)!.id } : { kind: "memory", after: "" }));
    });
    return rows.length || 1; // The next batch starts memories, including libraries with no pages.
  }
  const rows = all<{ id: string; rowid: number; subject: string; content: string; asks: string; tags: string }>(app.db,
    "select m.id,r.rowid,m.subject,m.content,m.asks,m.tags from memories m join memory_rowids r on r.memory_id=m.id where m.id > ? order by m.id limit ?", after, limit);
  tx(app.db, () => {
    for (const r of rows) {
      run(app.db, "update memories set asks=asks where id=?", r.id);
      run(app.db, "delete from memories_fts where rowid=?", r.rowid);
      run(app.db, "insert into memories_fts(rowid,subject,content) values(?,?,?)", r.rowid,
        indexText([r.subject, ...json<string[]>(r.asks, []), ...json<string[]>(r.tags, [])].join(" ")), indexText(r.content));
    }
    if (rows.length) run(app.db, "update kv set value=? where key='asks_fts_cursor'", JSON.stringify({ kind, after: rows.at(-1)!.id }));
    else run(app.db, "delete from kv where key='asks_fts_cursor'");
  });
  return rows.length;
}
