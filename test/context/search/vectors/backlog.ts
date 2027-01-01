import type { App } from "../../../../src/core/app.ts";
import { one, run, tx } from "../../../../src/core/db.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";

/** 直接写进 `n` 段没有向量的片段，正文是“名字 第几段”。 */
export async function backlog(app: App, space: string, name: string, n: number) {
  const { id } = await upsertSource(app, { spaceId: space, kind: "note", uri: `backlog-${name}`, title: name, text: "x" });
  await run(app.db, "delete from chunks where source_id = ?", id);
  await tx(app.db, async () => {
    for (let from = 0; from < n; from += 100) {
      const rows = Array.from({ length: Math.min(100, n - from) }, (_, i) => from + i);
      await run(app.db, `insert into chunks(source_id, space_id, ord, kind, title, line_start, line_end, text) values ${rows.map(() => "(?,?,?,'window',?,1,1,?)").join(",")}`,
        ...rows.flatMap((i) => [id, space, i, name, `${name} 第 ${i} 段`]));
    }
  });
}

/** 表里还有几行没有向量。 */
export const waiting = async (app: App, table = "chunks") => (await one<{ n: number }>(app.db, `select count(*) n from ${table} where embedding is null`))!.n;
