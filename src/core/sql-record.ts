import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const file = process.env.OMEM_SQL_RECORD;
export const SQL_RECORDING = !!file;
export type SqlEntryName = "all" | "one" | "run" | "stmt" | "iterate" | "exec";
export interface SqlFrame { file: string; line: number; column: number }
export type SqlRecording = { kind: "sql"; id: string; sql: string } | { kind: "site"; id: string; entry: SqlEntryName; frames: SqlFrame[] };
const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const statements = SQL_RECORDING ? new Map<string, string>() : undefined;
const sites = SQL_RECORDING ? new Set<string>() : undefined;

/** Test/check recorder. Entry callers guard this call, so disabled queries only test a boolean. */
export function recordSql(entry: SqlEntryName, sql: string): void {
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
    if (!/^(?:src|plugins|packages)\//.test(name) || name === "src/core/db.ts") continue;
    frames.push({ file: name, line: Number(match[2]), column: Number(match[3]) });
  }
  const site = { kind: "site", id, entry, frames } satisfies SqlRecording;
  const key = JSON.stringify(site);
  if (!sites!.has(key)) { sites!.add(key); output += key + "\n"; }
  if (output) appendFileSync(file!, output, { encoding: "utf8", mode: 0o600 });
}
