import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../../../src/app/module-code.ts";
import { App } from "../../../../src/core/app.ts";
import { all, one, openDb, run } from "../../../../src/core/db.ts";
import { textIndex } from "../../../../src/context/search/text-index.ts";
import { terms } from "../../../../src/context/search/tokenize.ts";
import { embeddingStatus } from "../../../../src/context/search/vectors/embeddings.ts";
import { pack } from "../../../../src/context/search/vectors/vector-codec.ts";
import { chatsToRecut, nextToRecut, planRecut, recutSome } from "../../../../src/context/sources/chunk-index.ts";
import { CHAT_CUT, chunkSource } from "../../../../src/context/sources/chunk.ts";
import { startRecut } from "../../../../src/context/sources/jobs/recut.ts";
import { deleteSource, reindexSource, sourceText, upsertSource } from "../../../../src/context/sources/store.ts";
import { openHome, testApp, until } from "../../../helpers.ts";
import { sqliteOnly } from "../../../test-database.ts";
import { cutAsBefore, cutOf, line, segments, tag, talk, uncovered } from "./chat-lines.ts";

const VECTOR = pack(new Float32Array([1, 0]));
const QUICK = { first: 0, rest: 0, poll: 1, idle: 3600_000 };
const save = async (app: App, chat: string, lines: string[]) => (await upsertSource(app, { spaceId: "personal", kind: "chat", uri: `lark:${chat}`, title: "退款群", text: lines.join("\n"), meta: { chatId: chat } })).id;
const shape = async (app: App, id: string) => (await segments(app, id)).map((c) => [c.line_start, c.line_end, c.text]);
const whole = (lines: string[]) => chunkSource("chat", "lark:oc", "退款群", lines.join("\n")).chunks.map((c) => [c.lineStart, c.lineEnd, c.text]);
const row = (app: App, id: string) => one(app.db, "select hash, updated_at, meta from sources where id = ?", id);
afterEach(() => { vi.restoreAllMocks(); });

