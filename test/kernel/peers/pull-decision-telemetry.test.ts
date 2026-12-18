import { execFileSync } from "node:child_process";
import { createWriteStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { describe, expect, it } from "vitest";
import { all, one, openSqliteFile, run, sqliteExec, type Db } from "../../../src/core/db.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { cleanupFetched, mergeLibrary, overwriteLocal, snapshotStream, type Fetched } from "../../../src/kernel/peers/pull.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";

const remoteKey = "fixture-foreign-a0-key";
const remotePayload = "fixture-foreign-a0-body";
const retired = "fixture-expired-a0-body";
const local = "fixture-local-a0-body";

function sample(db: Db, key: string, marker: string) {
  // Multiple pages (including overflow), not just an in-page short record.
  run(db, "insert into decision_send_samples(sample_key,at,detail) values(?,1,?)", key, JSON.stringify({ fixture: marker.repeat(1800) }));
}
const sampleKeys = (db: Db) => all<{ sample_key: string }>(db, "select sample_key from decision_send_samples order by sample_key");
const read = (dir: string) => readFileSync(join(dir, "omem.db"));
const open = (dir: string) => openSqliteFile(join(dir, "omem.db"));
const readDbFiles = (dir: string) => Buffer.concat(["omem.db", "omem.db-wal", "omem.db-journal", "omem.db-shm"]
  .map(name => join(dir, name)).filter(path => existsSync(path)).map(path => readFileSync(path)));
function checkRaw(bytes: Buffer, markers: readonly string[]) {
  for (const marker of markers) expect(bytes.includes(Buffer.from(marker)), marker).toBe(false);
}
async function snapshot(app: ReturnType<typeof testApp>, strip: boolean): Promise<Fetched> {
  const dir = mkdtempSync(join(tmpdir(), "omem-diagnostic-pull-"));
  const archive = join(dir, "snapshot.tar");
  try {
    await pipeline(await snapshotStream(app, { parts: ["files"], strip }), createWriteStream(archive));
    execFileSync("tar", ["-xf", "snapshot.tar"], { cwd: dir });
    const bytes = readFileSync(archive);
    checkRaw(bytes, [remoteKey, remotePayload, retired]);
    rmSync(archive);
    return { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: [] };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true }); throw error;
  }
}
describe.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("local-only decision diagnostics", () => {
  it.each([true, false])("keeps both live and expired diagnostic bytes out of emitted archives (strip=%s)", async strip => {
    const app = testApp();
    try {
      const business = upsertItem(app, undefined, { title: "合成业务条目依然可拉" });
      sample(app.db, remoteKey, remotePayload);
      sample(app.db, "fixture-expired-key", retired);
      sqliteExec(app.db, "pragma secure_delete=off; delete from decision_send_samples where sample_key='fixture-expired-key'; analyze decision_send_samples; pragma wal_checkpoint(truncate);");
      const source = read(app.home);
      for (const marker of [remoteKey, remotePayload, retired]) expect(source.includes(Buffer.from(marker)), marker).toBe(true);
      const fetched = await snapshot(app, strip);
      try {
        checkRaw(read(fetched.dbDir), [remoteKey, remotePayload, retired]);
        const db = open(fetched.dbDir);
        try {
          expect(sampleKeys(db)).toEqual([]);
          expect(one(db, "select title from items where id=?", business.id)).toEqual({ title: "合成业务条目依然可拉" });
          for (const stat of ["sqlite_stat1", "sqlite_stat4"])
            if (one(db, "select name from sqlite_master where name=?", stat)) expect(one(db, `select * from ${stat} where tbl=?`, "decision_send_samples")).toBeUndefined();
        } finally { db.close(); }
      } finally { cleanupFetched(fetched); }
      // The source table and expired page were not scrubbed in the live DB.
      expect(sampleKeys(app.db)).toEqual([{ sample_key: remoteKey }]);
      expect(read(app.home).includes(Buffer.from(retired))).toBe(true);
    } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });

  it("ignores an old producer's records in merge and scrubs the replacement while preserving this device's records", async () => {
    const here = testApp(), there = testApp();
    let localClosed = false, backup: string | undefined, fetched: Fetched | undefined;
    try {
      const business = upsertItem(there, undefined, { title: "来自对端的合成业务条目" });
      sample(here.db, "fixture-local-a0-key", local);
      fetched = await snapshot(there, false);
      // Synthetic legacy producer: A0 rows and stats are present in the received SQLite file.
      const legacy = open(fetched.dbDir);
      try {
        sample(legacy, remoteKey, remotePayload);
        sqliteExec(legacy, "analyze decision_send_samples");
      } finally { legacy.close(); }
      expect(read(fetched.dbDir).includes(Buffer.from(remotePayload))).toBe(true);
      mergeLibrary(here, fetched);
      expect(sampleKeys(here.db)).toEqual([{ sample_key: "fixture-local-a0-key" }]);
      expect(one(here.db, "select title from items where id=?", business.id)).toEqual({ title: "来自对端的合成业务条目" });
      checkRaw(readDbFiles(here.home), [remoteKey, remotePayload]);
      here.db.close(); localClosed = true;
      backup = overwriteLocal(here.home, fetched);
      const replacement = open(here.home);
      try {
        expect(sampleKeys(replacement)).toEqual([{ sample_key: "fixture-local-a0-key" }]);
        expect(one(replacement, "select title from items where id=?", business.id)).toEqual({ title: "来自对端的合成业务条目" });
      } finally { replacement.close(); }
      checkRaw(readDbFiles(here.home), [remoteKey, remotePayload]);
      expect(read(here.home).includes(Buffer.from(local))).toBe(true);
      expect(read(backup).includes(Buffer.from(local))).toBe(true);
      // The received archive and prior local backup are not edited by this operation.
      expect(read(fetched.dbDir).includes(Buffer.from(remotePayload))).toBe(true);
    } finally {
      if (!localClosed) here.db.close();
      there.db.close();
      if (fetched) cleanupFetched(fetched);
      for (const dir of [here.home, there.home, backup]) if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });
});
