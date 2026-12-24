import { fork } from "node:child_process";
import { constants, existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { copyFile, mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SCHEMA_VERSION } from "../../../core/db.ts";
import { textPath } from "../../../kernel/base/text-store.ts";
import type { BuildJob, Stamp } from "./build.ts";
import { blobsDir, cacheDir, readManifest, worldChanged } from "./store.ts";
import type { Part } from "./tables.ts";

export type RestoreOptions = {
  /**
   * Left out: `pages` (pages, sections, nominations, open questions, corrections: to write from nothing),
   * `conversations` (records of conversations and work files, which often quote the old pages), `memories`.
   */
  without?: Part[];
  /** Vectors too, by this model on this machine (search/local-models.ts); it takes as long as embedding all of it does, once. */
  vectors?: string;
};

const building = new Map<string, Promise<void>>();

/**
 * A frozen world as a data directory of its own in `into`, which must not hold anything yet. The database is built by
 * this version of the code the first time and copied from `<evals>/cache` after that; a variant left out of has its own copy.
 */
export async function restoreWorld(evals: string, id: string, into: string, opts: RestoreOptions = {}): Promise<void> {
  readManifest(evals, id);
  if (existsSync(into) && readdirSync(into).length) throw new Error(`${into} 里已经有东西了，重建要一个新的目录`);
  const without = [...new Set(opts.without)].sort();
  const { vectors } = opts;
  const made = join(cacheDir(resolve(evals)), [id, SCHEMA_VERSION, ...without.map((p) => `no_${p}`), ...(vectors ? [`by_${vectors.replace(/[^\w.]+/g, "_")}`] : [])].join("-"));
  // Several runs of one world start together: the first builds, the others wait for it.
  let work = building.get(made);
  if (!work) building.set(made, work = assemble(resolve(evals), id, made, { without, vectors }).finally(() => building.delete(made)));
  await work;
  await copyTree(made, into);
}

/** Many at once: a library is thousands of small files, and every run pays for its copy. A page's file says when it was written. */
async function copyTree(from: string, to: string) {
  const entries = await readdir(from, { recursive: true, withFileTypes: true }), path = (e: Dirent) => join(relative(from, e.parentPath), e.name);
  await mkdir(to, { recursive: true });
  for (const e of entries) if (e.isDirectory()) await mkdir(join(to, path(e)), { recursive: true });
  const files = entries.filter((e) => e.isFile()).map(path);
  await Promise.all(Array.from({ length: 32 }, async () => {
    for (let f = files.pop(); f !== undefined; f = files.pop()) {
      await copyFile(join(from, f), join(to, f), constants.COPYFILE_FICLONE);
      const { atime, mtime } = await stat(join(from, f));
      await utimes(join(to, f), atime, mtime);
    }
  }));
}

/** Whether a copy still tells what the world does: no text it lacked has come back since. */
function current(evals: string, id: string, made: string) {
  const file = join(made, "world.json");
  if (!existsSync(file)) return false;
  const stamp = JSON.parse(readFileSync(file, "utf8")) as Stamp;
  return stamp.changed === worldChanged(evals, id) && !stamp.missing.some((h) => existsSync(join(blobsDir(evals), textPath(h))));
}

async function assemble(evals: string, id: string, made: string, how: Pick<BuildJob, "without" | "vectors">) {
  if (current(evals, id, made)) return;
  const part = `${made}.${process.pid}.part`;
  await rm(part, { recursive: true, force: true });
  await mkdir(part, { recursive: true });
  try {
    await inChild({ evals, id, home: part, ...how });
    // Another process may have finished the same one first, and be copying from it.
    if (current(evals, id, made)) return;
    await rm(made, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    for (let tries = 0; ; tries++) {
      try { await rename(part, made); break; }
      catch (e) {
        if (current(evals, id, made)) break;
        // Windows will not move a directory while a virus scanner has one of its new files open.
        if (tries === 20) throw e;
        await setTimeout(500);
      }
    }
  } finally { await rm(part, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
}

/** Opening a data directory settles a process's modules, keys and model names: not in one that has a library open already. */
function inChild(job: BuildJob): Promise<void> {
  const file = new URL(import.meta.url.endsWith(".ts") ? "./build.ts" : "./build.js", import.meta.url);
  const child = fork(fileURLToPath(file), [], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, OMEM_DATABASE_BACKEND: "sqlite" } });
  return new Promise((done, fail) => {
    child.on("error", fail);
    let said: { error?: string } | undefined;
    child.on("message", (m: { error?: string }) => { said = m; });
    // Not before it is gone: until then its files are open.
    child.on("exit", (code) => { if (said && said.error === undefined) done(); else fail(new Error(said?.error ?? `重建冻结库的进程提前退出（${code}）`)); });
    child.send(job, (e) => { if (e) fail(e); });
  });
}
