import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { larkConfig, type LarkConfig } from "../src/adapters/channels/lark/module/config.ts";
import { App } from "../src/core/app.ts";
import { ensurePersonalSpace } from "../src/core/spaces.ts";
import { dbTurn, one, run } from "../src/core/db.ts";
import { turnsIdle } from "../src/kernel/db/turn.ts";
import { testBackend, useDatabaseHome } from "./test-database.ts";
export { pgMode, sqliteOnly } from "./test-database.ts";

// 子进程打开同一个库时，父进程还要能接收查询结果、提交并释放写锁。
const execute = promisify(execFile);
export function nodeChild(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}) {
  return execute(process.execPath, args, { ...options, encoding: "utf8", windowsHide: true });
}

/** 等全文读取进程启动完，再计检索本身的时间。 */
export async function readyTextSearch(app: App) {
  if (testBackend === "sqlite") return;
  const { readProcess } = await import("../src/context/search/read-process.ts");
  await Promise.all((["chunk", "page", "memory", "requirement"] as const).map(kind =>
    readProcess(app).request({ op: "text-query", kind,
      args: { terms: [], limit: 1 }, stage: "setup" }, 30_000)));
}

export type TestLarkConfig = LarkConfig;

/** The writable `lark` section with its defaults, the module on or off: the same object adapters read. */
export const testLarkConfig = (app: Pick<App, "config">): TestLarkConfig => larkConfig(app);

export async function testApp(at?: string) { return openTestApp(at, testBackend); }
/** A SQLite app also on PostgreSQL or MySQL: for tests that compare the two backends or test the SQLite file itself. */
export async function sqliteTestApp(at?: string) { return openTestApp(at, "sqlite"); }

/**
 * App.open for a data directory the test set up itself (its config.json written first), on the run's
 * backend: on PostgreSQL or MySQL the home gets a database of its own like testApp()'s, and
 * opening it again (App.open(home) or openHome(home)) reaches the same database. Unlike testApp() it
 * changes no settings and creates no personal space.
 */
export async function openHome(home: string) { return openOn(home, testBackend); }

/**
 * A new data directory with `config` as its config.json, for tests that start the service on it themselves
 * (`boot(home)`, a child process): on PostgreSQL or MySQL it already has its database, reset
 * like testApp()'s, so whatever opens it next reaches that database.
 */
export async function testHome(config: Record<string, unknown> = {}, prefix = "omem-test-") {
  const home = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  return readyHome(home);
}

/**
 * A data directory the test made and filled itself (config.json written or not), about to be started with
 * `boot(home)` or handed to a child process: `boot(readyHome(home), …)`. On PostgreSQL or MySQL
 * the home gets its database now (reset like testApp()'s; one it already has is kept), on SQLite nothing
 * changes. Returns the directory.
 */
export async function readyHome(home: string) {
  holdOffUnlessSet(home);
  if (testBackend !== "sqlite") (await openHome(home)).db.close();
  return home;
}

/**
 * Replaces config.json of a home testApp() or testHome() made, keeping its `database` section: on
 * PostgreSQL and MySQL that names the home's database, and without it the next App.open (boot, a child process)
 * would start an empty SQLite file instead.
 */
export function writeHomeConfig(home: string, config: Record<string, unknown>) {
  const path = join(home, "config.json");
  const database = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>).database : undefined;
  writeFileSync(path, JSON.stringify(database === undefined ? config : { ...config, database }));
}

/**
 * Like testApp(), a home started with `boot(home)` runs turns without an agent host unless OMEM_TEST_HOSTED=1 or its
 * config.json says otherwise: a host outlives the turn (that is its point), and a test that checks what happens right
 * after a turn (session cleanup, a reset) would see its process still holding the session.
 */
function holdOffUnlessSet(home: string) {
  const path = join(home, "config.json");
  if (!existsSync(path)) return;
  const config = JSON.parse(readFileSync(path, "utf8")) as { agents?: { restartHold?: unknown } };
  if (config.agents?.restartHold !== undefined) return;
  config.agents = { ...config.agents, restartHold: { enabled: process.env.OMEM_TEST_HOSTED === "1" } };
  writeFileSync(path, JSON.stringify(config));
}

/**
 * A new SQLite home gets a copy of a database made once per run (global-setup.ts removes it with the rest):
 * creating the ~350 tables takes several times as long as copying them, and nearly every test opens its own.
 * False for a home that has its database already or names another one in its config.
 */
