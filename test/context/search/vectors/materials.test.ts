import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import * as db from "../../../../src/core/db.ts";
import { all, one, run, tx } from "../../../../src/core/db.ts";
import { seqEach } from "../../../../src/core/seq.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { andNot, PASSAGE, type SkipRule } from "../../../../src/context/search/context-off.ts";
import { Materials } from "../../../../src/context/search/vectors/materials.ts";
import { MemoryIndex } from "../../../../src/context/search/vectors/vectors.ts";
import { pack, storedScore } from "../../../../src/context/search/vectors/vector-codec.ts";
import { rested, testApp } from "../../../helpers.ts";

// 固定的随机数。
const DIMS = 20;
let state = 1;
const random = () => { state = Math.imul(state ^ (state >>> 15), 2246822519) + 0x6d2b79f5 | 0; return ((state ^ (state >>> 13)) >>> 0) / 4294967296; };
const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)];
const vector = () => Float32Array.from({ length: DIMS }, () => random() - 0.5);
const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T08:00:00.000Z`;

let app: App;
beforeEach(async () => { app = await testApp(); state = 1; await createSpace(app, { id: "shop", name: "示例商城", kind: "project" }); });
afterEach(async () => { await rested(); app.db.close(); });

const material = (id: string, kind: string, uri: string, at: string, space = "shop") =>
  run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values(?,?,?,?,?,?,?,?,?)", id, space, kind, uri, id, id, "退款说明", at, at);
/** 一批同一份材料的片段；`at` 是这一段自己的时间。 */
const passages = (id: string, n: number, { space = "shop", at = null as string | null } = {}) => {
  const rows = Array.from({ length: n }, (_, i) => [id, space, i, "退款", pack(vector()), at]);
  return run(app.db, `insert into chunks(source_id,space_id,ord,kind,line_start,line_end,text,embedding,at) values ${rows.map(() => "(?,?,?,'window',1,1,?,?,?)").join(",")}`, ...rows.flat());
};
/** 各种材料混着写，群聊隔一阵写一段，和别的交错。 */
async function library() {
  const chats = Array.from({ length: 6 }, (_, i) => `chat-${i}`);
  await tx(app.db, async () => {
    for (const [i, id] of chats.entries()) await material(id, "chat", `chat:${i}`, day(5 + i * 4));
    await seqEach(Array.from({ length: 60 }), async (_, i) => {
      const kind = pick(["doc", "doc", "code", "work", "web"]), uri = kind === "work" ? pick(["work/数据/口径/退款率.", "work/关注/上线.", "work/周报."]) : `${kind}/`;
      await material(`m-${i}`, kind, `${uri}${i}`, day(1 + Math.floor(random() * 28)));
      await passages(`m-${i}`, 1 + Math.floor(random() * 12));
      if (random() < 0.6) { const c = Math.floor(random() * 6); await passages(chats[c], 1, { at: random() < 0.2 ? null : day(1 + Math.floor(random() * (4 + c * 4))) }); }
    });
  });
}
const all_ = { doc: { kind: "doc" }, code: { kind: "code" }, work: { kind: "work" }, web: { kind: "web" }, chat: { kind: "chat" } };
const RULES: Record<string, SkipRule[]> = {
  "只要群聊": [all_.doc, all_.code, all_.work, all_.web],
  "一份都没有的种类": Object.values(all_),
  "只要口径": [all_.doc, all_.code, all_.web, all_.chat, { kind: "work", unless: [{ uriPrefix: "work/数据/口径/" }] }],
  "不要案例": [{ uriPrefix: "work/关注/" }],
  "二十号以后的": Object.values(all_).map((r) => ({ ...r, before: day(20) })),
  "只要群聊，十号以后的": [all_.doc, all_.code, all_.work, all_.web, { kind: "chat", before: day(10) }],
  "不要文档，留下这两份": [{ kind: "doc", keep: ["m-1", "m-2", "m-3", "m-4"] }],
};
/** 库里照同一组条件查出来该留哪些。 */
const wanted = async (rules: readonly SkipRule[]) => {
  const out = andNot(rules, PASSAGE);
  return (await all<{ id: number }>(app.db, `select c.id from chunks c join sources s on s.id = c.source_id where c.space_id = 'shop'${out.sql} order by c.id`, ...out.params)).map((r) => r.id);
};
const there = async () => (await all<{ id: number }>(app.db, "select id from chunks where space_id = 'shop' order by id")).map((r) => r.id);
async function agrees(m: Materials) {
  for (const [name, rules] of Object.entries(RULES)) {
    const drops = await m.drops(app.db, rules);
    expect((await there()).filter((id) => !drops(id)), name).toEqual(await wanted(rules));
  }
}

describe("每段属于哪份材料", () => {
  it("按规则留下的和在库里逐段查的一样，材料和片段变了以后也一样", async () => {
    await library();
    const m = await Materials.read(app.db, "shop");
    await agrees(m);

    const ids = await there(), changed = new Set<number>();
    // 一份文档重新切过，编号都是新的；群聊又多了几段；删掉一份；新来一份。
    const old = (await all<{ id: number }>(app.db, "select id from chunks where source_id = 'm-0'")).map((r) => r.id);
    await run(app.db, "delete from chunks where source_id = 'm-0'");
    await run(app.db, "update sources set updated_at = ? where id = 'm-0'", day(27));
    await passages("m-0", 5);
    await run(app.db, "update sources set updated_at = ? where id = 'chat-2'", day(26));
    await passages("chat-2", 1, { at: day(26) });
    const gone = (await all<{ id: number }>(app.db, "select id from chunks where source_id = 'm-5'")).map((r) => r.id);
    await run(app.db, "delete from chunks where source_id = 'm-5'");
    await run(app.db, "update sources set deleted_at = ? where id = 'm-5'", day(27));
    await material("new", "work", "work/数据/口径/客单价.md", day(25));
    await passages("new", 2);
    for (const id of [...old, ...gone, ...(await there()).filter((id) => !ids.includes(id))]) changed.add(id);
    expect(await m.follow(app.db, changed)).toBe(true);
    await agrees(m);
    // 变得太多时说一声，由调用方重新读。
    expect(await m.follow(app.db, new Set(Array.from({ length: 5001 }, (_, i) => i)))).toBe(false);
  });

  it("按意思找时名次和分数跟逐段查的一样，别的空间的原件也照规则来", async () => {
    await library();
    await createSpace(app, { id: "other", name: "别处", kind: "project" });
    for (const [id, kind, at] of [["there-doc", "doc", day(24)], ["there-chat", "chat", day(24)], ["there-old", "doc", day(2)]] as const) { await material(id, kind, `u/${id}`, at, "other"); await passages(id, 3, { space: "other" }); }
    const index = new MemoryIndex(), originals = ["there-doc", "there-chat", "there-old"];
    await index.prepare(app, ["shop"]);
    const rows = await all<{ id: number; embedding: Uint8Array }>(app.db, "select id, embedding from chunks order by space_id desc, id");
    for (const [name, rules] of Object.entries({ "不限": [], ...RULES })) for (let n = 0; n < 4; n++) {
      const q = vector(), out = andNot(rules, PASSAGE);
      const keep = new Set((await all<{ id: number }>(app.db, `select c.id from chunks c join sources s on s.id = c.source_id where 1 = 1${out.sql}`, ...out.params)).map((r) => r.id));
      const want = rows.filter((r) => keep.has(r.id)).map((r) => ({ chunkId: r.id, score: storedScore(q, r.embedding) })).sort((a, b) => b.score - a.score).slice(0, 15);
      expect(await index.search(app, q, ["shop"], 15, originals, rules), name).toEqual(want);
    }
  });

  it("两万段都不是要的种类时，查库的次数不跟着段数走", async () => {
    await tx(app.db, async () => {
      for (let i = 0; i < 40; i++) { await material(`doc-${i}`, "doc", `doc/${i}`, day(3)); await passages(`doc-${i}`, 500); }
      await material("chat", "chat", "chat:退款群", day(4));
      await passages("chat", 3, { at: day(4) });
    });
    const index = new MemoryIndex(), only: SkipRule[] = [{ kind: "doc" }], mine = (await all<{ id: number }>(app.db, "select id from chunks where source_id = 'chat'")).map((r) => r.id);
    await index.prepare(app, ["shop"]);
    const spies = (["all", "one", "iterate"] as const).map((name) => vi.spyOn(db, name)), asked = () => spies.reduce((n, s) => n + s.mock.calls.length, 0);
    try {
      for (const rules of [only, [{ kind: "doc", before: day(4) }, { kind: "chat", before: day(1) }], [{ uriPrefix: "doc/" }]] satisfies SkipRule[][])
        expect((await index.search(app, vector(), ["shop"], 60, undefined, rules)).map((h) => h.chunkId).sort((a, b) => a - b)).toEqual(mine);
      expect(asked()).toBeLessThan(10);
      for (const s of spies) s.mockClear();
      // 读过一遍以后，不再为它查库。
      expect(await index.search(app, vector(), ["shop"], 60, undefined, only)).toHaveLength(3);
      expect(asked()).toBe(0);
    } finally { for (const s of spies) s.mockRestore(); }
    // 新来的一段也跟上了。
    await passages("chat", 1, { at: day(4) });
    await index.prepare(app, ["shop"]);
    expect(await index.search(app, vector(), ["shop"], 60, undefined, only)).toHaveLength(4);
    expect((await one<{ n: number }>(app.db, "select count(*) n from chunks"))!.n).toBe(20_004);
  });
});
