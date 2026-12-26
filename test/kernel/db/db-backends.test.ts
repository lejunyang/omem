import { afterEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { all, run, tx } from "../../../src/core/db.ts";
import { sqliteTestApp, testApp } from "../../helpers.ts";
import { testBackend } from "../../test-database.ts";
import { dropFailure, failWrites, mysqlPlan, postgresPlan, sqlitePlan, usesIndex } from "../../db-backends.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });
const backends = testBackend === "sqlite" ? [["sqlite", testApp]] as const : [["sqlite", sqliteTestApp], [testBackend, testApp]] as const;

for (const [backend, open] of backends) {
  it(`${backend}: failWrites fails matching writes with its message and leaves the rest alone`, async () => {
    const app = await open(); apps.push(app);
    const failure = await failWrites(app.db, "kv", "insert", "示例写入失败", "new.key like 'fail:%' and json_extract(new.value, '$.n') is not null");
    await run(app.db, "insert into kv(key,value) values('ok:1','{\"n\":1}'), ('fail:plain','{}')");
    await expect(() => run(app.db, "insert into kv(key,value) values('fail:1','{\"n\":1}')")).rejects.toThrow(failure.error);
    await expect(() => tx(app.db, async () => { await run(app.db, "insert into kv(key,value) values('ok:2','1')"); await run(app.db, "insert into kv(key,value) values('fail:2','{\"n\":2}')"); })).rejects.toThrow(failure.error);
    expect(await all(app.db, "select key from kv where key like 'ok:%' or key like 'fail:%' order by key")).toEqual([{ key: "fail:plain" }, { key: "ok:1" }]);
    const update = await failWrites(app.db, "kv", "update of value", "示例更新失败");
    await expect(() => run(app.db, "update kv set value='2' where key='ok:1'")).rejects.toThrow(update.error);
    await dropFailure(app.db, "kv", update);
    await run(app.db, "update kv set value='2' where key='ok:1'");
    expect(await all(app.db, "select value from kv where key='ok:1'")).toEqual([{ value: "2" }]);
  });

  it(`${backend}: the plan helpers answer on their own backend only`, async () => {
    const app = await open(); apps.push(app);
    const indexed = "select key from kv where key = ?", unindexed = "select key from kv where value = ?";
    const mysql = await mysqlPlan(app.db, indexed, ["item_expiry_since"]);
    if (backend !== "mysql") expect(mysql).toBeNull();
    if (backend === "sqlite") {
      expect((await sqlitePlan(app.db, indexed, "a"))!.join("\n")).toMatch(/SEARCH kv USING/);
      expect((await sqlitePlan(app.db, unindexed, "a"))!.join("\n")).toMatch(/SCAN kv/);
      expect(await postgresPlan(app.db, indexed, ["a"])).toBeNull();
    } else if (backend === "mysql") {
      expect(await sqlitePlan(app.db, indexed, "a")).toBeNull();
      expect(await postgresPlan(app.db, indexed, ["a"])).toBeNull();
      expect(mysql?.rows).toMatchObject([{ key: "PRIMARY" }]);
      expect(mysql?.possible).toContain("PRIMARY");
      // value 有前缀索引，长度没有索引。
      const scan = await mysqlPlan(app.db, "select * from kv where length(value)=?", [1]);
      expect(scan?.rows).toMatchObject([{ type: "ALL", key: null, possible_keys: null }]);
      expect(scan?.possible).toEqual([]);
    } else {
      expect(await sqlitePlan(app.db, indexed, "a")).toBeNull();
      const key = (await postgresPlan(app.db, indexed, ["a"], ["kv_pkey"]))!;
      expect(usesIndex(key, "kv_pkey"), key).toBe(true);
      // No index on value: the kept primary key is at most walked whole, never read with a condition.
      const value = (await postgresPlan(app.db, unindexed, ["a"], ["kv_pkey"]))!;
      expect(usesIndex(value, "kv_pkey"), value).toBe(false);
      // The indexes postgresPlan dropped for the statement are back.
      const indexes = () => all<{ indexname: string }>(app.db, "select indexname from pg_indexes where tablename = 'runs' order by indexname");
      const before = await indexes();
      expect(before.length).toBeGreaterThan(3);
      expect(usesIndex((await postgresPlan(app.db, "select id from runs where parent_id = ?", ["r1"], ["runs_parent"]))!, "runs_parent")).toBe(true);
      expect(await indexes()).toEqual(before);
    }
  });
}
