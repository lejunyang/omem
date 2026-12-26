import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { all, openDb, run } from "../../../src/core/db.ts";

it("第 303 版：个人订阅、导入的事项和待回写原样留着，单子改按空间认；对象补上最后读到的时间", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-v303-"));
  try {
    const old = openDb(join(dir, "omem.db"), { through: 302 });
    const at = "2026-12-01T00:00:00.000Z";
    await run(old, "insert into spaces(id,name,created_at,updated_at) values('personal','个人',?,?),('team','项目 A',?,?)", at, at, at, at);
    await run(old, "insert into users(id,name,role,status,created_at) values('owner','本人','owner','active',?),('lin','小林','member','active',?) on conflict do nothing", at, at);
    for (const [id, user] of [["i1", "owner"], ["i2", "lin"]] as const) {
      await run(old, "insert into items(id,space_id,kind,title,status,created_at,updated_at,user_id) values(?,'team','todo','检查库存','open',?,?,?)", id, at, at, user);
      await run(old, "insert into item_provider_targets(id,provider,target,user_id,space_id,mode,import_mode,cursor,subjects) values(?,'demo:issues','repo',?,'team','confirm','direct','page-2','{}')", `t-${user}`, user);
      await run(old, "insert into external_item_links(item_id,target_id,provider,user_id,subjects,external_key,synced_at,snapshot) values(?,?,'demo:issues',?,'{}','one',?,'{}')", id, `t-${user}`, user, at);
    }
    await run(old, "insert into item_provider_writes(id,item_id,status,revision,state) values('w1','i1','done','v1','pending')");
    await run(old, "insert into flow_objects(id,kind,key,title,status,link,checked_at,changed_at,error,updated_at) values('fo_1','demo:pr','1','甲','open','https://example.org/1','2026-12-02','2026-12-01',null,'2026-12-02'),('fo_2','demo:pr','2','乙','open','https://example.org/2','2026-12-03','2026-12-01','读不到','2026-12-03')");
    old.close();

    const db = openDb(join(dir, "omem.db"));
    try {
      expect(await all(db, "select id,user_id,scope,read_by,cursor,enabled from item_provider_targets order by rowid")).toEqual([
        { id: "t-owner", user_id: "owner", scope: "user:owner", read_by: null, cursor: "page-2", enabled: 1 },
        { id: "t-lin", user_id: "lin", scope: "user:lin", read_by: null, cursor: "page-2", enabled: 1 },
      ]);
      expect(await all(db, "select item_id,target_id,home_space,external_key from external_item_links order by rowid")).toEqual([
        { item_id: "i1", target_id: "t-owner", home_space: "personal", external_key: "one" },
        { item_id: "i2", target_id: "t-lin", home_space: "personal-lin", external_key: "one" },
      ]);
      expect(await all(db, "select id,item_id,state from item_provider_writes")).toEqual([{ id: "w1", item_id: "i1", state: "pending" }]);
      expect(await all(db, "select id,workflow,facts,read_at,unreadable_at from flow_objects order by id")).toEqual([
        { id: "fo_1", workflow: "{}", facts: "{}", read_at: "2026-12-02", unreadable_at: null }, { id: "fo_2", workflow: "{}", facts: "{}", read_at: "2026-12-01", unreadable_at: null },
      ]);
      expect(await all(db, "pragma foreign_key_check")).toEqual([]);
      // 删事项时，它的单子和待回写照旧跟着走。
      await run(db, "delete from items where id='i1'");
      expect(await all(db, "select item_id from external_item_links union all select item_id from item_provider_writes")).toEqual([{ item_id: "i2" }]);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
