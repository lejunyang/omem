import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sqliteExec, type Db } from "./sync.ts";

/** A disposable SQLite3MC connection. Never open application files through a second
 * SQLite library, or expose this any further than the normal SQLite entry points. */
export async function encryptedScratch(directory: string): Promise<Db> {
  const { default: Database } = await import("better-sqlite3-multiple-ciphers").catch(cause => {
    throw new Error("本机无法加载加密 SQLite 驱动，已停止同步。请确认安装完整且支持当前系统。", { cause });
  });
  const path = join(directory, randomUUID() + ".enc");
  closeSync(openSync(path, "wx", 0o600));
  const discard = () => {
    for (const suffix of ["-journal", "-wal", "-shm", ""]) rmSync(path + suffix, { force: true });
  };
  try {
    const scratch = new Database(path, { fileMustExist: true });
    const close = scratch.close.bind(scratch);
    try {
      const key = randomBytes(32);
      try {
        scratch.pragma("cipher = 'chacha20'");
        if (scratch.key(key) !== 0 || scratch.pragma("cipher", { simple: true }) !== "chacha20"
          || scratch.pragma("hmac_check", { simple: true }) !== "1") throw new Error("无法启用临时库加密，已停止同步");
      } finally { key.fill(0); }
      // The encrypted database and its rollback journal are disposable. An interruption
      // always starts a new import from the authenticated transfer, never from these pages.
      // Both drivers expose prepare/exec, statement iteration and positional bindings.
      // Keep the handle on this thread, with node:sqlite's lifecycle properties.
      const db = Object.defineProperties(scratch, {
        isTransaction: { get: () => scratch.inTransaction },
        isOpen: { get: () => scratch.open },
        close: { value: () => { try { close(); } finally { discard(); } } },
      }) as unknown as Db;
      sqliteExec(db, "pragma journal_mode = delete; pragma synchronous = off; pragma cache_size = -4096; pragma mmap_size = 0; pragma temp_store = memory; pragma foreign_keys = on");
      return db;
    } catch (e) { close(); throw e; }
  } catch (e) { discard(); throw e; }
}
