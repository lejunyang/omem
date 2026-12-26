import { afterEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { all, iterate, one, run } from "../../../../src/core/db.ts";
import { sqliteTestApp, testApp } from "../../../helpers.ts";

// Value shapes the application relies on: the same statement gives the same JavaScript values on SQLite and, with
// OMEM_TEST_DATABASE=postgres, on PostgreSQL. On SQLite both apps are SQLite and the literal expectations still hold.
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });
const pair = async () => {
  const both = [await sqliteTestApp(), await testApp()]; apps.push(...both);
  for (const app of both) {
    for (const [n, value] of [1, "1", true, null, 2.5, [1, 2], "x, y: z"].entries()) await run(app.db, "insert into kv(key,value) values(?,?)", `shape-${n}`, JSON.stringify({ n: value, count: n }));
  }
  const same = async (sql: string, expected: unknown, ...params: (string | number)[]) => {
    for (const app of both) expect(await all(app.db, sql, ...params), sql).toEqual(expected);
  };
  return { both, same };
};

it("returns counts, sums and averages as numbers, as SQLite's INTEGER and REAL", async () => {
  const { same } = await pair();
  await same("select count(*) n, sum(length(key)) total from kv where key like 'shape-%'", [{ n: 7, total: 49 }]);
  await same("select coalesce(sum(length(key)), 0) n from kv where key like 'shape-%'", [{ n: 49 }]);
  await same("select coalesce(sum(length(key)), 0) n from kv where key = 'missing'", [{ n: 0 }]);
  await same("select avg(length(key)) n from kv where key in ('shape-0','shape-1')", [{ n: 7 }]);
  await same("select avg(x) n, sum(x) s from (select 1 x union all select 2 x) t", [{ n: 1.5, s: 3 }]);
  await same("select sum(length(key)) * 1.0 / 2 n from kv where key in ('shape-0','shape-1')", [{ n: 7 }]);
  await same("select 1.5 n, 2 m", [{ n: 1.5, m: 2 }]);
});

it("returns json_extract projections typed whether or not the alias has AS", async () => {
  const { same } = await pair();
  await same("select json_extract(value,'$.n') n, json_extract(value,'$.count') as c from kv where key like 'shape-%' order by key", [
    { n: 1, c: 0 }, { n: "1", c: 1 }, { n: 1, c: 2 }, { n: null, c: 3 }, { n: 2.5, c: 4 }, { n: "[1,2]", c: 5 }, { n: "x, y: z", c: 6 },
  ]);
  await same("select coalesce(json_extract(value,'$.count'),0)+1 next from kv where key='shape-2'", [{ next: 3 }]);
  await same("select k.key, (select json_extract(value,'$.n') from kv where key=k.key limit 1) n from kv k where k.key in ('shape-0','shape-1') order by k.key", [{ key: "shape-0", n: 1 }, { key: "shape-1", n: "1" }]);
  await same("select w.value v from kv k, json_each(k.value,'$.n') w where k.key='shape-5' order by w.key", [{ v: 1 }, { v: 2 }]);
});

it("writes and builds JSON as minified text, protecting strings that contain separators", async () => {
  const { both, same } = await pair();
  for (const app of both) {
    await run(app.db, "update kv set value=json_set(value,'$.count',json_extract(value,'$.count')+1) where key='shape-6'");
    const text = (await one<{ value: string }>(app.db, "select value from kv where key='shape-6'"))!.value;
    expect(text).toContain('"count":7'); expect(text).toContain('"n":"x, y: z"'); expect(text).not.toMatch(/[,:] "/);
  }
  await same("select json_object('a','say \"hi\", ok: yes') j", [{ j: '{"a":"say \\"hi\\", ok: yes"}' }]);
  await same("select json_array(1,'2',null) j", [{ j: '[1,"2",null]' }]);
  await same("select json_group_array(json_extract(value,'$.n')) j from (select value from kv where key like 'shape-%' order by key)", [{ j: '[1,"1",1,null,2.5,[1,2],"x, y: z"]' }]);
  await same("select json_group_array(key) j from kv where key='missing'", [{ j: "[]" }]);
  await same("select json_patch('{\"a\":1}','{\"b\":[1, 2]}') j", [{ j: '{"a":1,"b":[1,2]}' }]);
});

it("runs other statements on the connection while an iterator is open, without losing its rows", async () => {
  const { both } = await pair();
  for (const app of both) {
    const seen: Array<[string, number]> = [];
    for await (const row of iterate(app.db, "select key from kv where key like 'shape-%' order by key") as Iterable<{ key: string }>) {
      const count = (await one<{ c: number }>(app.db, "select json_extract(value,'$.count') c from kv where key=?", row.key))!.c;
      await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value=excluded.value", `seen-${row.key}`, String(count));
      seen.push([row.key, count]);
    }
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6].map(n => [`shape-${n}`, n]));
    expect(await one(app.db, "select count(*) n from kv where key like 'seen-shape-%'")).toEqual({ n: 7 });
  }
});
