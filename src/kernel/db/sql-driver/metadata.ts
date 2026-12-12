import baseline from "../../../../schema/postgres/columns.json" with { type: "json" };
import { REPLACE_MARKER, type TableShape, type Translation } from "../sql-dialect/index.ts";
import { tokenize, isCode, word, identifier, type Token } from "../sql-dialect/lexer.ts";
import type { OutputContract } from "./values.ts";

const quote = (s: string) => `"${s.replaceAll('"', '""')}"`;
export type WriteMetadata = { rowidExpression: string; insertedExpression: string };
export interface StatementMetadata {
  /** A write contract may supply atomic allocation SQL while preserving the translated parameter slots. */
  sql?: string;
  write?: WriteMetadata;
  outputs?: Record<number, OutputContract>;
}
/** Replaceable contract for the write-semantics branch and future translation metadata. */
export type MetadataProvider = (original: string, translation: Translation, tables: TableShape[]) => StatementMetadata;
export const baselineTables = baseline as unknown as TableShape[];
const literal = (s: string) => `'${s.replaceAll("'", "''")}'`;
/**
 * Write contract one: the hidden RETURNING reports each row's rowid and whether this statement inserted it
 * (xmax = 0 tells an upsert's insert from its update; both branches of a REPLACE are inserts in SQLite).
 * Write contract two: when the statement writes the rowid column itself, the rowid passes through
 * omem_compat.advance_identity, which moves the identity sequence past it before the next default is drawn.
 */
export const defaultMetadata: MetadataProvider = (_original, translation, tables) => {
  const all = tokenize(translation.sql, "postgres").tokens, tokens = all.filter(isCode);
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text === "(") depth++;
    else if (tokens[i].text === ")") depth--;
    else if (depth === 0 && word(tokens[i]) === "insert" && word(tokens[i + 1]) === "into") {
      const target = tokens[i + 2];
      const table = tables.find(t => t.name.toLowerCase() === identifier(target).toLowerCase());
      if (!table?.rowid) return {};
      const replace = all.some(t => t.kind === "comment" && t.text === REPLACE_MARKER);
      let explicit = table.columns.includes(table.rowid);
      if (tokens[i + 3]?.text === "(") {
        explicit = false;
        for (let n = i + 4, d = 0; n < tokens.length; n++) {
          if (tokens[n].text === "(") d++;
          else if (tokens[n].text === ")") { if (!d--) break; }
          else if (!d && ["identifier", "keyword", "quoted"].includes(tokens[n].kind) && identifier(tokens[n]) === table.rowid && [",", ")"].includes(tokens[n + 1]?.text) && ["(", ","].includes(tokens[n - 1]?.text)) explicit = true;
        }
      }
      const rowid = quote(table.rowid);
      return { write: {
        rowidExpression: explicit ? `omem_compat.advance_identity(${literal(quote(table.name))},${literal(table.rowid)},${rowid})` : rowid,
        insertedExpression: !replace && tokens.some(t => word(t) === "conflict") ? "(xmax = 0)" : "true",
      } };
    }
  }
  return {};
};
/**
 * exec() runs a whole script in one round trip. Each top-level INSERT into a table with a rowid becomes a CTE whose
 * outer SELECT returns only the last rowid that statement inserted, so the connection's insert history follows the
 * script in order, as sqlite3_last_insert_rowid does. Scripts with trigger bodies or dollar quoting are left as they are.
 */
