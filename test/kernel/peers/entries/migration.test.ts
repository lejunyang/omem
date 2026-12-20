import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { all, migrations, openDb, run, sqliteAll } from "../../../../src/core/db.ts";
import { v284 } from "../../../../src/kernel/db/migrations/0284.ts";

afterEach(() => new Promise<void>(r => setImmediate(r)));
const version = migrations.indexOf(v284[0]) + 1;

describe("页面引用条目列迁移", () => {
  it("新库有可空 entry_id，source_id 继续保存原件", () => {
    const db = openDb(":memory:");
    try {
      expect(sqliteAll(db, "pragma table_info(page_cites)")).toContainEqual(expect.objectContaining({ name: "entry_id", type: "TEXT", notnull: 0, dflt_value: null }));
      run(db, "insert into page_cites(page_id,source_id) values(?,?)", "shop/notes", "source-a");
      expect(all(db, "select source_id,entry_id from page_cites")).toEqual([{ source_id: "source-a", entry_id: null }]);
    } finally { db.close(); }
  });

  it("从上一版升级保留所有旧引用，entry_id 为 null", () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-entry-migration-")), path = join(dir, "omem.db");
    let db = openDb(path, { through: version - 1 });
    try {
      expect(sqliteAll<{ name: string }>(db, "pragma table_info(page_cites)").map(c => c.name)).not.toContain("entry_id");
      run(db, "insert into page_cites(page_id,source_id,line_start,line_end,hash) values(?,?,?,?,?)", "shop/notes", "source-a", 3, 5, "hash-a");
      run(db, "insert into page_cites(page_id,source_id) values(?,?)", "shop/guide", "source-b");
      const before = all(db, "select * from page_cites order by page_id");
      db.close();
      db = openDb(path);
      expect(all(db, "select * from page_cites order by page_id")).toEqual(before.map(row => ({ ...row, entry_id: null })));
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