async function fromTemplate(home: string) {
  const root = process.env.OMEM_TEST_ROOT, db = join(home, "omem.db"), config = join(home, "config.json");
  if (!root || !existsSync(home) || existsSync(db) || (existsSync(config) && /"database"/.test(readFileSync(config, "utf8")))) return false;
  const template = join(root, "template.db");
  if (!existsSync(template)) {
    // Workers may get here together: each makes its own and the rename puts one whole file in place.
    const made = mkdtempSync(join(root, "template-"));
    (await App.open(made)).db.close();
    try { renameSync(join(made, "omem.db"), template); } catch (error) { if (!existsSync(template)) throw error; }
    rmSync(made, { recursive: true, force: true });
  }
  copyFileSync(template, db);
  return true;
}

async function openOn(home: string, backend: typeof testBackend) {
  const reused = backend === "sqlite" ? undefined : await useDatabaseHome(home);
  const copied = backend === "sqlite" && await fromTemplate(home);
  let app = await App.open(home);
  if (copied) {
    // The two rows a new database dates: as if it had been made just now.
    const at = new Date().toISOString();
    await run(app.db, "update users set created_at = ? where id = 'owner'", at);
    await run(app.db, "update kv set value = ? where key = 'item_expiry_since'", at);
  }
  // Reset writes the pooled database. Finish before the background text index can change its tables.
  if (reused && (await dbTurn(() => one<{ r: string }>(app.db, "select omem_test.reset() as r")))!.r !== "ok") {
    // A test before changed its structure: copy the template again.
    app.db.close(); await (await import("./postgres-test-db.ts")).recopyTestDatabase(reused); app = await App.open(home);
  }
  return app;
}

async function openTestApp(at: string | undefined, backend: typeof testBackend) {
  const app = await openOn(at ?? mkdtempSync(join(tmpdir(), "omem-test-")), backend);
  await ensurePersonalSpace(app);
  // Tests exercise notify/items directly, not the ingest first-nudge grace window.
  app.config.notify.firstNudgeDelayMinutes = 0;
  // Delegations in tests start coding at once; test/loops/designs/design-work.test.ts turns the check before coding on.
  app.config.agents.autoAdvance.preCheck = false;
  // Turns start their agent directly; test/kernel/agent/agent-host.test.ts turns hosts on (OMEM_TEST_HOSTED=1 runs any suite through them).
  app.config.agents.restartHold.enabled = process.env.OMEM_TEST_HOSTED === "1";
  return app;
}

/** Character-count vectors for setEmbedderForTests: texts sharing many characters are close. */
export function fakeEmbedder(id = "test:chars") {
  return {
    id,
    async embed(texts: string[]) {
      return texts.map((t) => {
        const v = new Float32Array(256);
        for (const ch of t) v[ch.codePointAt(0)! % 256] += 1;
        let n = 0;
        for (const x of v) n += x * x;
        n = Math.sqrt(n) || 1;
        return v.map((x) => x / n);
      });
    },
  };
}

const immediately = globalThis.setImmediate, clock = performance.now.bind(performance);
/**
 * What a call nobody waits for brings about: asked again and again until there is something, on the real clock even
 * where the test has put another in its place. Undefined after `ms`: the assertion that follows says what is missing.
 */
export async function until<T>(get: () => T | Promise<T>, ms = 5000): Promise<T | undefined> {
  for (const end = clock() + ms; clock() < end;) {
    const got = await get();
    if (got) return got;
    await new Promise<void>((go) => immediately(go));
  }
}
/** Until nothing that was started without waiting for it is still at the database. */
export async function rested() {
  for (let quiet = 0; quiet < 5; quiet = turnsIdle() ? quiet + 1 : 0) await new Promise<void>((go) => immediately(go));
}
/** On the test's own clock: moved on until `work` is done, however many real rounds its queries take. */
export async function moving<T>(work: Promise<T>, step = 1000): Promise<T> {
  const { vi } = await import("vitest");
  let over = false;
  work.then(() => { over = true; }, () => { over = true; });
  while (!over) { await rested(); if (!over) await vi.advanceTimersByTimeAsync(step); }
  return work;
}

/** 分段拨动时钟。定时任务里的只读查询不占写入轮次，要等任务本身完成，再拨到下一次。 */
export async function advanceAndWait(...steps: number[]) {
  const { vi } = await import("vitest");
  const monitor = await import("../src/kernel/base/diagnostics/loop-monitor.ts");
  const tasks = vi.spyOn(monitor, "timed");
  try {
    for (const ms of steps) {
      await vi.advanceTimersByTimeAsync(ms);
      for (const task of tasks.mock.results) await task.value;
      await rested();
      tasks.mockClear();
    }
  } finally { tasks.mockRestore(); }
}