export function scriptWithHistory(sql: string, translation: Translation, tables: TableShape[], metadata: MetadataProvider = defaultMetadata): string {
  const tokens = tokenize(sql, "postgres").tokens, code = tokens.filter(isCode);
  if (code.some((t, i) => t.text === "$" || word(t) === "create" && code.slice(i + 1, i + 4).some(n => word(n) === "trigger"))) return sql;
  const statements: Array<[number, number]> = [];
  let depth = 0, start = 0;
  for (const t of code) {
    if (t.text === "(") depth++; else if (t.text === ")") depth--;
    else if (!depth && t.text === ";") { statements.push([start, t.start]); start = t.end; }
  }
  statements.push([start, sql.length]);
  let out = "", cursor = 0;
  for (const [from, to] of statements) {
    const first = tokenize(sql.slice(from, to), "postgres").tokens.find(isCode);
    if (!first) continue;
    const text = sql.slice(from + first.start, to), statement: Translation = { ...translation, sql: text };
    const found = metadata(text, statement, tables);
    if (!found.write) continue;
    out += sql.slice(cursor, from + first.start) + historyStatement(found.sql ?? text, found.write); cursor = to;
  }
  return out + sql.slice(cursor);
}
function historyStatement(sql: string, metadata: WriteMetadata): string {
  const body = appendRowid(sql, metadata), tokens = tokenize(body, "postgres").tokens.filter(isCode);
  const last = `select "__omem_rowid", true as "__omem_inserted" from (select "__omem_rowid", row_number() over () as "__omem_n" from "__omem_script_insert" where "__omem_inserted") as "__omem_script_last" order by "__omem_n" desc limit 1`;
  if (word(tokens[0]) !== "with") return `with "__omem_script_insert" as (${body}) ${last}`;
  // A data-modifying CTE must stay at the top level: append the INSERT to the statement's own WITH list.
  let depth = 0;
  for (const t of tokens) {
    if (t.text === "(") depth++; else if (t.text === ")") depth--;
    else if (!depth && word(t) === "insert") return `${body.slice(0, t.start).trimEnd()}, "__omem_script_insert" as (${body.slice(t.start)}) ${last}`;
  }
  return sql;
}
export function appendRowid(sql: string, metadata: WriteMetadata): string {
  const tokens = tokenize(sql, "postgres").tokens.filter(isCode);
  const last = tokens.at(-1)!;
  const end = last.text === ";" ? last.start : last.end;
  let depth = 0, returning = false;
  for (const token of tokens) {
    if (token.text === "(") depth++;
    else if (token.text === ")") depth--;
    else if (!depth && word(token) === "returning") returning = true;
  }
  return sql.slice(0, end) + (returning ? ", " : " returning ") + `${metadata.rowidExpression} as "__omem_rowid", ${metadata.insertedExpression} as "__omem_inserted"` + sql.slice(end);
}
function outputVerb(tokens: Token[]): string {
  let depth = 0;
  for (const token of tokens) {
    if (token.text === "(") depth++; else if (token.text === ")") depth--;
    else if (!depth && ["select", "insert", "update", "delete"].includes(word(token))) return word(token);
  }
  return "";
}
/** `expr alias` without AS: exactly one name token after the expression ends the projection. */
const bareAlias = (part: Token[], at: number) => at === part.length - 1 && ["identifier", "quoted"].includes(part[at].kind);
/** The name PostgreSQL resolves: unquoted identifiers fold to lower case, quoted ones are exact. */
const pgName = (t: Token) => t.kind === "quoted" ? identifier(t) : identifier(t).toLowerCase();
/** Direct outer JSON scalar projections use the baseline's typed json_value channel.
 * More complex/derived expressions require explicit output metadata; never guess from text values.
 */
