import { expect, it } from "vitest";
import { all, openDb, run, sqliteAll } from "../../../../src/core/db.ts";

it("新库有可空 entry_id，source_id 继续保存原件", async () => {
  const db = openDb(":memory:");
  try {
    expect(await sqliteAll(db, "pragma table_info(page_cites)")).toContainEqual(expect.objectContaining({ name: "entry_id", type: "TEXT", notnull: 0, dflt_value: null }));
    await run(db, "insert into page_cites(page_id,source_id) values(?,?)", "shop/notes", "source-a");
    expect(await all(db, "select source_id,entry_id from page_cites")).toEqual([{ source_id: "source-a", entry_id: null }]);
  } finally { db.close(); }
});
