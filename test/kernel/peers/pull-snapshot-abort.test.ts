import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { closeHeldSnapshots, dropHeldSnapshot, heldSnapshot, holdSnapshot } from "../../../src/kernel/peers/pull-held.ts";
import { importArea, sweepReceived } from "../../../src/kernel/peers/secure/resume.ts";
import { recipient, RECORD } from "../../../src/kernel/peers/secure/blocks.ts";
import { one, run, sqliteExec } from "../../../src/core/db.ts";
import { sqliteTestApp } from "../../helpers.ts";
import { fixtureExport } from "./secure/fixture.ts";

it("cancelling a building snapshot stops its producer and leaves no working copy", async () => {
  const app = await sqliteTestApp();
  try {
    const file = randomBytes(12 * 1024 * 1024);
    writeFileSync(join(app.libraryDir, "payload.bin"), file);
    const { id } = await holdSnapshot(app, "test-grant", (await recipient()).publicKey, { selection: { parts: ["library"] } });
    let first = heldSnapshot(app, "test-grant", id);
    for (let i = 0; !first.size && first.state === "building" && i < 1500; i++) {
      await wait(5);
      first = heldSnapshot(app, "test-grant", id);
    }
    expect(first.state).toBe("building");
    expect(first.size).toBeGreaterThan(0);
    expect(first.size % RECORD).toBe(0);
    expect(readdirSync(join(app.home, "tmp", "pull-held", id))).toEqual(["data.enc"]);
    expect(readFileSync(first.file).includes(file.subarray(0, 100))).toBe(false);
    expect(dropHeldSnapshot(app, "test-grant", id)).toEqual({ dropped: true });
    expect(readdirSync(join(app.home, "tmp", "pull-held"))).toEqual([]);
  } finally {
    closeHeldSnapshots(app);
    app.db.close();
  }
});

it("never copies a private table, even one whose contents cannot be removed from a copy", async () => {
  const app = await sqliteTestApp();
  const into = mkdtempSync(join(tmpdir(), "omem-snapshot-"));
  try {
    await run(app.db, "insert into kv(key, value) values('snapshot-demo', 'keep')");
    await sqliteExec(app.db, "create trigger refuse_clear before delete on kv begin select raise(abort, 'cannot clear kv'); end");
    const received = await fixtureExport(app.home, into, { selection: { parts: [] } });
    try {
      expect(readdirSync(into)).toEqual([expect.stringMatching(/^[a-f\d-]+\.enc$/)]);
      expect(await one(received!.db, "select value from kv where key='snapshot-demo'")).toBeUndefined();
      expect(await one(app.db, "select value from kv where key='snapshot-demo'")).toEqual({ value: "keep" });
    } finally { received?.db.close(); }
    expect(readdirSync(into)).toEqual([]);
  } finally {
    rmSync(into, { recursive: true, force: true });
    app.db.close();
  }
});

it("sweeps an abandoned import area and memory-only transfer without touching an active one", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-receive-"));
  const active = importArea({ home });
  try {
    const abandoned = join(home, "tmp", "pull-import", "0-abc123");
    mkdirSync(abandoned);
    writeFileSync(join(abandoned, "pull-manifest.json"), "{}");
    const downloads = join(home, "tmp", "pull-receive");
    mkdirSync(downloads);
    writeFileSync(join(downloads, "f".repeat(64) + "." + "0".repeat(32) + ".0.ram.enc"), randomBytes(100));
    await sweepReceived({ home }, true);
    expect(existsSync(abandoned)).toBe(false);
    expect(existsSync(active.dir)).toBe(true);
    expect(readdirSync(downloads)).toEqual([]);
  } finally {
    active.release();
    rmSync(home, { recursive: true, force: true });
  }
});
