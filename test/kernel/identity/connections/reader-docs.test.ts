import { seqFilter, seqSome } from "../../../../src/core/seq.ts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { forgetReaders, readerAccess, readerSources, type RowReader } from "../../../../src/kernel/identity/chat-readers.ts";
import type { App } from "../../../../src/core/app.ts";
import * as db from "../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { backgroundRows } from "../../../../src/context/search/read-process.ts";
import { sqlitePlan } from "../../../db-backends.ts";
import { testApp } from "../../../helpers.ts";

/** What this person may read beyond their spaces, asked of every document in turn: the rule itself, slow on a large library. */
const EACH_DOCUMENT = `select s.id from sources s
  where s.kind = 'doc' and s.deleted_at is null and s.visibility not in ('restricted','private') and coalesce(json_extract(s.meta, '$.documentId'), '') != ''
    and (exists(select 1 from lark_doc_public p where p.token = json_extract(s.meta, '$.documentId') and p.open = 1)
      or exists(select 1 from source_access a where a.source_id = s.id and a.user_id = ? and a.allowed = 1))`;

let app: App;
beforeAll(async () => {
  app = await testApp();
  for (const [id, open] of [["u2", "ou_wang"], ["u3", "ou_lin"]]) { await createUser(app, { id, name: id }); await linkIdentity(app, id, "lark", open); }
  // Someone without a Feishu identity here: nothing.
  await createUser(app, { id: "u4", name: "u4" });
  const now = new Date().toISOString();
  const open = (token: string, value: number) => db.run(app.db, "insert into lark_doc_public(token, obj_type, open, checked_at, ok) values(?, 'docx', ?, ?, 1)", token, value, now);
  const answer = (source: string, user: string, allowed: number) => db.run(app.db, "insert into source_access(source_id, user_id, allowed, checked_at) values(?,?,?,?)", source, user, allowed, now);
  // Every combination of: open to the company (yes, no, never checked), each person's answer (yes, no, never asked),
  // how the source is kept (as usual, restricted, private, deleted), and what it is (document, no document id, something else).
  // Written straight to the table: filing 300 sources one by one took longer than a busy machine gives a hook.
  let n = 0;
  const add = (id: string, kind: string, uri: string, meta: object, kept: string) => db.run(app.db,
    `insert into sources(id, space_id, kind, uri, title, hash, text, meta, captured_at, updated_at, deleted_at, visibility) values(?, 'personal', ?, ?, ?, ?, '正文', ?, ?, ?, ?, ?)`,
    id, kind, uri, id, id, JSON.stringify(meta), now, now, kept === "deleted" ? now : null, kept === "deleted" ? "space" : kept);
  await db.tx(app.db, async () => {
  for (const published of [1, 0, null]) for (const wang of [1, 0, null]) for (const lin of [1, null])
    for (const kept of ["space", "restricted", "private", "deleted"]) for (const what of ["doc", "doc-without-id", "doc-empty-id", "note"]) {
      const token = `dox${++n}`;
      const id = `s-${token}`;
      await add(id, what === "note" ? "note" : "doc", `https://tenant.larkoffice.com/docx/${token}`, what === "doc-without-id" ? {} : { documentId: what === "doc-empty-id" ? "" : token }, kept);
      if (published !== null) await open(token, published);
      if (wang !== null) await answer(id, "u2", wang);
      if (lin !== null) await answer(id, "u3", lin);
    }
  // The same document filed twice, one marked open without an address, one open that is not here.
  await add("s-again", "doc", "https://tenant.larkoffice.com/wiki/again", { documentId: "dox1" }, "space");
  await open("", 1);
  await open("doxElsewhere", 1);
  });
});
afterAll(() => app.db.close());

const here: RowReader = async (sql, params) => db.all(app.db, sql, ...params);

