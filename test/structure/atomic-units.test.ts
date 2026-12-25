import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import ts from "typescript";
import { expect, it } from "vitest";
import { analyze, BASELINE, counts, type Counts, type Report } from "../../scripts/atomic-units.ts";

/** One file of source, with the SQL entry it imports from. */
function read(code: string) {
  const root = "/repo", files: Record<string, string> = {
    [`${root}/src/core/db.ts`]: `export type Db = { d: 1 };
      export declare function all(db: Db, sql: string, ...p: unknown[]): { id: string }[];
      export function one(db: Db, sql: string, ...p: unknown[]): { id: string; n: number } | undefined { return undefined; }
      export function run(db: Db, sql: string, ...p: unknown[]) { return { changes: 1 }; }
      export function tx<T>(db: Db, fn: () => T): T { return fn(); }
      export function withinTx<T>(db: Db, fn: () => T): T { return fn(); }`,
    [`${root}/src/loops/x/a.ts`]: `import { all, one, run, tx, withinTx, type Db } from "../../core/db.ts";\n${code}`,
  };
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, allowImportingTsExtensions: true, noEmit: true, noLib: true };
  const host = ts.createCompilerHost(options);
  const of = (name: string) => files[name.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "")];
  host.getSourceFile = (name, version) => (of(name) === undefined ? undefined : ts.createSourceFile(name, of(name), version, true));
  host.fileExists = (name) => of(name) !== undefined;
  host.readFile = of;
  host.getCurrentDirectory = () => root;
  // Without these it asks the real disk whether /repo exists, and resolves no import.
  host.directoryExists = () => true;
  host.getDirectories = () => [];
  host.realpath = (path) => path;
  const report = analyze(ts.createProgram(Object.keys(files), options, host), root);
  return { ...report, names: report.units.map((u) => `${u.name} ${u.kind}${u.traits.length ? ` ${u.traits.join("+")}` : ""}`) };
}

it("finds what reads and then writes with nothing holding it together, at the function all of it is in", () => {
  expect(read(`function take(db: Db) { if (one(db, "select 1")) return false; run(db, "insert"); return true; }
    export async function a(db: Db) { return take(db); }
    export async function b(db: Db) { await 1; take(db); }`).names).toEqual(["take read-write"]);
  // Together in a transaction, or only read.
  expect(read(`export function a(db: Db) { return tx(db, () => { if (!one(db, "select 1")) run(db, "insert"); }); }
    export function b(db: Db) { return one(db, "select 1") ?? one(db, "select 2"); }`).names).toEqual([]);
  // Read before the transaction that writes: what it goes by may have changed.
  expect(read(`export function a(db: Db) { const n = one(db, "select 1"); if (!n) withinTx(db, () => { run(db, "insert"); run(db, "insert"); }); }`).names).toEqual(["a read-write"]);
  expect(read(`export function a(db: Db) { run(db, "delete"); run(db, "insert"); }`).names).toEqual(["a write-write"]);
  // Writing by a statement that returns rows is writing.
  expect(read(`export function a(db: Db) { const t = one(db, "select 1"); return t && one(db, "update t set n = 1 returning id"); }`).names).toEqual(["a read-write"]);
});

it("an await ends a stretch; the arms of an if do not follow one another", () => {
  expect(read(`export async function a(db: Db) { const r = one(db, "select 1"); await 1; run(db, "update"); return r; }`).names).toEqual([]);
  expect(read(`export async function a(db: Db) { await 1; const r = one(db, "select 1");
    if (r) run(db, "update"); await 1; }`).units).toMatchObject([{ name: "a", line: 2, whole: false }]);
  expect(read(`export function kv(db: Db, v?: string) { if (v === undefined) return one(db, "select 1"); return run(db, "insert"); }
    export function b(db: Db, v: boolean) { return v ? one(db, "select 1") : run(db, "insert"); }
    export function c(db: Db, v: boolean) { if (v) one(db, "select 1"); else run(db, "insert"); }`).names).toEqual([]);
  // An arm that goes on does come first.
  expect(read(`export function a(db: Db, v: boolean) { let n; if (v) n = one(db, "select 1"); run(db, "insert"); return n; }`).names).toEqual(["a read-write"]);
});

it("says what a transaction would change: thrown after writing, caught queries, others told, commands, what it cannot see", () => {
  expect(read(`export function a(db: Db) { const r = one(db, "select 1"); run(db, "insert"); if (!r) throw 1; }`).names).toEqual(["a read-write throws"]);
  // Before anything is written there is nothing to take back.
  expect(read(`export function a(db: Db) { const r = one(db, "select 1"); if (!r) throw 1; run(db, "insert"); }`).names).toEqual(["a read-write"]);
  expect(read(`export function a(db: Db) { one(db, "select 1"); try { run(db, "insert"); } catch {} }`).names).toEqual(["a read-write catches"]);
  expect(read(`export function a(db: Db, app: { emit(e: string): void }) { one(db, "select 1"); run(db, "insert"); app.emit("x"); }`).names).toEqual(["a read-write tells"]);
  expect(read(`async function later() {}
    export function a(db: Db) { one(db, "select 1"); run(db, "insert"); void later(); }`).names).toEqual(["a read-write starts"]);
  expect(read(`export function a(db: Db, back: (() => void) | undefined) { one(db, "select 1"); run(db, "insert"); back?.(); }`).names).toEqual(["a read-write unseen"]);
});

it("lets go of what is said to need no one step, also where it is called", () => {
  expect(read(`/** @apart Only shown. */
    export function seen(db: Db) { const r = one(db, "select 1"); run(db, "update"); return r; }
    export function a(db: Db) { return seen(db) && one(db, "select 2"); }`).names).toEqual([]);
});

it("counts queries in the callbacks of lists, and where nothing can be awaited", () => {
  const r = read(`export function a(db: Db) { return all(db, "select 1").filter((x) => one(db, "select 2", x.id)); }
    export class S { constructor(db: Db) { one(db, "select 1"); } }`);
  expect(r.callbacks).toMatchObject([{ via: "filter" }]);
  expect(r.early).toHaveLength(1);
  // Only handed over to be kept: it runs later, by itself.
  const kept = read(`const by = new Map<string, (db: Db) => void>();
    function register(id: string, f: (db: Db) => void) { by.set(id, f); }
    register("x", (db) => { one(db, "select 1"); run(db, "insert"); });`);
  expect(kept.early).toEqual([]);
  expect(kept.names).toEqual(["register(…) read-write"]);
});

it("没标成一个整体的代码、回调里和构造函数里的查询，只减不增", async () => {
  // In a process of its own: a minute of reading the whole repository here would leave the test runner unanswered.
  const file = join(mkdtempSync(join(tmpdir(), "atomic-units-")), "report.json");
  await promisify(execFile)(process.execPath, ["--no-warnings", "scripts/atomic-units.ts", "--json", file], { maxBuffer: 1 << 24 });
  const now = counts(JSON.parse(readFileSync(file, "utf8")) as Report), was = JSON.parse(readFileSync(BASELINE, "utf8")) as Record<string, Counts>;
  const more = Object.entries(now).flatMap(([module, c]) => (Object.keys(c) as (keyof Counts)[])
    .filter((k) => c[k] > (was[module]?.[k] ?? 0)).map((k) => `${module} ${k}：${was[module]?.[k] ?? 0} → ${c[k]}`));
  expect(more, "先读后写的代码放进 withinTx；明细：node scripts/atomic-units.ts --json <文件>。确实要涨时用 --update-baseline，在提交说明里写原因").toEqual([]);
}, 300_000);