export function scalarProjections(sql: string): { sql: string; outputs: Record<number, OutputContract> } {
  const tokens = tokenize(sql, "postgres").tokens.filter(isCode);
  const verb = outputVerb(tokens);
  let depth = 0, start = -1, column = 0;
  const edits: Array<{ start: number; end: number; text: string }> = [], outputs: Record<number, OutputContract> = {};
  const closeOf = (t: Token[], open: number) => {
    for (let n = open, d = 0; n < t.length; n++) { if (t[n].text === "(") d++; else if (t[n].text === ")" && --d === 0) return n; }
    return -1;
  };
  const ends = (t: Token[], close: number) => close >= 0 && (close === t.length - 1 || word(t[close + 1]) === "as" || bareAlias(t, close + 1));
  const project = (end: number) => {
    const t = tokens.slice(start, end);
    if (word(t[0]) === "distinct") t.shift();
    if (word(t[0]) === "omem_compat" && t[1]?.text === "." && word(t[2]) === "json_extract" && t[3]?.text === "(") {
      if (ends(t, closeOf(t, 3))) { edits.push({ start: t[2].start, end: t[2].end, text: "json_value" }); outputs[column] = "json-scalar"; }
    } else if (t[0]?.text === "(" && word(t[1]) === "select") {
      // A scalar subquery whose only output is a direct json_extract carries the same typed value out.
      const close = closeOf(t, 0);
      if (ends(t, close)) {
        const inner = scalarProjections(sql.slice(t[1].start, t[close].start));
        if (inner.outputs[0] === "json-scalar") { edits.push({ start: t[1].start, end: t[close].start, text: inner.sql }); outputs[column] = "json-scalar"; }
      }
    }
    column++;
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!depth && verb === "select" && word(token) === "union") return { sql, outputs: {} };
    if (!depth && word(token) === (verb === "select" ? "select" : "returning")) { start = i + 1; column = 0; }
    if (token.text === "(") depth++;
    else if (token.text === ")") depth--;
    else if (!depth && start >= 0 && ["from", "where", "order", "limit", ";"].includes(word(token) || token.text)) { project(i); start = -1; }
    else if (!depth && start >= 0 && token.text === ",") { project(i); start = i + 1; }
  }
  if (start >= 0) project(tokens.length);
  for (const edit of edits.reverse()) sql = sql.slice(0, edit.start) + edit.text + sql.slice(edit.end);
  return { sql, outputs };
}

/** json_each_j is json_each with each value also as jsonb (the translation's json-each-value rule). */
const EACH = new Set(["json_each", "json_each_j"]);
/** json_each's type/fullkey/path describe the value independently of its text representation. */
export function eachProjections(sql: string): { sql: string; outputs: Record<number, OutputContract> } {
  const tokens = tokenize(sql, "postgres").tokens.filter(isCode);
  const verb = outputVerb(tokens);
  // DML RETURNING reads target columns; INSERT SELECT's input relations are not its output scope.
  if (verb !== "select") return { sql, outputs: {} };
  const aliases = new Set<string>(); let depth = 0, relations = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text === "(") depth++;
    else if (tokens[i].text === ")") depth--;
    // A comma introduces a relation only before json_each here; select-list commas never precede a table function.
    else if (!depth && (["from", "join"].includes(word(tokens[i])) || tokens[i].text === "," && word(tokens[i + 1]) === "omem_compat" && EACH.has(word(tokens[i + 3])))) {
      relations++;
      if (word(tokens[i + 1]) !== "omem_compat" || tokens[i + 2]?.text !== "." || !EACH.has(word(tokens[i + 3]))) continue;
      let end = i + 4, d = 0;
      do { if (tokens[end].text === "(") d++; else if (tokens[end].text === ")") d--; end++; } while (d && end < tokens.length);
      const alias = word(tokens[end]) === "as" ? tokens[end + 1] : tokens[end];
      aliases.add(alias && ["identifier", "quoted"].includes(alias.kind) && !["where", "order", "group", "limit", "join"].includes(word(alias)) ? pgName(alias) : "json_each");
    }
  }
  if (!aliases.size) return { sql, outputs: {} };
  const outputs: Record<number, OutputContract> = {}, edits: Array<{ start: number; end: number; text: string }> = [];
  const typed: Array<{ alias: string; col: string }> = [];
  let start = -1, columnIndex = 0; depth = 0;
  const project = (end: number) => {
    const part = tokens.slice(start, end); if (word(part[0]) === "distinct") part.shift();
    const qualified = part[1]?.text === ".";
    const alias = qualified ? pgName(part[0]) : relations === 1 && aliases.size === 1 ? [...aliases][0] : "";
    const col = identifier(part[qualified ? 2 : 0]), expressionEnd = qualified ? 3 : 1;
    if (aliases.has(alias) && ["key", "value", "atom"].includes(col) && (part.length === expressionEnd || word(part[expressionEnd]) === "as" || bareAlias(part, expressionEnd))) {
      typed.push({ alias, col });
      const q = quote(alias), value = `${q}.${quote(col)}`;
      const expression = col === "key" ? `case when ${q}.fullkey = ${q}.path || '[' || ${q}.key || ']' then to_jsonb(${value}::bigint) else to_jsonb(${value}) end`
        : `case when ${q}.type in ('integer','real','true','false','array','object') then ${value}::jsonb when ${q}.type='null' then null::jsonb else to_jsonb(${value}) end`;
      edits.push({ start: part[0].start, end: part[expressionEnd - 1].end, text: expression + (part.length === expressionEnd ? ` as ${quote(col)}` : "") });
      outputs[columnIndex] = "json-scalar";
    }
    columnIndex++;
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.text === "(") depth++; else if (token.text === ")") depth--;
    else if (!depth && verb === "select" && word(token) === "union") return { sql, outputs: {} };
    else if (!depth && word(token) === (verb === "select" ? "select" : "returning")) { start = i + 1; columnIndex = 0; }
    else if (!depth && start >= 0 && word(token) === "from") { project(i); start = -1; }
    else if (!depth && start >= 0 && token.text === ",") { project(i); start = i + 1; }
  }
  if (start >= 0) project(tokens.length);
  const grouping = groupByTypes(tokens, typed, relations === 1 && aliases.size === 1 ? [...aliases][0] : "");
  if (grouping) edits.push(grouping);
  for (const edit of edits.sort((a, b) => b.start - a.start)) sql = sql.slice(0, edit.start) + edit.text + sql.slice(edit.end);
  return { sql, outputs };
}
/**
 * `select j.value … group by j.value`: the output now reads the value together with its type (and a key with
 * fullkey and path), which PostgreSQL refuses unless those are grouped too (42803). Grouping by them as well
 * changes nothing SQLite would group together: SQLite also keeps 1 and '1' apart.
 */