it("one document by its id, and the list a search uses, allow what asking about each one does", async () => {
  const everything = (await db.all<{ id: string }>(app.db, "select id from sources")).map(r => r.id);
  for (const user of ["u2", "u3"]) {
    forgetReaders(app);
    const expected = (await db.all<{ id: string }>(app.db, EACH_DOCUMENT, user)).map(r => r.id).sort();
    expect(expected.length).toBeGreaterThan(5);
    expect((await seqFilter(everything, async id => (await readerAccess(app, user, id))?.kind === "doc")).sort()).toEqual(expected);
    expect(await readerSources(app, user, here)).toMatchObject({ complete: true, spaces: ["personal"] });
    expect((await readerSources(app, user, here)).ids.sort()).toEqual(expected);
  }
  expect(await seqSome(everything, id => readerAccess(app, "u4", id))).toBe(false);
  expect(await readerSources(app, "u4", here)).toEqual({ ids: [], spaces: [], complete: true });
});

it("a document linked in one of their chats and never asked about: to be checked, and in the list", async () => {
  const token = "doxLinked";
  const { id } = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `https://tenant.larkoffice.com/docx/${token}`, title: token, text: "linked\n正文", meta: { documentId: token } });
  await db.run(app.db, "insert into lark_doc_links(token, message_id, chat_id) values(?, 'om_1', 'oc_team')", token);
  await db.run(app.db, "insert into lark_chat_members(chat_id, user_id, listed_at) values('oc_team', 'u2', ?)", new Date().toISOString());
  forgetReaders(app);
  expect(await readerAccess(app, "u2", id)).toEqual({ kind: "doc", allowed: "check" });
  expect((await readerSources(app, "u2", here)).ids).toContain(id);
  // Not in that chat.
  expect(await readerAccess(app, "u3", id)).toBeNull();
  expect((await readerSources(app, "u3", here)).ids).not.toContain(id);
  // Feishu said no: gone at once when it is asked about, whatever a list read before still holds.
  await db.run(app.db, "insert into source_access(source_id, user_id, allowed, checked_at) values(?, 'u2', 0, ?)", id, new Date().toISOString());
  expect(await readerAccess(app, "u2", id)).toBeNull();
  forgetReaders(app);
  expect((await readerSources(app, "u2", here)).ids).not.toContain(id);
});

it("lists the documents in the read process, the same ones", async () => {
  forgetReaders(app);
  const near = (await readerSources(app, "u2", here)).ids.sort();
  forgetReaders(app);
  const far = await readerSources(app, "u2", (sql, params) => backgroundRows(app, "reader-docs", sql, params), 20_000);
  expect(far.complete).toBe(true);
  expect(far.ids.sort()).toEqual(near);
});

it("a list that is late or fails leaves the documents out and says so; the next search has it", async () => {
  forgetReaders(app);
  let answer!: () => void;
  const slow: RowReader = async (sql, params) => { await new Promise<void>(r => { answer = r; }); return db.all(app.db, sql, ...params); };
  expect(await readerSources(app, "u2", slow, 5)).toMatchObject({ ids: [], complete: false });
  answer();
  expect((await readerSources(app, "u2", slow, 5_000)).complete).toBe(true);
  forgetReaders(app);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try { expect((await readerSources(app, "u2", async () => { throw new Error("检索通道超时"); })).complete).toBe(false); }
  finally { warn.mockRestore(); }
  expect((await readerSources(app, "u2", here)).complete).toBe(true);
});

it("looks one document up by its id, and starts the list from what is open, answered or linked", async () => {
  forgetReaders(app);
  const id = (await db.one<{ id: string }>(app.db, "select id from sources where kind = 'doc' limit 1"))!.id;
  const one = vi.spyOn(db, "one");
  try {
    await readerAccess(app, "u2", id);
    const [, sql, ...params] = one.mock.calls.find(([, sql]) => sql.includes("lark_doc_public p"))!;
    const plan = (await sqlitePlan(app.db, sql, ...params))?.join("\n");
    // PostgreSQL picks the order from its own statistics.
    if (!plan) return;
    expect(plan).not.toMatch(/SCAN/);
    let list = "";
    await readerSources(app, "u2", async (sql, params) => { list = (await sqlitePlan(app.db, sql, ...params))!.join("\n"); return []; });
    expect(list).toMatch(/SEARCH s USING INDEX sources_doc_token/);
    expect(list).not.toMatch(/SCAN s\b|AUTOMATIC/);
  } finally { one.mockRestore(); }
});
