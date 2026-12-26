import { expect, it } from "vitest";
import { mysqlPlan, queryPlan } from "../../db-backends.ts";
import { run } from "../../../src/core/db.ts";
import { pgMode, testApp } from "../../helpers.ts";

it("the runs of a work handed to an agent, and the sources of a space, are counted without reading the tables", async () => {
  const app = await testApp();
  try {
    const work = await queryPlan(app.db, "select max(coalesce(finished_at, created_at)) at from runs where json_extract(input, '$.agentWorkId') = ?", ["w"], ["runs_agent_work"]);
    if (work.sqlite !== null) expect(work.sqlite).toContain("runs_agent_work");
    // sources/catalog.ts sameSources: `updated_at` is stored after the text, so an index has to have it.
    const sql = "select count(*) from sources where space_id = ? and deleted_at is null";
    // 空表上 PostgreSQL 可能选 (space_id, uri) 唯一索引。让删除标记在同一空间内有选择性。
    if (pgMode) await run(app.db, `insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,deleted_at)
      select 's'||i,'personal','doc','uri'||i,'','','','','',case when i=1 then null else 'deleted' end from generate_series(1,100) i`);
    const count = await queryPlan(app.db, sql, ["personal"], ["sources_space_visibility"]);
    if (count.sqlite !== null) expect(count.sqlite).toContain("COVERING INDEX");
    if (count.mysql) {
      // 空表上优化器会选更短的唯一索引。先核对候选，再单独检查覆盖索引能否免回表。
      const plan = (await mysqlPlan(app.db, sql.replace("from sources", "from sources indexed by sources_space_visibility"), ["personal"]))?.rows;
      expect(plan![0].Extra).toContain("Using index");
    }
    if (count.postgres) expect(count.postgres).toContain("Index Only Scan");
    const recent = await queryPlan(app.db, "select updated_at from sources where space_id = ? and deleted_at is null order by updated_at desc limit 1", ["personal"], ["sources_recent_in_space"]);
    if (recent.sqlite !== null) expect(recent.sqlite).toContain("sources_recent_in_space");
  } finally { app.db.close(); }
});
