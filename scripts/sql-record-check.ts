import { readFileSync } from "node:fs";
import { tokenize, isCode, word, identifier } from "../src/kernel/db/sql-dialect/lexer.ts";
import type { SqlRecording, SqlFrame, SqlEntryName } from "../src/kernel/db/sql-record.ts";
import { kindOf, SQLITE_FILE_MODULES, type Inventory, type SqlEntry } from "./sql-inventory.ts";

export interface RecordedSql { id: string; sql: string; sites: Array<{ entry: SqlEntryName; frames: SqlFrame[] }> }
export function readRecording(file: string): RecordedSql[] {
  const queries = new Map<string, RecordedSql>(), sites: Extract<SqlRecording, { kind: "site" }>[] = [];
  for (const [n, line] of readFileSync(file, "utf8").split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const value: SqlRecording = JSON.parse(line);
    if (typeof value.id !== "string" || !["sql", "site"].includes(value.kind)) throw new Error(`录制格式无效：第 ${n + 1} 行`);
    if (value.kind === "sql") {
      if (typeof value.sql !== "string") throw new Error(`录制缺 SQL 文本：第 ${n + 1} 行`);
      const previous = queries.get(value.id);
      if (previous && previous.sql !== value.sql) throw new Error(`录制标识对应两个 SQL：${value.id}`);
      if (!previous) queries.set(value.id, { id: value.id, sql: value.sql, sites: [] });
    } else {
      if (!Array.isArray(value.frames) || !["all", "one", "run", "stmt", "iterate", "exec"].includes(value.entry)) throw new Error(`录制缺入口或调用位置：第 ${n + 1} 行`);
      sites.push(value);
    }
  }
  for (const site of sites) {
    const query = queries.get(site.id); if (!query) throw new Error(`录制调用位置没有 SQL：${site.id}`);
    if (!query.sites.some(s => JSON.stringify(s) === JSON.stringify({ entry: site.entry, frames: site.frames }))) query.sites.push({ entry: site.entry, frames: site.frames });
  }
  return [...queries.values()];
}
export function canonicalSql(sql: string): string {
  return tokenize(sql).tokens.filter(isCode).map(t => t.kind === "parameter" ? "?" : t.kind === "quoted" ? identifier(t).toLowerCase() : word(t) || t.text).join(" ");
}
const complete = (sql: string) => /^(?:select|insert|update|delete|with|create|alter|drop|begin|commit|rollback|pragma)\b/i.test(sql.trim());
const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function skeleton(sql: string, partial = false): RegExp | undefined {
  const parts = sql.split(/\$\{[^}]*\}/), anchors = parts.map(canonicalSql);
  if (!partial && !complete(sql) || anchors.join(" ").trim().split(/\s+/).length < 3) return;
  return new RegExp((partial ? ".*?" : "^") + anchors.map(escapeRx).join(".*?") + (partial ? ".*?" : "$"), "s");
}
export interface CoveragePoint { entry: SqlEntry; ids: string[]; method?: "location" | "skeleton" | "entry" }
export interface RecordingCoverage { points: CoveragePoint[]; fragments: CoveragePoint[]; additional: RecordedSql[]; fixtures: number; sqliteOnly: number; historical: number }
/** Exact entry positions first; whole-query skeletons need the same file.
 * Wrapped forwarded skeletons additionally need the builder's call position. */
export function recordingCoverage(inventory: Inventory, queries: RecordedSql[]): RecordingCoverage {
  const sqlite = (entry: SqlEntry) => SQLITE_FILE_MODULES.some(m => m.file === entry.file) || inventory.entryCalls.some(c => c.file === entry.file && c.line === entry.line && c.name.startsWith("sqlite"));
  const dynamics = inventory.statements.filter(e => !e.static && !sqlite(e));
  const fragments = inventory.statements.filter(e => e.static && !sqlite(e) && e.origin !== "migration" && !complete(e.sql));
  const recorded = queries.filter(q => complete(q.sql)).map(query => ({ query, canonical: canonicalSql(query.sql) }));
  const match = (entry: SqlEntry): CoveragePoint => {
    const point: CoveragePoint = { entry, ids: [] }, shape = skeleton(entry.sql, entry.static && !complete(entry.sql));
    const forwardedShape = entry.origin === "forwarded" ? skeleton(entry.sql, true) : undefined;
    for (const { query, canonical } of recorded) {
      let method: CoveragePoint["method"];
      if (query.sites.some(s => s.frames[0]?.file === entry.file && s.frames[0].line === entry.line)) method = "location";
      else if (entry.file === "src/core/db.ts" && query.sites.some(s => s.entry === entry.function)) method = "entry";
      else if (query.sites.some(s => s.frames.some(f => f.file === entry.file)) && shape?.test(canonical)) method = "skeleton";
      else if (query.sites.some(s => s.frames.some(f => f.file === entry.file && f.line === entry.line)) && forwardedShape?.test(canonical)) method = "skeleton";
      if (method) { point.ids.push(query.id); if (!point.method || point.method === "skeleton") point.method = method; }
    }
    return point;
  };
  const staticSql = new Set(inventory.statements.filter(e => e.static && complete(e.sql)).map(e => canonicalSql(e.sql)));
  const additional = queries.filter(q => q.sites.some(s => s.frames.length) && !staticSql.has(canonicalSql(q.sql)));
  return { points: dynamics.map(match), fragments: fragments.map(match), additional,
    fixtures: queries.filter(q => !q.sites.some(s => s.frames.length)).length,
    sqliteOnly: inventory.statements.filter(e => !e.static && sqlite(e)).length,
    historical: dynamics.filter(e => e.origin === "migration" || e.file === "src/core/db.ts" && e.function === "openDb").length };
}
export function recordedEntry(query: RecordedSql): SqlEntry {
  const callers = query.sites.flatMap(s => s.frames.length ? [s.frames[0]] : []);
  const frame = callers.find(f => !SQLITE_FILE_MODULES.some(m => m.file === f.file)) ?? callers[0];
  return { file: frame?.file ?? "recording", line: frame?.line ?? 0, origin: "helper", sql: query.sql, static: true, kind: kindOf(query.sql), sqlite: [], fragments: [query.sql], unresolved: false };
}
