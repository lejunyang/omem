import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../../src/core/app.ts";
import { requireSqlite } from "../../../../src/core/db.ts";
import { inventory } from "../../../../src/kernel/peers/assets/delta.ts";
import { importArea } from "../../../../src/kernel/peers/secure/resume.ts";
import { PULL_PARTS, type PullSelection, type Fetched } from "../../../../src/kernel/peers/pull-transfer.ts";
import { newEnvelope, recipient } from "../../../../src/kernel/peers/secure/blocks.ts";
import { produce, type Contents } from "../../../../src/kernel/peers/secure/produce.ts";
import { restoreDatabase } from "../../../../src/kernel/peers/pull-snapshot.ts";
import { installTree } from "../../../../src/kernel/peers/assets/io.ts";
import { readSnapshot, type ReadContext } from "../../../../src/kernel/peers/secure/import.ts";

/** Offline test fixtures use the actual encrypted exporter and reader. Only a test
 * which needs an independently editable library materializes its database here. */
export async function fixtureExport(home: string, dir: string, contents: Contents, ctx: ReadContext = {}) {
  const to = await recipient();
  const { envelope, key } = await newEnvelope(to.publicKey);
  const file = join(dir, envelope.id + ".enc");
  const opened = await to.unwrap(envelope);
  try {
    await produce(home, file, envelope.id, key, contents);
    return await readSnapshot(file, envelope.id, opened, dir, contents, ctx);
  } finally {
    opened.fill(0);
    rmSync(file, { force: true });
  }
}
export async function snapshotInto(app: App, dir: string, selection: PullSelection = { parts: [...PULL_PARTS] }) {
  requireSqlite(app.db, "设备间拉取");
  const received = await fixtureExport(app.home, dir, { selection });
  if (!received) throw new Error("缺少数据库");
  try {
    await restoreDatabase(received, join(dir, "omem.db"));
    writeFileSync(join(dir, "pull-manifest.json"), JSON.stringify(received.manifest));
    if (selection.parts.includes("files") && existsSync(app.filesDir)) {
      const files = readdirSync(app.filesDir);
      if (files.length) await fixtureExport(app.home, dir, { files }, { assets: received.assets });
    }
    // This fixture explicitly requests an unpacked, editable offline destination.
    mkdirSync(join(dir, "files"), { recursive: true });
    for (const part of ["library", "files", "runs", "repositories", "evals"])
      await installTree(received.assets, part, join(dir, part));
  } finally { received.db.close(); }
}

/** The normal peer path, without starting another network listener. */
export async function encryptedFixture(local: App, remote: App, selection: PullSelection = { parts: [...PULL_PARTS], strip: true }, before?: () => void) {
  const { dir, release } = importArea(local);
  const fetched: Fetched = { dbDir: dir, filesDir: join(dir, "files"), libraryDir: join(dir, "library"), release, fetchedFiles: [], parts: selection.parts };
  try {
    const have = await inventory(local.home, selection);
    before?.();
    fetched.database = await fixtureExport(remote.home, dir, { selection, offer: have.offer }, { inventory: have });
    if (selection.parts.includes("files") && !selection.preview) {
      const files = readdirSync(remote.filesDir).filter(n => !existsSync(join(local.filesDir, n)));
      if (files.length) await fixtureExport(remote.home, dir, { files }, { assets: fetched.database!.assets });
      fetched.fetchedFiles = files;
    }
    return fetched;
  } catch (error) { fetched.database?.db.close(); release(); throw error; }
}