function groupByTypes(tokens: Token[], typed: Array<{ alias: string; col: string }>, implicit: string): { start: number; end: number; text: string } | undefined {
  if (!typed.length) return;
  let depth = 0, from = -1, to = tokens.length;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text === "(") depth++;
    else if (tokens[i].text === ")") depth--;
    else if (depth) continue;
    else if (from < 0 && word(tokens[i]) === "group" && word(tokens[i + 1]) === "by") from = i + 2;
    else if (from >= 0 && (["having", "order", "limit", "offset", "window", "union", "intersect", "except"].includes(word(tokens[i])) || tokens[i].text === ";")) { to = i; break; }
  }
  if (from < 0 || to <= from) return;
  const items: Token[][] = [];
  for (let i = from, d = 0, s = from; i <= to; i++) {
    if (i < to && tokens[i].text === "(") d++; else if (i < to && tokens[i].text === ")") d--;
    else if (i === to || !d && tokens[i].text === ",") { items.push(tokens.slice(s, i)); s = i + 1; }
  }
  const named = (item: Token[]) => item.length === 3 && item[1].text === "." ? { alias: pgName(item[0]), col: identifier(item[2]) } : item.length === 1 ? { alias: implicit, col: identifier(item[0]) } : undefined;
  const present = new Set(items.map(named).filter(n => n).map(n => `${n!.alias}.${n!.col}`));
  const extra: string[] = [];
  for (const { alias, col } of typed) {
    if (!present.has(`${alias}.${col}`)) continue;
    for (const needed of col === "key" ? ["fullkey", "path"] : ["type"]) {
      if (present.has(`${alias}.${needed}`)) continue;
      present.add(`${alias}.${needed}`); extra.push(`${quote(alias)}.${quote(needed)}`);
    }
  }
  if (!extra.length) return;
  const end = tokens[to - 1].end;
  return { start: end, end, text: `, ${extra.join(", ")}` };
}
