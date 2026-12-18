import { createHash } from "node:crypto";
import { closeSync, createReadStream, lstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readManifest } from "../pull-repos.ts";
import { assertIncomingPortableDb } from "../pull-snapshot.ts";
import { portableScope, type PortableScope } from "./source-gate.ts";

const names = new Set(["omem.db", "pull-manifest.json", "files"]);
const invalid = () => new Error("SQLite portable v2 包不符合已核实的范围或内容");
type Marker = { policy?: unknown; scope?: Partial<PortableScope>; size?: unknown; sha256?: unknown };

function checkedFile(dir: string, marker: Marker | undefined, expected?: PortableScope) {
  const file = join(dir, "omem.db");
  const fs = lstatSync(join(dir, "files"), { throwIfNoEntry: false });
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (readdirSync(dir).some(name => !names.has(name)) || (fs && (!fs.isDirectory() || readdirSync(join(dir, "files")).length))
    || !stat?.isFile()) throw invalid();
  const scope = marker?.scope;
  if (marker?.policy !== "local-controls-excluded-v1" || !Array.isArray(scope?.parts) || scope.parts.length
    || typeof scope.strip !== "boolean" || typeof scope.dryRun !== "boolean" || (scope.since !== null && typeof scope.since !== "string")
    || marker.size !== stat.size || typeof marker.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(marker.sha256)) throw invalid();
  const canonical = portableScope({ parts: [], strip: scope.strip, since: scope.since ?? undefined }, scope.dryRun);
  if (!canonical || canonical.since !== scope.since
    || expected && (expected.parts.length || scope.strip !== expected.strip || scope.since !== expected.since || scope.dryRun !== expected.dryRun))
    throw invalid();
  assertIncomingPortableDb(dir);
  return { file, stat, sha256: marker.sha256, scope: canonical };
}

function verifiedBytes({ file, stat, sha256 }: ReturnType<typeof checkedFile>, hash: ReturnType<typeof createHash>) {
  const after = lstatSync(file, { throwIfNoEntry: false });
  if (hash.digest("hex") !== sha256 || !after?.isFile() || after.size !== stat.size
    || after.ino !== stat.ino || after.dev !== stat.dev || after.mtimeMs !== stat.mtimeMs) throw invalid();
}

/** Integrity and exact package scope, not source authentication. Call only after the in-process
 * source gate, on a private staging directory that the trusted transport no longer writes to. */
export async function verifyPortableSqlitePackage(dir: string, expected: PortableScope, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const manifest = join(dir, "pull-manifest.json");
  const metadata = lstatSync(manifest, { throwIfNoEntry: false });
  if (!metadata?.isFile() || metadata.size > 32 * 1024) throw invalid();
  let proof: { version?: unknown; portableV2?: Marker; repositories?: unknown };
  try { proof = JSON.parse(readFileSync(manifest, "utf8")) as typeof proof; } catch { throw invalid(); }
  if (proof?.version !== 2 || !Array.isArray(proof.repositories) || proof.repositories.length) throw invalid();
  const checked = checkedFile(dir, proof.portableV2, expected);
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(checked.file, { signal })) hash.update(bytes as Buffer);
  signal?.throwIfAborted();
  verifiedBytes(checked, hash);
}

/** A protected database-only export cannot replace the whole home, and a preview cannot write.
 * Regular legacy manifests are unchanged. The synchronous merge has not opened the file yet. */
export function assertPortableApplyMode(dir: string, mode: "preview" | "merge" | "overwrite"): boolean {
  const manifest = readManifest(dir);
  if (!manifest || manifest.version === 1) return false;
  if (mode === "overwrite") throw new Error("SQLite portable v2 只包含数据库，不能覆盖整库数据目录");
  const checked = checkedFile(dir, manifest.portableV2 as Marker | undefined);
  if (mode === "merge" && checked.scope.dryRun) throw new Error("SQLite portable v2 预览包不能写入");
  const hash = createHash("sha256"), buffer = Buffer.alloc(256 * 1024);
  const fd = openSync(checked.file, "r");
  try {
    for (let size; (size = readSync(fd, buffer, 0, buffer.length, null));) hash.update(buffer.subarray(0, size));
  } finally { closeSync(fd); }
  verifiedBytes(checked, hash);
  return true;
}
