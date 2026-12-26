import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BASELINE_VERSION, SCHEMA_VERSION, openDb, openSqliteFile, sqliteAll, sqliteExec, sqliteOne } from "../../../src/core/db.ts";

it("builds the baseline in an empty file and leaves changed seeds alone on reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-baseline-"));
  const path = join(dir, "omem.db");
  try {
    const db = openDb(path, { through: BASELINE_VERSION });
    try {
      expect(await sqliteOne(db, "pragma user_version")).toEqual({ user_version: 296 });
      expect(await sqliteOne(db, "select id, name, role from users")).toEqual({ id: "owner", name: "本人", role: "owner" });
      expect(await sqliteOne(db, "select value from kv where key='asks_fts_cursor'")).toBeUndefined();
      expect((await sqliteOne(db, "select value from kv where key='item_expiry_since'"))!.value).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
      expect((await sqliteAll(db, "select name from pragma_table_list where type='virtual' order by name")).map(r => r.name))
        .toEqual(["chunks_fts", "memories_fts", "pages_fts", "reqs_fts"]);
      await sqliteExec(db, `insert into kv(key,value) values('asks_fts_cursor','old');
        insert into handled_messages(channel,message_id,at,actor,decision) values('handled:rule','m','2026-12-01','rule','handed');
        update users set name='小林'`);
    } finally { db.close(); }

    const reopened = openDb(path);
    try {
      expect(await sqliteOne(reopened, "pragma user_version")).toEqual({ user_version: SCHEMA_VERSION });
      expect(await sqliteOne(reopened, "select value from kv where key='asks_fts_cursor'")).toBeUndefined();
      expect(await sqliteOne(reopened, "select decision,verdict from handled_messages where message_id='m'")).toEqual({ decision: "handed", verdict: null });
      expect(await sqliteOne(reopened, "select name from users")).toEqual({ name: "小林" });
    } finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.each([0, 1, 295])("rejects a nonempty SQLite version %i without changing the file or journal mode", async version => {
  const dir = mkdtempSync(join(tmpdir(), "omem-pre-baseline-"));
  const path = join(dir, "omem.db");
  try {
    const db = openSqliteFile(path);
    try {
      await sqliteExec(db, `create table t(id integer primary key); insert into t values(1); pragma user_version = ${version}`);
    } finally { db.close(); }
    const before = readFileSync(path);
    expect(() => openDb(path)).toThrow(`这份库是第 ${version} 版，比基线（296）旧；先用并基线之前的版本（dbece9793）打开一次升到 296`);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(readdirSync(dir)).toEqual(["omem.db"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
