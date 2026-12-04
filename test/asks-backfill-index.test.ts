import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { migrations, openDb } from "../src/core/db.ts";
import { askCandidates } from "../src/search/asks-backfill.ts";
import { writePage } from "../src/wiki/store.ts";
import { testApp } from "./helpers.ts";

it("preserves the backlinks index without reading links in scoped or unscoped backfill queries", () => {
  const home = mkdtempSync(join(tmpdir(), "omem-backlinks-index-"));
  const path = join(home, "omem.db");
  // Stop at this migration's predecessor even after later migrations are appended.
  const version = migrations.findIndex(sql => sql.includes("create index page_links_to "));
  expect(version).toBeGreaterThan(0);
  const old = new DatabaseSync(path);
  try {
    for (const migration of migrations.slice(0, version)) old.exec(migration);
    old.exec(`pragma user_version=${version}`);
    old.exec(`insert into page_links(from_id,to_id) values
      ('personal/a','personal/target'), ('personal/b','personal/target'), ('personal/a','personal/other')`);
    const plan = old.prepare("explain query plan select count(*) from page_links where to_id=?").all("personal/target");
    expect(plan.some(row => String(row.detail).includes("SCAN page_links"))).toBe(true);
  } finally { old.close(); }

  const app = testApp(home);
  const prepare = app.db.prepare.bind(app.db);
  const plans: string[][] = [];
  const spy = vi.spyOn(app.db, "prepare").mockImplementation(sql => {
    const statement = prepare(sql);
    if (sql.includes("from page_links")) {
      const execute = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...params) => {
        plans.push(prepare(`explain query plan ${sql}`).all(...params).map(row => String(row.detail)));
        return execute(...params);
      });
    }
    return statement;
  });
  try {
    for (const [i, slug] of ["target", "other", "uncited"].entries()) {
      const page = writePage(app, "personal", slug, { meta: { title: slug }, body: "协议说明" }, { commit: false });
      prepare("update pages set updated_at=? where id=?").run(`2026-01-0${i + 1}`, page.id);
    }
    const scoped = askCandidates(app, "personal");
    expect(scoped.map(c => [c.target, c.cited])).toEqual([
      ["page:personal/uncited", 0], ["page:personal/other", 0], ["page:personal/target", 0],
    ]);
    expect(askCandidates(app)).toEqual(scoped);
    expect(plans).toEqual([]);
    const plan = prepare("explain query plan select count(*) from page_links where to_id=?").all("personal/target");
    expect(plan.some(row => String(row.detail).includes("SEARCH page_links USING COVERING INDEX page_links_to (to_id=?)"))).toBe(true);
    expect(plan.some(row => String(row.detail).includes("SCAN page_links"))).toBe(false);
  } finally {
    spy.mockRestore();
    app.db.close();
  }
  const reopened = openDb(path);
  try {
    expect(reopened.prepare("select count(*) n from page_links").get()?.n).toBe(3);
    expect(reopened.prepare("pragma index_info(page_links_to)").all().map(row => row.name)).toEqual(["to_id"]);
  } finally {
    reopened.close();
    rmSync(home, { recursive: true, force: true });
  }
});
