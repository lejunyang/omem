import { accessSync, constants, createReadStream, lstatSync, mkdirSync, renameSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { newEnvelope, SNAPSHOT_ID } from "./blocks.ts";
import { produce, type Contents } from "./produce.ts";
import { sshCache, sweepSsh } from "./ssh-held.ts";

export type SshRequest =
  | { op: "new"; publicKey: string; contents: Contents }
  | { op: "continue"; id: string; offset: number }
  | { op: "done"; id: string };

// Only the encrypted snapshot is kept. exportDatabase still opens the source read-only.
const [home, args] = process.argv.slice(2);
const request: SshRequest = JSON.parse(Buffer.from(args, "base64url").toString("utf8"));
const dir = sshCache(home);
const header = (message: object) => process.stdout.write(JSON.stringify(message) + "\n");
async function send(file: string, id: string, offset: number, envelope?: object) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || !Number.isSafeInteger(offset) || offset < 0 || offset > stat.size) {
    header({ id, gone: true });
    return;
  }
  let touched = Date.now();
  const touch = () => { touched = Date.now(); utimesSync(file, new Date(), new Date(touched)); };
  touch();
  header({ ...envelope, id, size: stat.size, offset });
  if (offset === stat.size) return;
  const stream = createReadStream(file, { start: offset });
  stream.on("data", () => {
    if (Date.now() - touched > 60_000) {
      try { touch(); } catch { stream.destroy(new Error("密文缓存不可用")); }
    }
  });
  await pipeline(stream, process.stdout);
}
function writable() {
  try {
    mkdirSync(dir, { mode: 0o700, recursive: true });
    if (!lstatSync(dir).isDirectory()) return false;
    accessSync(dir, constants.W_OK);
    return true;
  } catch { return false; }
}
try { sweepSsh(home); } catch { /* read-only home */ }
if (request.op === "new") {
  const { key, envelope } = await newEnvelope(request.publicKey);
  const { id } = envelope;
  if (!("selection" in request.contents && request.contents.selection.preview) && writable()) {
    const pending = join(dir, id + ".building"), ready = join(dir, id + ".enc");
    try {
      await produce(home, pending, id, key, request.contents);
      renameSync(pending, ready);
    } finally { rmSync(pending, { force: true }); }
    await send(ready, id, 0, envelope);
  } else {
    header({ ...envelope, offset: 0, size: null });
    await produce(home, process.stdout, id, key, request.contents);
  }
} else if (SNAPSHOT_ID.test(request.id) && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
  const file = join(dir, request.id + ".enc");
  if (request.op === "done") rmSync(file, { force: true });
  else if (request.op === "continue") await send(file, request.id, request.offset);
} else header({ gone: true });
