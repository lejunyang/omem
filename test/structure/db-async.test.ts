import ts from "typescript";
import { expect, it } from "vitest";
import { checkDbAsync } from "../../scripts/db-async.ts";

// The repository itself is read by `pnpm run check:db-async`, a part of `pnpm run typecheck`.

/** One file of source under src/, with the entry it queries through. */
function check(text: string, file = "src/a.ts") {
  const files: Record<string, string> = {
    "/repo/src/core/db.ts": `export declare function all<T>(sql: string): Promise<T[]>; export declare function one<T>(sql: string): Promise<T | undefined>; export declare function run(sql: string): Promise<void>;
      export declare function dbTurn<T>(fn: () => T | Promise<T>): Promise<T>; export declare function dbEvent(fn: () => unknown): void; export declare function dbAfter<T>(fn: () => T | Promise<T>): Promise<T>;`,
    "/repo/lib/timers.d.ts": "declare function setTimeout(fn: () => unknown, ms: number): void; declare class Socket { onmessage: () => unknown; }",
    [`/repo/${file}`]: `import { all, one, run, dbTurn, dbEvent, dbAfter } from "./core/db.ts";\n${text}`,
  };
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, noEmit: true, strict: true, types: [] };
  const host = ts.createCompilerHost(options), { getSourceFile } = host;
  host.fileExists = (f) => f in files || ts.sys.fileExists(f);
  host.directoryExists = () => true;
  host.readFile = (f) => files[f] ?? ts.sys.readFile(f);
  host.getSourceFile = (f, v, ...rest) => (files[f] === undefined ? getSourceFile(f, v, ...rest) : ts.createSourceFile(f, files[f], v, true));
  return checkDbAsync(ts.createProgram(Object.keys(files), options, host), "/repo").map((f) => `${f.kind} ${f.text}`);
}

it("a query nobody waits for; one whose failure somebody takes is meant that way", () => {
  expect(check(`export async function a() { run("insert"); await run("insert"); }`)).toEqual(["没人等 run(\"insert\")", "没占一轮 run(\"insert\")"]);
  expect(check(`export function a() { dbTurn(() => run("insert")).catch(() => {}); void dbTurn(() => run("insert")); dbEvent(() => run("insert")); }`)).toEqual([]);
});

it("what has not come yet taken for the result", () => {
  expect(check(`const has = async (id: string) => !!await one(id);
    export async function a(on: boolean) { if (has("x")) return 1; if (on && has("x")) return 2; return \`${"$"}{has("x")}\` + [...await all("x")].length; }`)).toEqual(["当成结果 has(\"x\")", "当成结果 on && has(\"x\")", "当成结果 has(\"x\")"]);
  expect(check(`export async function a(b: { doing?: Promise<void>; ended: boolean }) { if (b.doing || b.ended) return; await b.doing; }`)).toEqual([]);
});

it("callbacks of lists that do not wait", () => {
  expect(check(`export const a = (ids: string[]) => ids.filter(async (id) => !!await one(id)).length;`)).toEqual(["回调没人等 async (id) => !!await one(id)"]);
});

it("work that starts without a turn of its own and writes", () => {
  const later = `async function later() { if (!await one("x")) await run("insert"); }`;
  expect(check(`${later} export function a() { void later(); }`)).toEqual(["没占一轮 later()"]);
  expect(check(`${later} export function a() { void dbTurn(later); }`)).toEqual([]);
  expect(check(`${later} export function a() { setTimeout(() => later(), 1); setTimeout(() => dbEvent(later), 1); }`)).toEqual(["没占一轮 setTimeout(() => later(), 1)"]);
  // The turn that set it up may have read and not written yet: dbTurn would be a part of that, in between.
  expect(check(`${later} export function a(s: Socket) { setTimeout(() => dbTurn(later), 1); s.onmessage = () => dbTurn(later); setTimeout(() => void dbAfter(() => dbTurn(later)), 1); s.onmessage = () => dbEvent(later); }`))
    .toEqual(["没和设它的那一轮分开 setTimeout(() => dbTurn(later), 1)", "没和设它的那一轮分开 s.onmessage = () => dbTurn(later)"]);
  // Only looks: nothing hangs together with it.
  expect(check(`async function look() { return one("x"); } export function a() { void look(); }`)).toEqual([]);
});

it("a line that says why it is fine", () => {
  expect(check(`export function a() {\n// db-async: 结果没人要\nvoid run("insert"); }`)).toEqual([]);
});
