import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { all, openDb, run, setKv } from "../../../src/core/db.ts";

it("口径的归属从 kv 搬进自己的表，一条不少，材料已经不在的不带", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-definition-files-"));
  try {
    const old = openDb(join(dir, "omem.db"), { through: 344 });
    const at = "2026-12-01T08:00:00.000Z", uri = (id: string) => `work/数据/口径/结算/${id}.md`;
    await run(old, "insert into spaces(id,name,kind,created_at,updated_at) values('team','项目甲','project',?,?)", at, at);
    for (const id of ["到账日期", "退款状态"]) await run(old,
      "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values(?,'team','work',?,?,?,'正文',?,?)", id, uri(id), id, "索引-" + id, at, at);
    for (const id of ["到账日期", "退款状态", "早已清除"]) await setKv(old, `wiki-definition/${id}`,
      JSON.stringify({ space: "team", uri: uri(id), hash: "文件-" + id, index: "索引-" + id }));
    await setKv(old, "wiki-definitions-seen", "别的记录");
    old.close();
    const db = openDb(join(dir, "omem.db"));
    try {
      expect(await all(db, "select source_id,space_id,uri,file_hash,index_hash,updated_at from definition_files order by source_id")).toEqual(["到账日期", "退款状态"]
        .map(id => ({ source_id: id, space_id: "team", uri: uri(id), file_hash: "文件-" + id, index_hash: "索引-" + id, updated_at: at })));
      expect(await all(db, "select key from kv where key like 'wiki-definition%'")).toEqual([{ key: "wiki-definitions-seen" }]);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});
