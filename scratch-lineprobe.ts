import { findPostgres, withPostgres, splitStatements } from "./scripts/sql-pg-check.ts";

const tools = findPostgres();
if (!tools) { console.log("NO PG"); process.exit(78); }

// 构造一个跨多行、错误出现在中间行的 PREPARE，模拟真实清单里带换行的语句。
const multi = `PREPARE p_a AS select 1
from
no_such_table_xyz
;
PREPARE p_b AS select 2
;
`;

await withPostgres(tools, async (pg) => {
  await pg.psql("create table t(id integer primary key, label text);", true);
  const out = await pg.psql("\\set VERBOSITY verbose\n" + multi);
  console.log("=== STDERR ===");
  console.log(out.stderr);
  console.log("=== splitStatements 演示 ===");
  const sql = `select * from t where id=?
and label glob 'a*'; select 2;`;
  console.log(JSON.stringify(splitStatements(sql), null, 2));
});
