import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildSnapshot } from "../../../src/kernel/peers/pull-transfer.ts";
import { one, run, sqliteExec } from "../../../src/core/db.ts";
import { sqliteTestApp, testApp } from "../../helpers.ts";

it("a snapshot whose caller hung up stops copying the database and leaves nothing behind", async () => {
  const app = await testApp();
  const into = mkdtempSync(join(tmpdir(), "omem-abort-"));
  try {
    const gone = new AbortController();
    const built = buildSnapshot(app, undefined, into, gone.signal);
    gone.abort();
    await expect(built).rejects.toThrow();
    expect(readdirSync(into)).toEqual([]);
  } finally {
    rmSync(into, { recursive: true, force: true });
    app.db.close();
  }
});

it("discards a full snapshot if a device table cannot be cleared", async () => {
  const app = await sqliteTestApp();
  const into = mkdtempSync(join(tmpdir(), "omem-snapshot-"));
  try {
    await run(app.db, "insert into kv(key, value) values('snapshot-demo', 'keep')");
    await sqliteExec(app.db, "create trigger refuse_clear before delete on kv begin select raise(abort, 'cannot clear kv'); end");
    await expect(buildSnapshot(app, { parts: [] }, into)).rejects.toThrow(/cannot clear kv/);
    expect(readdirSync(into)).toEqual([]);
    expect(await one(app.db, "select value from kv where key='snapshot-demo'")).toEqual({ value: "keep" });
  } finally {
    rmSync(into, { recursive: true, force: true });
    app.db.close();
  }
});
