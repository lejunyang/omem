import { expect, it, vi } from "vitest";
import { chatsToRecut, nextToRecut, planRecut, recutSome } from "../../../src/context/sources/chunk-index.ts";
import { adoptPending } from "../../../src/context/sources/intake/archive.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import * as db from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { testApp } from "../../helpers.ts";
import { postgresPlan, sqlitePlan, usesIndex } from "../../db-backends.ts";

/**
 * Queries that run on the main thread on every call and once scanned whole tables. SQLite: the planner
 * picks the index. PostgreSQL and MySQL: the index can serve the query.
 */
const expectIndex = async (app: Awaited<ReturnType<typeof testApp>>, sql: string, params: string[], sqlite: RegExp, indexes: string[], table: string) => {
  const plan = await sqlitePlan(app.db, sql, ...params);
  if (plan) {
    expect(plan.join("\n")).toMatch(sqlite);
    return plan.join("\n");
  }
  if (db.dbBackend(app.db) === "mysql") {
    const rows = await db.all<{ possible_keys: string | null }>(app.db, "explain format=traditional " + sql, ...params);
    const possible = rows.flatMap(row => row.possible_keys?.split(",") ?? []);
    expect(indexes.some(index => possible.includes(index)), JSON.stringify(rows)).toBe(true);
    return null;
  }
  const pg = (await postgresPlan(app.db, sql, params, indexes))!;
  expect(indexes.some(index => usesIndex(pg, index)), pg).toBe(true);
  expect(pg).not.toMatch(new RegExp(`Seq Scan on ${table}\\b`));
  return null;
};

it("counts a page's stale citations through an index, not a scan per page", async () => {
  const app = await testApp();
  try {
    const detail = await expectIndex(app, `select p.slug,
      (select count(distinct c.source_id) from page_cites c join sources s on s.id = c.source_id where c.page_id = p.id and (s.hash != c.hash or s.deleted_at is not null)) stale
     from pages p where p.space_id = ? order by p.slug`, ["personal"], /SEARCH c USING INDEX page_cites_page/, ["page_cites_page"], "page_cites");
    if (detail !== null) expect(detail).not.toMatch(/SCAN c\b/);
  } finally { app.db.close(); }
});

it("finds symbols by name and by qualified name through indexes", async () => {
  const app = await testApp();
  try {
    const sel = "select y.id from symbols y join sources s on s.id = y.source_id where";
    const byName = `${sel} y.name = ? and y.space_id in (?, ?) and s.deleted_at is null order by y.id limit 20`;
    await expectIndex(app, byName, ["f", "a", "b"], /USING INDEX symbols_(any_)?name/, ["symbols_name", "symbols_any_name"], "symbols");
    await expectIndex(app, `${sel} y.qname = ? and y.space_id in (?, ?) and s.deleted_at is null order by y.id limit 20`, ["A.f", "a", "b"], /USING INDEX symbols_qname/, ["symbols_qname"], "symbols");
    await expectIndex(app, `${sel} y.qname = ? and s.deleted_at is null order by y.id limit 20`, ["A.f"], /USING INDEX symbols_qname/, ["symbols_qname"], "symbols");
    await expectIndex(app, `${sel} y.name = ? and s.deleted_at is null order by y.id limit 20`, ["f"], /USING INDEX symbols_any_name/, ["symbols_any_name"], "symbols");
  } finally { app.db.close(); }
});

it("finds a source by its address alone through an index", async () => {
  const app = await testApp();
  try {
    // The chat-name, work-state and citation helpers look a chat up as lark:<id> without knowing its space.
    for (const sql of [
      "select title from sources where uri = ? and deleted_at is null limit 1",
      "select title from sources where uri = ? and deleted_at is null order by updated_at desc limit 1",
      "select id, title, space_id from sources where uri = ? and deleted_at is null limit 1",
      "select captured_at from sources where uri = ? order by captured_at limit 1",
    ]) {
      const detail = await expectIndex(app, sql, ["lark:oc_example"],
        /SEARCH sources USING (?:COVERING )?INDEX sources_uri(?:_route)? \(uri=\?(?: AND deleted_at=\?)?\)/, ["sources_uri", "sources_uri_route"], "sources");
      if (detail !== null) expect(detail).not.toMatch(/SCAN sources\b/);
    }
  } finally { app.db.close(); }
});

it("finds the material waiting to be filed from the routes that wait, not from every source", async () => {
  const app = await testApp();
  // Somewhere to file it to: without another space nothing is looked for.
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  const all = vi.spyOn(db, "all");
  try {
    await adoptPending(app, 0);
    const [, sql, ...params] = all.mock.calls.find(([, sql]) => sql.includes("source_routes r"))!;
    const plan = await sqlitePlan(app.db, sql, ...params);
    // PostgreSQL picks the order from its own statistics.
    if (!plan) return;
    expect(plan[0]).toMatch(/^SCAN r\b|^SEARCH r\b/);
    expect(plan.join("\n")).toMatch(/SEARCH s USING INDEX sqlite_autoindex_sources_\d \(id=\?\)/);
    expect(plan.join("\n")).not.toMatch(/SCAN s\b/);
  } finally { all.mockRestore(); app.db.close(); }
});

it("finds the chats to cut again, and that one is still as it was read, without reading past their texts", async () => {
  const app = await testApp();
  try {
    const { id } = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_plan", title: "退款群", text: "能退吗\n能退" });
    await db.run(app.db, "update sources set chat_cut = 0 where id = ?", id);
    const plan = (await planRecut(app, id))!, one = vi.spyOn(db, "one");
    const all = vi.spyOn(db, "all");
    expect([await chatsToRecut(app), await nextToRecut(app)]).toEqual([1, id]);
    await recutSome(app, plan, 9);
    const asked = [...one.mock.calls, ...all.mock.calls].filter(([, sql]) => /\bfrom sources\b/.test(sql)).map(([, sql, ...params]) => [sql, params as string[]] as const);
    vi.restoreAllMocks();
    expect(asked).toHaveLength(3);
    for (const [sql, params] of asked) {
      const how = await expectIndex(app, sql, params, /SEARCH sources (EXISTS )?USING COVERING INDEX sources_chat_cut \(chat_cut=\? AND kind=\? AND deleted_at=\?/, ["sources_chat_cut"], "sources");
      if (how !== null) expect(how).not.toContain("TEMP B-TREE");
    }
  } finally {
    vi.restoreAllMocks();
    app.db.close();
  }
});
