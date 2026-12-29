import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { sha256 } from "../../../core/util.ts";

type Destination = Pick<App, "home">;
type KeyStore = Pick<typeof import("keytar"), "getPassword" | "setPassword" | "deletePassword">;
export type Partial = { id: string; file: string; key: Buffer; kept: boolean; done?: boolean };
export type Checkpoints = ((pause: boolean) => Promise<void>)[];
export class Stalled extends Error {}
const ttl = 30 * 60_000;
const name = /^([a-f0-9]{64})\.([a-f0-9]{32})\.(\d+)\.(enc|ram\.enc|done\.enc|discard)$/;
const active = new Set<string>();
const root = (app: Destination) => join(app.home, "tmp", "pull-receive");
const service = "omem encrypted pull";
const account = (app: Destination, scope: string, id: string) => sha256(JSON.stringify([app.home, scope, id]));

async function keyStore() {
  if (process.env.OMEM_SYNC_MEMORY_ONLY === "1" || process.platform === "linux" && !process.env.DBUS_SESSION_BUS_ADDRESS) return;
  try { return (await import("keytar")).default; } catch { return; }
}

function busy(file: string, pid: number) {
  if (!pid) return false;
  if (pid === process.pid) return active.has(file);
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}

// Keep authenticated files on the destination disk, in a private directory
// whose owner process can be checked after an interrupted import.
const imports = (app: Destination) => join(app.home, "tmp", "pull-import");
function sweepImports(app: Destination) {
  const base = imports(app);
  if (!existsSync(base)) return;
  for (const item of readdirSync(base)) {
    const match = /^(\d+)-[a-zA-Z0-9]{6}$/.exec(item);
    const file = join(base, item);
    if (match && !busy(file, Number(match[1]))) rmSync(file, { recursive: true, force: true, maxRetries: 2 });
  }
}

export function importArea(app: Destination) {
  const base = imports(app);
  mkdirSync(base, { mode: 0o700, recursive: true });
  sweepImports(app);
  const dir = mkdtempSync(join(base, process.pid + "-"));
  active.add(dir);
  return {
    dir,
    release() {
      active.delete(dir);
      rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    },
  };
}

function* inactive(dir: string) {
  if (!existsSync(dir)) return;
  for (const item of readdirSync(dir)) {
    const match = name.exec(item);
    if (!match) continue;
    const [, scope, id, owner, mode] = match;
    const file = join(dir, item);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && !busy(file, Number(owner)))
      yield { scope, id, file, mode, expired: Date.now() - stat.mtimeMs >= ttl };
  }
}

// A locked keyring must not make the ciphertext live longer. Leave an empty deletion
// marker so a later unlocked session can remove the key without enabling a new resume.
async function discard(file: string, vault: KeyStore | undefined, key: string) {
  const marker = file.replace(/(?:\.done)?\.enc$/, ".discard");
  if (marker !== file) {
    try { renameSync(file, marker); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  if (existsSync(marker)) closeSync(openSync(marker, "w", 0o600));
  if (!vault) return false;
  try { await vault.deletePassword(service, key); }
  catch { return false; }
  rmSync(marker, { force: true });
  return true;
}

export async function sweepReceived(app: Destination, memoryOnly = false) {
  sweepImports(app);
  let store: ReturnType<typeof keyStore> | undefined;
  for (const { scope, id, file, mode, expired } of inactive(root(app))) {
    if (mode === "ram.enc") rmSync(file, { force: true });
    else if (expired || mode === "discard")
      await discard(file, memoryOnly ? undefined : await (store ??= keyStore()), account(app, scope, id));
  }
}

// Cache only ciphertext. The keyring account is scoped to this data directory,
// authenticated peer, selection and snapshot. Do not put a key beside the file.
export async function resumeCache(app: Destination, request: string, memoryOnly: boolean, log: (s: string) => void) {
  const dir = root(app);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  await sweepReceived(app, memoryOnly);
  const vault = memoryOnly ? undefined : await keyStore();
  const prefix = sha256(request);
  const path = (id: string, pid = process.pid, ram = false, done = false) => join(dir, prefix + "." + id + "." + pid + (ram ? ".ram.enc" : done ? ".done.enc" : ".enc"));
  const previous = async (): Promise<Partial | null> => {
    if (!vault) return null;
    for (const { scope, id, file, mode, expired } of inactive(dir)) {
      const done = mode === "done.enc";
      if (scope !== prefix || !done && mode !== "enc" || expired) continue;
      let secret: string | null;
      try { secret = await vault.getPassword(service, account(app, scope, id)); }
      catch { continue; }
      if (!secret || !/^[\w-]{43}$/.test(secret)) continue;
      const target = path(id, process.pid, false, done);
      if (active.has(target)) continue;
      try { renameSync(file, target); } catch { continue; } // another pull claimed it first
      active.add(target);
      return { id, key: Buffer.from(secret, "base64url"), file: target, kept: true, done };
    }
    return null;
  };
  const start = async (id: string, key: Buffer): Promise<Partial> => {
    let file = path(id, process.pid, !vault);
    closeSync(openSync(file, "wx", 0o600));
    active.add(file);
    let kept = false;
    if (vault) {
      try {
        await vault.setPassword(service, account(app, prefix, id), key.toString("base64url"));
        kept = true;
      } catch {
        const ram = path(id, process.pid, true);
        active.delete(file);
        renameSync(file, ram);
        active.add(ram);
        file = ram;
      }
    }
    if (!kept && !memoryOnly) log("本轮只在内存保留密钥。断网可续传，退出后需重新下载。");
    return { id, file, key, kept };
  };
  const clear = async (state: Partial, pause = false) => {
    state.key.fill(0);
    try {
      if (pause && state.kept && existsSync(state.file)) renameSync(state.file, path(state.id, 0, false, state.done));
      else if (!state.kept) rmSync(state.file, { force: true });
      else if (!await discard(state.file, vault, account(app, prefix, state.id)))
        log("系统钥匙串中的续传密钥未能清理，已删除密文，稍后重试");
    } finally { active.delete(state.file); }
  };
  // Until the last attachment has arrived the encrypted working database is
  // disposable. A later batch stopping must not cost the previous downloads.
  const complete = (state: Partial, checkpoints?: Checkpoints) => {
    if (!state.kept || !checkpoints) return false;
    if (!state.done) {
      const ready = path(state.id, process.pid, false, true);
      renameSync(state.file, ready);
      active.delete(state.file);
      active.add(ready);
      state.file = ready;
      state.done = true;
    }
    state.key.fill(0);
    checkpoints.push(pause => clear(state, pause));
    return true;
  };
  return { previous, start, clear, complete };
}