describe("chats of an earlier cut", () => {
  it("are cut again in the background, the one with the latest message first, and counted until then", async () => {
    const app = await testApp();
    app.config.embeddings.provider = "none";
    const chats: Record<string, { id: string; lines: string[] }> = {};
    for (const [name, day, n] of [["oc_old", 1, 90], ["oc_new", 9, 130], ["oc_mid", 5, 40]] as const) {
      const lines = talk(n, day * 1000), id = await save(app, name, lines);
      chats[name] = { id, lines };
      await cutAsBefore(app, id);
      await run(app.db, "update sources set updated_at = ? where id = ?", `2026-12-0${day}T08:00:00.000Z`, id);
    }
    // Not among them: one cut this way, one taken out, a document.
    await save(app, "oc_current", talk(30));
    const gone = await save(app, "oc_gone", talk(30));
    await cutAsBefore(app, gone);
    await deleteSource(app, gone);
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "docs/refund.md", title: "退款说明", text: "# 退款\n\n七天内可以退。" });
    expect([await chatsToRecut(app), (await embeddingStatus(app)).recut]).toEqual([3, 3]);
    expect(await nextToRecut(app)).toBe(chats.oc_new.id);
    expect(await nextToRecut(app, new Set([chats.oc_new.id]))).toBe(chats.oc_mid.id);
    const before = await row(app, chats.oc_old.id);
    const order: string[] = [], work = startRecut(app, { ...QUICK, most: 4, done: (id) => { order.push(id); } });
    await until(async () => order.length === 3);
    await work.stop();
    expect(order).toEqual([chats.oc_new.id, chats.oc_mid.id, chats.oc_old.id]);
    expect([await chatsToRecut(app), (await embeddingStatus(app)).recut]).toEqual([0, 0]);
    for (const { id, lines } of Object.values(chats)) {
      expect(await shape(app, id)).toEqual(whole(lines));
      expect((await segments(app, id)).every((c) => c.at === "2026-11-01T10:00:00.000Z")).toBe(true);
      expect(await cutOf(app, id)).toBe(CHAT_CUT);
    }
    // Nothing else of the chat is touched, and its words lead to the new segments only.
    expect(await row(app, chats.oc_old.id)).toEqual(before);
    const ids = new Set((await all<{ id: number }>(app.db, "select id from chunks")).map((c) => c.id));
    for (const n of [1000, 1045, 1089]) {
      const hits = await (await textIndex(app)).query("chunk", { terms: terms(tag(n)), limit: 10 });
      expect(hits.length).toBeGreaterThan(0);
      for (const h of hits) expect(ids.has(Number(h.id))).toBe(true);
    }
    app.db.close();
  });

  it("go on where a restart cut it short, with every line in a segment all along", async () => {
    let app = await testApp();
    const lines = talk(420), id = await save(app, "oc_long", lines);
    await cutAsBefore(app, id, VECTOR);
    const most = 6, written = new Set<number>();
    let plan = (await planRecut(app, id))!;
    const step = async () => {
      const r = (await recutSome(app, plan, most))!;
      for (const c of r.added) written.add(c);
      const now = await segments(app, id);
      expect(uncovered(lines, now)).toEqual([]);
      expect(now.map((c) => c.line_start)).toEqual(now.map((c) => c.line_start).sort((a, b) => a - b));
      expect([...written].filter((c) => !now.some((s) => s.id === c))).toEqual([]);
      return r;
    };
    // From the end: what was said last is what is asked for first.
    const first = await step();
    expect([first.done, first.added.length]).toEqual([false, most]);
    expect(Math.max(...(await segments(app, id)).filter((c) => !first.added.includes(c.id)).map((c) => c.line_end))).toBeLessThan(420);
    await step();
    const home = app.home;
    app.db.close();
    app = await openHome(home);
    expect(await chatsToRecut(app)).toBe(1);
    plan = (await planRecut(app, id))!;
    while (!(await step()).done) { /* some more */ }
    expect(await shape(app, id)).toEqual(whole(lines));
    expect(written.size).toBe(whole(lines).length);
    expect([await planRecut(app, id), await chatsToRecut(app)]).toEqual([null, 0]);
    app.db.close();
  });

  it("wait while many of those written last have no vector yet, not for one that never gets any", async () => {
    const app = await testApp();
    app.config.embeddings.provider = "local";
    const most = 3, ahead = 7, recent = 12, lines = talk(150), ids: string[] = [];
    // A few short ones go together; a long one takes several rounds.
    for (const [name, n] of [["oc_a", 150], ["oc_b", 30], ["oc_c", 30]] as const) ids.push(await save(app, name, lines.slice(0, n)));
    for (const [i, id] of ids.entries()) {
      await cutAsBefore(app, id, VECTOR);
      await run(app.db, "update sources set updated_at = ? where id = ?", `2026-12-0${i + 1}T08:00:00.000Z`, id);
    }
    const work = startRecut(app, { ...QUICK, most, ahead, recent });
    const missing = async () => (await one<{ n: number }>(app.db, "select count(*) n from chunks where embedding is null"))!.n;
    await until(async () => await missing() >= ahead);
    // However often it is asked again meanwhile.
    await until(() => false, 200);
    expect(await missing()).toBeLessThan(ahead + most + 8);
    expect(await cutOf(app, ids[0])).toBe(0);
    // The first one written is refused each time.
    const { never } = (await one<{ never: number }>(app.db, "select min(id) never from chunks where embedding is null"))!;
    for (let round = 0; round < 200 && await chatsToRecut(app); round++) {
      await run(app.db, "update chunks set embedding = ? where embedding is null and id <> ?", VECTOR, never);
      await until(async () => await missing() >= ahead || !await chatsToRecut(app));
      expect(await missing()).toBeLessThan(ahead + most + 8);
    }
    await work.stop();
    expect([await chatsToRecut(app), await one(app.db, "select embedding from chunks where id = ?", never)]).toEqual([0, { embedding: null }]);
    for (const [i, id] of ids.entries()) expect(await shape(app, id)).toEqual(whole(lines.slice(0, [150, 30, 30][i])));
    app.db.close();
  });

  it("keep what is said, changed and deleted while they are cut", async () => {
    const app = await testApp();
    let lines = talk(200);
    const id = await save(app, "oc_busy", lines);
    await cutAsBefore(app, id, VECTOR);
    // So few at a time that it is not through before the last change, whichever of the two writes first: from then on a change only cuts its own segment again.
    const some = async () => recutSome(app, (await planRecut(app, id))!, 3);
    for (let round = 0; await chatsToRecut(app) && round < 100; round++) {
      if (round < 12) {
        lines = [...lines.map((l, i) => (i === (round * 37) % 200 ? line(i, `，第 ${round} 次改`) : l)), ...talk(1, lines.length)];
        await Promise.all([some(), save(app, "oc_busy", lines)]);
      } else await some();
      expect(uncovered(lines, await segments(app, id))).toEqual([]);
    }
    expect((await sourceText(app, id)).split("\n")).toEqual(lines);
    expect(await shape(app, id)).toEqual(whole(lines));
    app.db.close();
  });

  it("do not hold the others up when one of them fails", async () => {
    const app = await testApp();
    app.config.embeddings.provider = "none";
    const bad = await save(app, "oc_bad", talk(60)), good = await save(app, "oc_good", talk(60));
    for (const id of [bad, good]) await cutAsBefore(app, id);
    await run(app.db, "update sources set updated_at = '2099-01-01T00:00:00.000Z' where id = ?", bad);
    const index = await textIndex(app), put = index.put.bind(index);
    vi.spyOn(index, "put").mockImplementation(async (kind, records) => {
      if (kind === "chunk" && await one(app.db, "select 1 from chunks where id = ? and source_id = ?", Number(records[0]?.id ?? 0), bad)) throw new Error("索引写不进去");
      return put(kind, records);
    });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const order: string[] = [], work = startRecut(app, { ...QUICK, done: (id) => { order.push(id); } });
    await until(() => order.length);
    await work.stop();
    expect([order, await cutOf(app, bad), await chatsToRecut(app)]).toEqual([[good], 0, 1]);
    expect(warned.mock.calls.flat().join()).toContain("索引写不进去");
    // All of what it had is still there.
    expect((await segments(app, bad)).map((c) => c.line_start)).toEqual([1, 21, 41]);
    app.db.close();
  });

  it("keep a segment that stays as it is, its vector too, and give it the time it did not have", async () => {
    const app = await testApp();
    const lines = ["[2026-12-30 23:58] 小王: 能退吗", "[2026-12-31 00:02] 小林: 能退"], id = await save(app, "oc_short", lines);
    await cutAsBefore(app, id, VECTOR);
    const before = await segments(app, id);
    expect(before.map((c) => [c.at, c.embedded])).toEqual([[null, 1]]);
    expect(await recutSome(app, (await planRecut(app, id))!, 100)).toEqual({ added: [], done: true });
    expect(await segments(app, id)).toEqual([{ ...before[0], ord: 1, at: "2026-12-31T00:02:00.000Z" }]);
    expect(await cutOf(app, id)).toBe(CHAT_CUT);
    // Each of the earlier numbers is looked for. Raised, CHAT_CUT needs the one before it in the queries.
    for (let cut = 0; cut < CHAT_CUT; cut++) {
      await run(app.db, "update sources set chat_cut = ? where id = ?", cut, id);
      expect([await chatsToRecut(app), await nextToRecut(app), (await planRecut(app, id))?.chat.id]).toEqual([1, id, id]);
    }
    app.db.close();
  });

  it("are cut this way at once when they come from another device or out of hiding", async () => {
    const app = await testApp();
    const lines = talk(60), id = await save(app, "oc_theirs", lines);
    await cutAsBefore(app, id);
    for (const theirs of [0, CHAT_CUT + 1]) {
      await run(app.db, "update sources set chat_cut = ? where id = ?", theirs, id);
      await reindexSource(app, id);
      expect([await cutOf(app, id), await shape(app, id)]).toEqual([CHAT_CUT, whole(lines)]);
      expect(new Set((await segments(app, id)).map((c) => c.at))).toEqual(new Set(["2026-11-01T10:00:00.000Z"]));
    }
    app.db.close();
  });

  it("are found in a library of the version before", async () => {
    if (sqliteOnly("从旧版的 SQLite 文件升级")) return;
    const home = mkdtempSync(join(tmpdir(), "omem-recut-")), lines = talk(70), text = lines.join("\n");
    try {
      const old = openDb(join(home, "omem.db"), { through: 342 });
      await run(old, "insert into spaces(id, name, kind, created_at, updated_at) values('team','项目甲','project','2026-12-01','2026-12-01')");
      await run(old, "insert into sources(id, space_id, kind, uri, title, hash, text, captured_at, updated_at) values('s_old','team','chat','lark:oc_old','退款群','h',?,'2026-12-01','2026-12-01')", text);
      for (let at = 0, ord = 0; at < 60; at += 20, ord++)
        await run(old, "insert into chunks(source_id, space_id, ord, kind, title, line_start, line_end, text) values('s_old','team',?,'message','退款群',?,?,?)", ord, at + 1, Math.min(at + 24, 70), lines.slice(at, at + 24).join("\n"));
      old.close();
      const app = await App.open(home);
      try {
        app.config.embeddings.provider = "none";
        expect(await chatsToRecut(app)).toBe(1);
        const order: string[] = [], work = startRecut(app, { ...QUICK, done: (id) => { order.push(id); } });
        await until(() => order.length);
        await work.stop();
        expect([await cutOf(app, "s_old"), await shape(app, "s_old")]).toEqual([CHAT_CUT, whole(lines)]);
      } finally { app.db.close(); }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});
