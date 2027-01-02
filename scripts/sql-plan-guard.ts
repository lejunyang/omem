import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { openDb, sqliteAll } from "../src/core/db.ts";
import { identifier, isCode, tokenize, word } from "../src/kernel/db/sql-dialect/lexer.ts";
import { collectInventory, type SqlEntry } from "./sql-inventory.ts";
import { readRecording, recordedEntry } from "./sql-record-check.ts";

// Tables that grow with the library, chat history, or each run. A full index walk also counts.
export const tables = new Set([
  "sources", "chunks", "search_rows", "source_locations", "source_viewers", "source_access", "source_reads",
  "lark_doc_links", "stored_file_refs", "file_variants", "lark_messages", "lark_message_lines",
  "messages", "run_artifacts", "runs", "run_events", "search_log",
]);
const mentionsTable = new RegExp(`\\b(${[...tables].join("|")})\\b`, "i");
const baselinePath = new URL("./sql-plan-baseline.json", import.meta.url);
type Issue = { key: string; message: string };
type Entry = Pick<SqlEntry, "file" | "line" | "function" | "sql" | "origin" | "kind" | "unresolved">;

// EXPLAIN names a table by its alias. Use the dialect lexer to distinguish names from comments and data.
export function tableNames(sql: string) {
  const code = tokenize(sql).tokens.filter(isCode);
  const names = new Map<string, string>();
  for (let i = 0; i < code.length; i++) {
    if (word(code[i]) !== "from" && word(code[i]) !== "join" && code[i].text !== ",") continue;
    let n = i + 1;
    if (word(code[n]) === "main" && code[n + 1]?.text === ".") n += 2;
    const table = identifier(code[n]).toLowerCase();
    if (!tables.has(table)) continue;
    names.set(table, table);
    const alias = code[n + (word(code[n + 1]) === "as" ? 2 : 1)];
    if (alias?.kind === "identifier" || alias?.kind === "quoted") names.set(identifier(alias).toLowerCase(), table);
  }
  return names;
}

/** Compile only, on a new empty schema. No production database, parameters or statement execution. */
export async function inspectSqlPlans(statements: Entry[]) {
  const db = openDb(":memory:");
  const issues: Issue[] = [];
  let explained = 0;
  const searches = new Map<Entry, Set<string>>();
  try {
    for (const entry of statements) {
      const { sql, file, line } = entry;
      if (entry.origin === "migration" || entry.kind !== "select" || entry.unresolved || !mentionsTable.test(sql)) continue;
      if (/^\s*select\s+1\s+from\s+\w+\s+limit\s+1\s*;?\s*$/i.test(sql)) continue;
      const names = tableNames(sql);
      if (!names.size) continue;
      const compact = sql.trim().replace(/\s+/g, " ");
      const hash = createHash("sha256").update(compact).digest("hex").slice(0, 12);
      const record = (table: string, detail: string) => issues.push({
        key: `${table} ${file}#${entry.function ?? "-"} ${hash}`,
        message: `${file}:${line}  ${table}  ${detail}\n  ${compact.slice(0, 180)}`,
      });
      let plan;
      try {
        plan = await sqliteAll<{ detail: string }>(db, "explain query plan " + sql);
        explained++;
      } catch (error) {
        // Attached databases and application-defined functions need a separate runtime test.
        record("unplanned", (error as Error).message);
        continue;
      }
      for (const { detail } of plan) {
        const step = /^(SCAN|SEARCH) (\w+)/i.exec(detail);
        const table = step && names.get(step[2].toLowerCase());
        if (!step || !table) continue;
        // An origin alone selects almost every attachment. A one-row existence probe is bounded.
        const originOnly = table === "stored_file_refs" && /\(origin=\?\)$/.test(detail)
          && !/^select 1 from stored_file_refs where origin in \([^)]+\) limit 1$/i.test(compact);
        // Most materials are open to their space: looked for by that, nearly all of them are read, each behind its whole text.
        const openOnly = table === "sources" && / INDEX sources_visibility \(/.test(detail) && !/ COVERING /.test(detail);
        if (step[1] === "SCAN" || originOnly || openOnly) record(table, detail);
        else {
          if (!searches.has(entry)) searches.set(entry, new Set());
          searches.get(entry)!.add(step[2].toLowerCase());
        }
      }
    }
    return { issues, explained, searches };
  } finally { db.close(); }
}

// Match occurrences, not an aggregate count. Removing one scan cannot buy a new one elsewhere.
export function newSqlPlanIssues(issues: Issue[], baseline: string[] = JSON.parse(readFileSync(baselinePath, "utf8"))) {
  const left = new Map<string, number>();
  for (const key of baseline) left.set(key, (left.get(key) ?? 0) + 1);
  const errors: string[] = [];
  for (const { key, message } of issues) {
    const n = left.get(key) ?? 0;
    if (!n) errors.push(message);
    else left.set(key, n - 1);
  }
  return errors;
}

/** Use the same check for fully assembled SQL from tests. Skip the fixture's own setup queries. */
export async function inspectRecordedPlans(file: string) {
  const statements = readRecording(file).filter(query => query.sites.some(site => site.frames.length)).map(recordedEntry);
  return inspectSqlPlans(statements);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const recorded = args[0] === "--record" && args[1] && (args.length === 2 || args.length === 4 && args[2] === "--before");
  const update = args.length === 1 && args[0] === "--update-baseline";
  if (args.length && !recorded && !update)
    throw new Error("用法：node scripts/sql-plan-guard.ts [--update-baseline | --record 文件 [--before 改前文件]]");
  const { issues, explained } = recorded ? await inspectRecordedPlans(args[1]) : await inspectSqlPlans(collectInventory().statements);
  console.log(`已检查 ${explained} 条查询计划，扫描或无法生成计划的记录共 ${issues.length} 条`);
  if (update) {
    writeFileSync(baselinePath, JSON.stringify(issues.map(issue => issue.key).sort(), null, 2) + "\n");
  } else {
    // A recording only covers the scenarios exercised by that test run. Never update the repository
    // baseline from a recording, or let a static exception hide a different, generated query.
    const before = recorded ? (args[3] ? (await inspectRecordedPlans(args[3])).issues.map(issue => issue.key) : []) : undefined;
    const errors = newSqlPlanIssues(issues, before);
    for (const error of errors) console.error(error);
    if (errors.length) process.exitCode = 1;
  }
}
