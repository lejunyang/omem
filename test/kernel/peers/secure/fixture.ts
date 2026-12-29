import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../../src/core/app.ts";
import { requireSqlite } from "../../../../src/core/db.ts";
import { PULL_PARTS, type PullSelection } from "../../../../src/kernel/peers/pull-transfer.ts";
import { newEnvelope, recipient } from "../../../../src/kernel/peers/secure/blocks.ts";
import { produce, type Contents } from "../../../../src/kernel/peers/secure/produce.ts";
import { restoreDatabase } from "../../../../src/kernel/peers/pull-snapshot.ts";
import { readSnapshot } from "../../../../src/kernel/peers/secure/import.ts";

/** Offline test fixtures use the actual encrypted exporter and reader. Only a test
 * which needs an independently editable library materializes its database here. */
export async function fixtureExport(home: string, dir: string, contents: Contents) {
  const to = await recipient();
  const { envelope, key } = await newEnvelope(to.publicKey);
  const file = join(dir, envelope.id + ".enc");
  const opened = await to.unwrap(envelope);
  try {
    await produce(home, file, envelope.id, key, contents);
    return await readSnapshot(file, envelope.id, opened, dir, contents);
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
  }
  finally { received.db.close(); }
  mkdirSync(join(dir, "files"), { recursive: true });
  if (selection.parts.includes("files") && existsSync(app.filesDir)) {
    const files = readdirSync(app.filesDir);
    if (files.length) await fixtureExport(app.home, dir, { files });
  }
}
