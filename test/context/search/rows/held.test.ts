import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run, tx } from "../../../../src/core/db.ts";
import { seqEach } from "../../../../src/core/seq.ts";
import { HeldRows } from "../../../../src/context/search/rows/held.ts";
import { type NearQuery, scanRows } from "../../../../src/context/search/rows/near.ts";
import { pack } from "../../../../src/context/search/vectors/vector-codec.ts";
import { rested, testApp, until } from "../../../helpers.ts";

// 固定的随机数。20 维，不是 16 的倍数。
const DIMS = 20;
let state = 1;
const random = () => { state = Math.imul(state ^ (state >>> 15), 2246822519) + 0x6d2b79f5 | 0; return ((state ^ (state >>> 13)) >>> 0) / 4294967296; };
const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)];
const vector = () => Float32Array.from({ length: DIMS }, () => random() - 0.5);
const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T00:00:00.000Z`;
const KINDS = ["pages", "memory", "uses"], PARTS = ["title", "body", "ask"] as const, SPACES = ["a", "b", "c"];

let app: App, held: HeldRows;
beforeEach(async () => { app = await testApp(); held = new HeldRows(); state = 1; });
afterEach(async () => { await rested(); app.db.close(); });

const add = (more: Partial<Record<"kind" | "item" | "part" | "space_id" | "at" | "text", string>> = {}, v: Float32Array | null = vector(), live = 1) => {
  const row = { kind: pick(KINDS), part: pick(PARTS), space_id: pick(SPACES), at: day(1 + Math.floor(random() * 28)), text: "退款", ...more };
  return run(app.db, "insert into search_rows(kind,item,part,space_id,live,at,version,text,embedding) values(?,?,?,?,?,?,'1',?,?)",
    row.kind, row.item ?? `${row.kind}-${Math.floor(random() * 150)}`, row.part, row.space_id, live, row.at, row.text, v && pack(v));
};
const fill = (n: number) => tx(app.db, () => seqEach(Array.from({ length: n }), async () => { await add({}, random() < 0.05 ? null : vector(), random() < 0.1 ? 0 : 1); }));
const everything: NearQuery = { lanes: [{ kinds: KINDS, parts: PARTS, limit: 1000 }], history: true };
const ready = async () => !!await held.scan(app.db, vector(), everything, () => undefined);
const loaded = async () => expect(await until(ready, 20_000)).toBe(true);

/** 两条路给的一字不差，而且这一次真是从内存里取的。 */
async function same(o: NearQuery = everything, q = vector(), drop?: (items: string[]) => Promise<string[]>) {
  expect(await ready()).toBe(true);
  const kept = await scanRows(app.db, q, o, drop, held);
  expect(kept).toEqual(await scanRows(app.db, q, o, drop));
  return kept;
}

describe("检索行的向量留在内存里", () => {
  it("和从库里取的给得一样：几路一起查、只查几个空间、连失效的一起查、按日期去掉、只在几条里找、截断前再筛", async () => {
    await fill(900);
    await ready();
    await loaded();
    expect(held.stats().rows).toBe((await one<{ n: number }>(app.db, "select count(*) n from search_rows where embedding is not null"))!.n);
    const lanes = [{ kinds: ["pages", "memory"], parts: ["title", "body"], limit: 12 }, { kinds: ["uses"], parts: ["ask"], limit: 5 }, { kinds: ["pages"], parts: ["ask", "body"], limit: 300 }] as const;
    const items = Array.from({ length: 40 }, () => `${pick(KINDS)}-${Math.floor(random() * 150)}`), json = JSON.stringify(items);
    const [first] = await same();
    expect(first.length).toBeGreaterThan(300);
    for (const more of [
      {}, { spaces: ["a"] }, { spaces: [] }, { history: true }, { floor: 0.2 }, { skip: [{ kind: "pages", before: day(20) }, { kind: "pages", before: day(9) }] },
      { prefer: { spaceId: "b", at: day(28) } }, { among: { sql: "select value from json_each(?)", params: [json] } },
      { keep: { sql: "select distinct item id from search_rows where item in (select value from json_each(?)) and space_id <> ?", params: ["c"] } },
      { spaces: ["a", "b"], floor: -0.1, skip: [{ kind: "uses", before: day(5) }], prefer: { spaceId: "a", at: day(20) } },
    ] satisfies Partial<NearQuery>[]) await same({ lanes, ...more });
    await same({ lanes }, vector(), async (asked) => asked.filter((id) => id.endsWith("3")));
  });

  it("改了哪几行就补哪几行：换向量、清空、删掉、编号重发、挪空间、失效、改日期、改编号和种类", async () => {
    await fill(300);
    await ready();
    await loaded();
    const ids = (await all<{ id: number }>(app.db, "select id from search_rows where embedding is not null order by id")).map((r) => r.id);
    const change = (sql: string, ...params: (string | number | Uint8Array)[]) => run(app.db, `update search_rows set ${sql} where id = ?`, ...params);
    await change("embedding = ?", pack(vector()), ids[0]);
    await same();
    await change("embedding = null", ids[1]);
    await change("space_id = 'c'", ids[2]);
    await change("live = 1 - live", ids[3]);
    await change("at = ?", day(28), ids[4]);
    await change("item = 'pages-new', kind = 'pages'", ids[5]);
    await same();
    await same({ ...everything, history: false, spaces: ["c"], skip: [{ kind: "pages", before: day(15) }] });
    await run(app.db, "delete from search_rows where id in (?, ?, ?)", ids[6], ids[7], ids.at(-1)!);
    await same();
    // 最大的编号删掉以后，下一行又用它。
    await run(app.db, "delete from search_rows where id > ?", ids.at(-20)!);
    await add({ kind: "memory", item: "memory-again", part: "body" });
    const [now] = await same();
    expect(now.some((h) => h.item === "memory-again")).toBe(true);
    // 每次建索引都把几列原样重写，不算变了。
    const log = async () => (await one<{ n: number }>(app.db, "select count(*) n from vector_log"))!.n, before = await log();
    await run(app.db, "update search_rows set kind = kind, item = item, space_id = space_id, live = live, at = at, title = '退款'");
    expect(await log()).toBe(before);
    await same();
  });

  it("还没装完、落下太多、换了模型时先从库里取，不等也不空着，装好以后照样对", async () => {
    await fill(1400);
    const q = vector(), want = await scanRows(app.db, q, everything);
    expect(want[0].length).toBeGreaterThan(300);
    expect(await ready()).toBe(false);
    expect(await scanRows(app.db, q, everything, undefined, held)).toEqual(want);
    await loaded();
    await same();

    await run(app.db, "update search_rows set at = ? where embedding is not null", day(1));
    expect(await ready()).toBe(false);
    expect(await scanRows(app.db, q, everything, undefined, held)).toEqual(await scanRows(app.db, q, everything));
    await loaded();
    await same();

    await run(app.db, "update search_rows set embedding = null");
    await run(app.db, "delete from vector_log");
    await run(app.db, "insert into kv(key, value) values('embedding_model', '新模型')");
    await add({ kind: "memory", item: "memory-new", part: "body" });
    expect(await ready()).toBe(false);
    await loaded();
    const [now] = await same();
    expect(now.map((h) => h.item)).toEqual(["memory-new"]);
  });

  it("正在装时被清空，装了一半的不留下", async () => {
    await fill(700);
    await held.warm(app.db);
    expect(await ready()).toBe(false);
    held.clear();
    await rested();
    await new Promise((go) => setTimeout(go, 50));
    expect(held.stats()).toEqual({ rows: 0, bytes: 0 });
    expect(await ready()).toBe(false);
    await loaded();
    await same();
  });
});
