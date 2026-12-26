import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { encodeValue, summarizeRows, jsonProjections, type SqlValue, type ValueRow } from "./sql-values.ts";
import type { SqlParams, Db } from "./sync.ts";
const resultFile = process.env.OMEM_SQL_RECORD_RESULTS;
const file = process.env.OMEM_SQL_RECORD ?? resultFile;
export const SQL_RESULT_RECORDING = !!resultFile;
export const SQL_RECORDING = !!file;
export type SqlEntryName = "all" | "one" | "run" | "stmt" | "iterate" | "exec";
export interface SqlFrame { file: string; line: number; column: number }
export type SqlRecording = { kind: "sql"; id: string; sql: string } | { kind: "site"; id: string; entry: SqlEntryName; frames: SqlFrame[] };
const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const statements = SQL_RECORDING ? new Map<string, string>() : undefined;
const sites = SQL_RECORDING ? new Set<string>() : undefined;
let suspended = 0;
/** Snapshot/check internals must neither enter the recording nor notify its observer. */
export function withoutSqlRecording<T>(fn: () => T): T {
  suspended++;
  try { return fn(); } finally { suspended--; }
}

/** Test/check recorder. Entry callers guard this call, so disabled queries only test a boolean. */
export function recordSql(entry: SqlEntryName, sql: string): SqlFrame[] {
  if(suspended)return [];
  let id = statements!.get(sql), output = "";
  if (!id) {
    id = createHash("sha256").update(sql).digest("hex"); statements!.set(sql, id);
    output = JSON.stringify({ kind: "sql", id, sql } satisfies SqlRecording) + "\n";
  }
  const trace: { stack?: string } = {};
  Error.captureStackTrace(trace, recordSql);
  const frames: SqlFrame[] = [];
  for (const line of (trace.stack ?? "").split("\n")) {
    const match = /((?:file:\/\/\/|\/|[A-Za-z]:[\\/])[^()]+):(\d+):(\d+)\)?$/.exec(line);
    if (!match) continue;
    const path = match[1].startsWith("file:") ? fileURLToPath(match[1]) : match[1];
    const name = relative(root, path).split(sep).join("/");
    if (!/^(?:src|plugins|packages)\//.test(name) || name === "src/core/db.ts" || name === "src/kernel/db/sync.ts" || name === "src/kernel/db/sql-record.ts") continue;
    frames.push({ file: name, line: Number(match[2]), column: Number(match[3]) });
  }
  const site = { kind: "site", id, entry, frames } satisfies SqlRecording;
  const key = JSON.stringify(site);
  if (!sites!.has(key)) { sites!.add(key); output += key + "\n"; }
  if (output) appendFileSync(file!, output, { encoding: "utf8", mode: 0o600 });
  return frames;
}


export interface SqlInvocation {
  kind: "call"; sql: string; entry: SqlEntryName; method: "all" | "get" | "run" | "iterate" | "exec";
  params: Array<SqlValue | { named: Record<string, SqlValue> }>; database: string; frames: SqlFrame[];
  result: ReturnType<typeof summarizeRows> | { changes: SqlValue; lastInsertRowid?: SqlValue };
  error?: string;
}
const databases = new WeakMap<Db,string>();
let databaseSerial = 0;
let observer: ((db: Db, call: SqlInvocation) => void) | undefined;
let before: ((db: Db) => void) | undefined;
const executing = new WeakSet<Db>();
/** Only checking tools install an observer; it never runs with recording disabled. */
export function observeSqlResults(fn: typeof observer, beforeCall?: typeof before): void { observer = fn; before = beforeCall; }
/** Compare constraint classes, never database-specific messages or bound values. */
export function sqliteErrorKind(error: unknown): string {
  const code = (error as { errcode?: number }).errcode;
  return ({ 1555:"unique", 2067:"unique", 2579:"unique", 787:"foreign-key", 275:"check", 1299:"not-null", 1811:"trigger", 3091:"type" } as Record<number,string>)[code ?? 0] ?? "sqlite-error";
}
export function recordCall<T>(db: Db, entry: SqlEntryName, method: SqlInvocation["method"], sql: string, params: SqlParams, fn: () => T, capturedFrames?: SqlFrame[]): T {
  if (suspended || executing.has(db)) return fn();
  const frames = capturedFrames ?? recordSql(entry, sql);
  let result: T | undefined, failure: unknown, failed = false;
  executing.add(db);
  try { if (SQL_RESULT_RECORDING) before?.(db); result = fn(); }
  catch (error) { failure = error; failed = true; }
  finally { executing.delete(db); }
  if (SQL_RESULT_RECORDING) {
    const named = (value: unknown) => value !== null && typeof value === "object" && !ArrayBuffer.isView(value);
    const rows = failed ? [] : method === "all" || method === "iterate" ? result as Record<string,unknown>[] : method === "get" ? result === undefined ? [] : [result as Record<string,unknown>] : [];
    let database = databases.get(db);
    if (!database) { database = `${process.pid}-${databaseSerial++}`; databases.set(db,database); }
    const call: SqlInvocation = { kind: "call", sql, entry, method, database, frames,
      params: params.map(value => named(value) ? {named:Object.fromEntries(Object.entries(value as object).map(([k,v])=>[k,encodeValue(v)]))} : encodeValue(value)),
      result: failed || method === "exec" ? {changes:null} : method === "run" ? { changes: encodeValue((result as { changes: number | bigint }).changes), ...(observer ? {lastInsertRowid: encodeValue((result as { lastInsertRowid: number | bigint }).lastInsertRowid)} : {}) } : summarizeRows(rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,encodeValue(v)])) as ValueRow), jsonProjections(sql).map(f=>f.name)),
      ...(failed ? { error: sqliteErrorKind(failure) } : {}),
    };
    appendFileSync(resultFile!, JSON.stringify(call)+"\n", { encoding:"utf8", mode:0o600 });
    observer?.(db,call);
  }
  if (failed) throw failure;
  return result as T;
}

export function recordIterator(db: Db, sql: string, params: SqlParams, iterator: IterableIterator<Record<string,unknown>>): IterableIterator<Record<string,unknown>> {
  if(suspended)return iterator;
  if (SQL_RESULT_RECORDING && !executing.has(db)) {
    executing.add(db);
    try { before?.(db); } finally { executing.delete(db); }
  }
  const frames=recordSql("stmt",sql);
  const copyValue=(value:unknown)=>ArrayBuffer.isView(value)?Buffer.from(new Uint8Array(value.buffer,value.byteOffset,value.byteLength)):value;
  const boundParams=params.map(value=>value!==null&&typeof value==='object'&&!ArrayBuffer.isView(value)?Object.fromEntries(Object.entries(value).map(([key,v])=>[key,copyValue(v)])):copyValue(value)) as SqlParams;
  const seen: Record<string,unknown>[] = [];
  let finished = false;
  const finish = () => { if (!finished) { finished = true; recordCall(db,"stmt","iterate",sql,boundParams,()=>seen,frames); } };
  return {
    [Symbol.iterator]() { return this; },
    next() {
      try { const row=iterator.next(); if(row.done)finish();else seen.push(Object.fromEntries(Object.entries(row.value).map(([key,value])=>[key,encodeValue(value)])));return row; }
      catch(error) { if(!finished){finished=true;recordCall(db,"stmt","iterate",sql,boundParams,()=>{throw error;},frames);}throw error; }
    },
    return() { try { return iterator.return!(); } finally { finish(); } },
  };
}
