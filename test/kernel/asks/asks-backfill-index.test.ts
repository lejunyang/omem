import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { migrations, openDb } from "../../../src/core/db.ts";
import { askCandidates } from "../../../src/context/search/asks/asks-backfill.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { pgMode, testApp } from "../../helpers.ts";
import { postgresPlan, sqlitePlan, usesIndex } from "../../db-backends.ts";

// Builds a library one migration behind by running every SQLite migration: over 20 seconds on a slow machine.
it("preserves the backlinks index without reading links in scoped or unscoped backfill queries", { timeout: 120_000 }, () => {
  const home = mkdtempSync(join(tmpdir(), "omem-backlinks-index-"));
  const path = join(home, "omem.db");
  // Stop at this migration's predecessor even after later migrations are appended.
  const version = migrations.findIndex(sql => sql.includes("create index page_links_to "));
  expect(version).toBeGreaterThan(0);
  // SQLite: a library from before the index. PostgreSQL installs the baseline whole; there the same
  // checks run against it.
  if (!pgMode) {
    const old = new DatabaseSync(path);
    try {
      for (const migration of migrations.slice(0, version)) old.exec(migration);
      old.exec(`pragma user_version=${version}`);
      old.exec(`insert into page_links(from_id,to_id) values
        ('personal/a','personal/target'), ('personal/b','personal/target'), ('personal/a','personal/other')`);
      const plan = old.prepare("explain query plan select count(*) from page_links where to_id=?").all("personal/target");
      expect(plan.some(row => String(row.detail).includes("SCAN page_links"))).toBe(true);
    } finally { old.close(); }
  }

  const app = testApp(home);
  const prepare = app.db.prepare.bind(app.db);
  const plans: string[][] = [];
  const spy = vi.spyOn(app.db, "prepare").mockImplementation(sql => {
    const statement = prepare(sql);
    if (sql.includes("from page_links")) {
      const execute = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...params) => {
        plans.push(pgMode ? [sql] : prepare(`explain query plan ${sql}`).all(...params).map(row => String(row.detail)));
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
    spy.mockRestore();
    const plan = sqlitePlan(app.db, "select count(*) from page_links where to_id=?", "personal/target");
    if (plan) {
      expect(plan.some(detail => detail.includes("SEARCH page_links USING COVERING INDEX page_links_to (to_id=?)"))).toBe(true);
      expect(plan.some(detail => detail.includes("SCAN page_links"))).toBe(false);
    } else {
      const pg = postgresPlan(app.db, "select count(*) from page_links where to_id=?", ["personal/target"], ["page_links_to"])!;
      expect(usesIndex(pg, "page_links_to"), pg).toBe(true);
    }
  } finally {
    spy.mockRestore();
    app.db.close();
  }
  if (pgMode) { rmSync(home, { recursive: true, force: true }); return; }
  const reopened = openDb(path);
  try {
    expect(reopened.prepare("select count(*) n from page_links").get()?.n).toBe(3);
    expect(reopened.prepare("pragma index_info(page_links_to)").all().map(row => row.name)).toEqual(["to_id"]);
  } finally {
    reopened.close();
    rmSync(home, { recursive: true, force: true });
  }
});
