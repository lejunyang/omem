import { writeFileSync } from "node:fs";
import { openDb, SCHEMA_VERSION, sqliteAll } from "../src/core/db.ts";

// Only core migrations belong here. Each module keeps its own version and migration chain.
const db = openDb(":memory:", { through: SCHEMA_VERSION });
try {
  // Keep creation order within a group, including triggers on the same table and competing indexes.
  const objects = sqliteAll<{ sql: string }>(db, `
    select sql from sqlite_schema
    where name not like 'sqlite_%'
      and name not in (select name from pragma_table_list where schema='main' and type='shadow')
    order by case type when 'table' then 1 when 'index' then 2 when 'view' then 3 when 'trigger' then 4 end, rowid`);
  // Seed timestamps belong to installation time, not to the database used for this export.
  const seed = `insert into users(id, name, role, created_at) values ('owner', '本人', 'owner', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
insert into kv(key, value) values ('item_expiry_since', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), ('asks_fts_cursor', '');`;
  const sql = [`-- SQLite 第 ${SCHEMA_VERSION} 版，由 node scripts/sqlite-baseline.ts 生成。`, ...objects.map(o => o.sql + ";"), seed];
  writeFileSync(new URL("../src/kernel/db/baseline.sql", import.meta.url), sql.join("\n\n") + "\n");
  console.log(`SQLite 第 ${SCHEMA_VERSION} 版，${objects.length} 个对象`);
} finally {
  db.close();
}
