import { constants, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { one, type Db } from "../../../core/db.ts";
import { LIBRARY } from "./delta.ts";
import { destination, fileHash, installFile, installTree } from "./io.ts";
import { gitInfo, initGit } from "./receive-git.ts";
import type { ReceivedSnapshot } from "../pull-transfer.ts";
import type { Asset, StagedFiles } from "./store.ts";

/** A power loss during installation can leave a prefix at the final name.
 * Only finish the same, byte-for-byte prefix. Never append to an unrelated
 * file, a symbolic link or another file's hard link. */
async function finishAttachment(files: StagedFiles, entry: Asset, target: string) {
  const handle = await open(target, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    const changed = () => new Error("本机同名附件内容不同，未覆盖");
    if (!before.isFile() || before.nlink !== 1 || before.size >= entry.size) throw changed();
    let offset = 0;
    for await (const bytes of files.read(entry)) {
      const prefix = Math.min(bytes.length, Math.max(0, before.size - offset));
      if (prefix) {
        const old = Buffer.allocUnsafe(prefix);
        for (let n = 0; n < prefix;) {
          const { bytesRead } = await handle.read(old, n, prefix - n, offset + n);
          if (!bytesRead) throw changed();
          n += bytesRead;
        }
        if (!old.equals(bytes.subarray(0, prefix))) throw changed();
      }
      for (let at = prefix; at < bytes.length;) {
        const { bytesWritten } = await handle.write(bytes, at, bytes.length - at, offset + at);
        if (!bytesWritten) throw new Error("写入附件失败");
        at += bytesWritten;
      }
      offset += bytes.length;
    }
  } finally { await handle.close(); }
}

export async function installAttachments(files: StagedFiles, root: string) {
  let added = 0;
  for await (const entry of files.entries("files")) {
    const to = destination(root, entry.name.slice("files/".length));
    const existing = lstatSync(to, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isFile() && existing.size < entry.size) {
        await finishAttachment(files, entry, to);
        added++;
      } else if (!existing.isFile() || existing.size !== entry.size || await fileHash(to) !== entry.digest)
        throw new Error("本机同名附件内容不同，未覆盖");
      continue;
    }
    await installFile(files, entry, to);
    added++;
  }
  return added;
}

/** Run artifacts belong to the winning version of their run. Preserve a local
 * conflict at its permanent name before writing a different result. */
export async function installArtifacts(files: StagedFiles, root: string, db: Db, incoming: Db) {
  let run = "", copy = false;
  for await (const entry of files.entries("runs")) {
    const name = entry.name.slice("runs/".length);
    const id = name.split("/", 1)[0];
    if (id !== run) {
      run = id;
      const local = await one<{ status: string; at: string }>(db, "select status, coalesce(finished_at, started_at, created_at) at from main.runs where id = ?", id);
      const remote = await one<{ at: string }>(incoming, "select coalesce(finished_at, started_at, created_at) at from runs where id = ?", id);
      copy = !local || !["queued", "running"].includes(local.status) && !!remote && remote.at >= local.at;
    }
    if (!copy) continue;
    const to = destination(root, name);
    const existing = lstatSync(to, { throwIfNoEntry: false });
    if (!existing) await installFile(files, entry, to);
    else if (entry.kind === "file" && existing.isFile()) {
      const prior = await fileHash(to);
      if (prior === entry.digest) continue;
      const backup = to + ".local-" + prior.slice(0, 12);
      const saved = lstatSync(backup, { throwIfNoEntry: false });
      if (saved) {
        if (!saved.isFile() || await fileHash(backup) !== prior) throw new Error("运行文件的冲突副本已存在，未覆盖");
        rmSync(to);
      } else renameSync(to, backup);
      try { await installFile(files, entry, to); }
      catch (e) { if (!existsSync(to)) renameSync(backup, to); throw e; }
    }
  }
}

export async function restoreLibrary(received: ReceivedSnapshot, home: string, backup: string) {
  const { assets: files, inventory } = received;
  const dir = join(home, "library");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (await files.get("library-history/info")) {
    const info = await gitInfo(files, "library-history", LIBRARY);
    await initGit(files, "library-history", dir, info, inventory, { home, backup });
    const history = await files.get("library-history/rewritings");
    if (history) await installFile(files, history, join(dir, ".git/omem-history"));
  }
  await installTree(files, "library", dir);
}

/** A backup of the frozen evaluation inputs mirrors the source. Do not replace
 * or re-write an unchanged large file. Remove entries missing from this snapshot. */
export async function installEvaluations(files: StagedFiles, home: string) {
  const root = join(home, "evals");
  if (!await files.get("evals")) {
    rmSync(root, { recursive: true, force: true });
    return;
  }
  const removeOld = async (prefix: string, dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + "/" + entry.name;
      const to = join(dir, entry.name);
      const updated = await files.get(name);
      if (!updated || updated.kind === "link" || (updated.kind === "dir" ? !entry.isDirectory() : !entry.isFile()))
        rmSync(to, { recursive: true, force: true });
      else if (entry.isDirectory()) await removeOld(name, to);
    }
  };
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) await removeOld("evals", root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for await (const entry of files.entries("evals")) {
    const dest = destination(root, entry.name.slice("evals/".length));
    if (entry.kind === "file" && existsSync(dest)) {
      if (await fileHash(dest) === entry.digest) continue;
      rmSync(dest);
    }
    await installFile(files, entry, dest);
  }
}
