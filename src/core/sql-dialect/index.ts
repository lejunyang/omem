import { tokenize, isCode, word, identifier, type Token } from "./lexer.ts";
import baselineColumns from "../../../schema/postgres/columns.json" with { type: "json" };
import { outputShape } from "./shape.ts";
import { recursiveTerms } from "./recursive.ts";
import { updateIgnore } from "./update-ignore.ts";
import { type Dialect, type TableShape, REPLACE_MARKER, type TranslationContext, type Parameter, type Translation, RULES } from "../../kernel/db/sql-dialect/rules.ts";
import { type Part, lit, nameSql, decode, partsOf, closing, splitArgs, atomStart, atomEnd, expressionRules } from "../../kernel/db/sql-dialect/expressions.ts";

export { type Dialect, type TableShape, REPLACE_MARKER, type TranslationContext, type Parameter, type Rule, type Translation, RULES } from "../../kernel/db/sql-dialect/rules.ts";

export { tokenize } from "./lexer.ts";

/** Pure translation; unsupported syntax is data, never an exception. */
export function translate(sql: string, dialect: Dialect, context: TranslationContext = {}): Translation {
  const known = new Map((baselineColumns as unknown as TableShape[]).map(t => [t.name.toLowerCase(), t]));
  for (const t of context.tables ?? []) known.set(t.name.toLowerCase(), t);
  context = { tables: [...known.values()] };
  const shaped = dialect === "postgres" ? outputShape(sql, context.tables!) : { sql, rules: [], unsupported: [] };
  const lex = tokenize(shaped.sql);
  const result: Translation = { sql, parameters: [], rules: [...shaped.rules], warnings: [], unsupported: [...lex.issues, ...shaped.unsupported] };
  const use = (name: string) => {
    if (!result.rules.includes(name)) result.rules.push(name);
    const rule = RULES.find(r => r.name === name);
    if (rule?.semantic && !result.warnings.some(w => w.rule === name)) result.warnings.push({ rule: name, message: rule.semantic });
  };
  const fail = (code: string, message: string, offset?: number) => { if (!result.unsupported.some(e => e.code === code)) result.unsupported.push({ code, message, offset }); };
  if (dialect !== "postgres") { fail("dialect-not-implemented", "MySQL 方言预留，尚未实现"); return result; }
  if (lex.issues.length) return result;
  shaped.rules.forEach(use);
  const { parts, tail } = partsOf(lex.tokens);
  // Keep original bracket identifiers opaque while lexing generated PostgreSQL ARRAY expressions.
  let opaquePrefix = "__omem_sql_opaque_";
  if (parts.some(p => p.kind === "quoted" && p.text.startsWith("["))) {
    const inputNames = sql + (context.tables ?? []).flatMap(t => [t.name, ...t.columns]).join("\n");
    while (inputNames.includes(opaquePrefix)) opaquePrefix += "_";
  }
  const opaque = new Map<string, string>();
  const render = (value: Part[]) => value.map(p => {
    if (p.kind !== "quoted" || !p.text.startsWith("[")) return p.before + p.text;
    const marker = nameSql(opaquePrefix + p.start); opaque.set(marker, p.text); return p.before + marker;
  }).join("");
  let maxSlot = 0; const names = new Map<string, number>(), positions = new Map<number, number>();
  for (const p of parts) if (p.kind === "parameter") {
    const original = p.text; let slot: number, name: string | undefined;
    if (original === "?") slot = ++maxSlot;
    else if (original[0] === "?") {
      slot = Number(original.slice(1));
      if (!Number.isSafeInteger(slot) || slot < 1) fail("parameter-index", "SQLite 参数序号应为正整数", p.start);
      maxSlot = Math.max(maxSlot, slot);
    } else { name = original; slot = names.get(name) ?? ++maxSlot; names.set(name, slot); }
    const postgres = positions.get(slot) ?? positions.size + 1;
    if (!positions.has(slot)) { positions.set(slot, postgres); result.parameters.push({ postgres, sqlite: slot, ...(name ? { name } : {}) }); }
    p.text = `$${postgres}`; use("parameters");
  }
  const { replace, isNumeric, references, refTables, functions, MINIFY, jsonbOf, booleanExpression } =
    expressionRules(parts, context, result, render, use, fail);
  const eachAliases = new Set<string>();
  for (let i = 0; i < parts.length; i++) if (word(parts[i]) === "json_each" && parts[i + 1]?.text === "(") {
    const end = closing(parts, i + 1), alias = word(parts[end + 1]) === "as" ? parts[end + 2] : parts[end + 1];
    if (alias) eachAliases.add(identifier(alias).toLowerCase());
  }
  const eachValue = (p: Part[]) => p.length === 3 && p[1].text === "." && word(p[2]) === "value" && eachAliases.has(word(p[0]));
  for (let i = 0; i < parts.length; i++) {
    if (["=", "!=", "<>", "<", ">", "<=", ">="].includes(parts[i].text)) {
      const left = atomStart(parts, i - 1), right = atomEnd(parts, i + 1);
      if (left >= 0 && right >= 0 && isNumeric(parts.slice(left, i)) && eachValue(parts.slice(i + 1, right + 1))) {
        use("json-each-number"); replace(parts, i + 1, right, `(${render(parts.slice(i + 1, right + 1)).trim()})::bigint`);
      }
    }
    if (word(parts[i]) === "in" && parts[i + 1]?.text === "(" && isNumeric(parts.slice(atomStart(parts, i - 1), i))) {
      const end = closing(parts, i + 1), select = i + 2;
      if (word(parts[select]) === "select" && parts.slice(select, end).some(p => word(p) === "json_each")) {
        const valueEnd = atomEnd(parts, select + 1), value = parts.slice(select + 1, valueEnd + 1);
        if (value.length === 1 && word(value[0]) === "value" || eachValue(value)) {
          use("json-each-number"); replace(parts, select + 1, valueEnd, `(${render(value).trim()})::bigint`);
        }
      }
    }
  }
  if (word(parts[0]) === "pragma" && word(parts[1]) === "table_info" && parts[2]?.text === "(") {
    use("sqlite-catalogue"); result.sql = `select * from omem_compat.table_info(${lit(identifier(parts[3]))})`; return result;
  }
  for (let i = 0; i < parts.length; i++) {
    if (["sqlite_master", "sqlite_schema"].includes(word(parts[i])) && ["from", "join"].includes(word(parts[i - 1]))) {
      use("sqlite-catalogue");
      const alias = parts[i + 1], explicit = word(alias) === "as" || alias?.kind === "identifier" && !["where", "group", "order", "limit", "join", "left", "right", "full", "cross"].includes(word(alias));
      parts[i].text = `omem_compat.catalogue()${explicit ? "" : ` as ${nameSql(parts[i].text)}`}`;
    }
    if (word(parts[i]) === "pragma_table_info") { use("sqlite-catalogue"); parts[i].text = "omem_compat.table_info"; }
    if (word(parts[i]) === "begin" && word(parts[i + 1]) === "immediate") parts[i + 1].text = "";
  }
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].text === "+" && (i === 0 || ["(", ",", "=", "!=", "<>", "<", ">", "<=", ">="].includes(parts[i - 1].text))) {
      use("unary-plus"); parts[i].text = "";
    }
  }
  for (let i = 0; i < parts.length; i++) if (word(parts[i]) === "rowid") {
    const table = parts[i - 1]?.text === "." ? references.get(identifier(parts[i - 2]).toLowerCase()) : refTables.length === 1 ? refTables[0] : undefined;
    if (table?.rowid && table.rowid !== "rowid") parts[i].text = nameSql(table.rowid);
    else if (!table && refTables.some(t => t.rowid && t.rowid !== "rowid")) fail("rowid-scope", "跨查询的 rowid 别名需按查询作用域解析");
  }
  for (let i = 0; i < parts.length; i++) if (word(parts[i]) === "insert" && word(parts[i + 1]) === "into") {
    const target = parts[i + 2];
    const table = context.tables?.find(t => t.name.toLowerCase() === identifier(target).toLowerCase());
    const stopAt = parts.findIndex((t, n) => n > i && t.text === ";"), stop = stopAt < 0 ? parts.length : stopAt;
    let set = -1;
    for (let n = i + 3; n < stop; n++) if (word(parts[n]) === "do" && word(parts[n + 1]) === "update" && word(parts[n + 2]) === "set") { set = n + 3; break; }
    if (!table || set < 0) continue;
    let depth = 0, lhs = true;
    for (let n = set; n < stop; n++) {
      const p = parts[n]; if (p.text === "(") depth++; else if (p.text === ")") depth--;
      if (!depth && p.text === ",") lhs = true;
      if (!depth && p.text === "=") { lhs = false; continue; }
      const column = table.columns.find(c => c.toLowerCase() === word(p));
      if (column && !lhs && parts[n - 1]?.text !== "." && parts[n + 1]?.text !== "." && parts[n + 1]?.text !== "(") {
        use("conflict-qualify"); p.text = `${render([target]).slice(target.before.length)}.${nameSql(column)}`;
      }
    }
  }
  /**
   * JSON columns are jsonb on PostgreSQL (columns.json types them). A reference stays jsonb where jsonb
   * works and is cheaper: the document of a JSON function, an output column (the driver returns its compact
   * text), a comparison with a JSON value, IS NULL, GROUP/ORDER BY, a column list. Anywhere else SQLite uses
   * the JSON text (LIKE, instr, ||, length, max, a CASE branch, a JSON value given to json_set), so the
   * reference becomes that compact text.
   */
  const JSONB_DOCUMENTS = new Set(["json_extract", "json_each", "json_tree", "json_type", "json_array_length", "json_valid", "json", "json_set", "json_insert", "json_replace", "json_remove", "json_patch"]);
  const columnOf = (t: TableShape | undefined, name: string) => t?.columns.find(c => c.toLowerCase() === name.toLowerCase());
  const jsonbIn = (t: TableShape | undefined, name: string) => { const c = columnOf(t, name); return !!c && t!.columnTypes?.[c] === "jsonb"; };
  const nameLike = (t: Part | undefined) => !!t && ["identifier", "quoted", "keyword"].includes(t.kind);
  const NOT_COLUMN_BEFORE = new Set(["as", "from", "join", "into", "update", "table", "view", "trigger", "index", "exists", "create", "drop", "alter", "end", "null", "with", "recursive"]);
  /** [start, end] of the jsonb column reference whose column name is at i. */
  const jsonbRef = (p: Part[], i: number): [number, number] | undefined => {
    const t = p[i];
    if (!nameLike(t) || p[i + 1]?.text === "(" || p[i + 1]?.text === ".") return;
    // A CTE's name: `, name as (`.
    if (word(p[i + 1]) === "as" && p[i + 2]?.text === "(") return;
    if (p[i - 1]?.text === ".") {
      if (!nameLike(p[i - 2]) || p[i - 3]?.text === ".") return;
      const qualifier = identifier(p[i - 2]).toLowerCase();
      // EXCLUDED is the proposed row of the INSERT's target.
      return jsonbIn(qualifier === "excluded" ? insertTarget : references.get(qualifier), identifier(t)) ? [i - 2, i] : undefined;
    }
    if (t.kind === "keyword" && !["trigger", "view"].includes(word(t))) return;
    const prev = p[i - 1];
    // An alias follows a value; a column starts an expression.
    if (prev && (["identifier", "quoted", "string", "number", "parameter"].includes(prev.kind) || prev.text.endsWith(")") || NOT_COLUMN_BEFORE.has(word(prev)))) return;
    const name = identifier(t);
    // Resolve the name like SQL does: the sources of the innermost SELECT first, then the enclosing ones. A CTE,
    // a subquery or a table function among the sources may be what provides it: then it is not known as jsonb.
    for (let at = i; ;) {
      const sel = enclosingSelect(p, at);
      if (!sel) { const owners = refTables.filter(r => columnOf(r, name)); return owners.length && owners.every(r => jsonbIn(r, name)) ? [i, i] : undefined; }
      const { tables, opaque } = sourcesOf(p, sel.select), owners = tables.filter(r => columnOf(r, name));
      if (owners.length) return owners.every(r => jsonbIn(r, name)) ? [i, i] : undefined;
      if (opaque || sel.open < 0) return;
      at = sel.open;
    }
  };
  /** The SELECT whose block holds position at, and the parenthesis that opens that block (-1 at the top). */
  function enclosingSelect(p: Part[], at: number): { select: number; open: number } | undefined {
    let depth = 0, select = -1;
    for (let k = at - 1; k >= 0; k--) {
      if (p[k].text === ")") depth++;
      else if (p[k].text === "(") {
        if (depth) { depth--; continue; }
        if (["select", "with"].includes(word(p[k + 1]))) return select < 0 ? undefined : { select, open: k };
      } else if (!depth && select < 0 && word(p[k]) === "select") select = k;
      else if (!depth && p[k].text === ";") break;
    }
    return select < 0 ? undefined : { select, open: -1 };
  }
  /** Known tables in the FROM clause of the SELECT at sel; opaque when another kind of source is there too. */
  function sourcesOf(p: Part[], sel: number): { tables: TableShape[]; opaque: boolean } {
    const tables: TableShape[] = []; let opaque = false, depth = 0, inFrom = false, expect = false;
    for (let k = sel + 1; k < p.length; k++) {
      const t = p[k], w = word(t);
      if (t.text === "(") { if (expect && !depth) { opaque = true; expect = false; } depth++; continue; }
      if (t.text === ")") { if (!depth) break; depth--; continue; }
      if (depth) continue;
      if (t.text === ";" || ["union", "intersect", "except"].includes(w)) break;
      if (w === "from" || w === "join") { inFrom = true; expect = true; continue; }
      if (inFrom && t.text === ",") { expect = true; continue; }
      if (inFrom && ["where", "group", "order", "limit", "having", "window", "returning"].includes(w)) break;
      if (expect && nameLike(t)) {
        expect = false;
        const table = p[k + 1]?.text === "(" || p[k + 1]?.text === "." ? undefined : context.tables?.find(x => x.name.toLowerCase() === identifier(t).toLowerCase());
        if (table) tables.push(table); else opaque = true;
      }
    }
    return { tables, opaque };
  }
  const insertAt = parts.findIndex((t, n) => word(t) === "into" && ["insert", "replace", "ignore"].includes(word(parts[n - 1])));
  const insertTarget = insertAt < 0 ? undefined : context.tables?.find(t => t.name.toLowerCase() === identifier(parts[insertAt + 1]).toLowerCase());
  const jsonLiteral = (t: Part | undefined) => { const text = decode(t); if (text === undefined) return false; try { JSON.parse(text); return true; } catch { return false; } };
  const OPERATORS = new Set(["||", "+", "-", "*", "/", "%", "->", "->>", "(", ".", "<", ">", "<=", ">="]);
  /** A JSON value as one atom: a parameter, NULL, a JSON string literal or another jsonb column. */
  const jsonAtomAt = (p: Part[], n: number, forward: boolean): boolean => {
    const t = p[n]; if (!t) return false;
    const single = t.kind === "parameter" || word(t) === "null" || t.kind === "string" && jsonLiteral(t);
    if (forward) {
      const ref = single ? [n, n] : p[n + 1]?.text === "." ? jsonbRef(p, n + 2) : jsonbRef(p, n);
      return !!ref && !OPERATORS.has(p[ref[1] + 1]?.text ?? "");
    }
    const ref = single ? [n, n] : jsonbRef(p, n);
    return !!ref && !OPERATORS.has(p[ref[0] - 1]?.text ?? "");
  };
  const CLAUSES = new Set(["select", "from", "where", "having", "set", "values", "returning", "on", "limit", "offset", "by", "union", "intersect", "except", "when", "then", "else", "case", "using", "conflict", "do"]);
  /** The clause keyword the expression at n belongs to, or "(" with the index of the enclosing parenthesis. */
  const clauseOf = (p: Part[], n: number): [string, number] => {
    let depth = 0, cases = 0;
    for (let k = n - 1; k >= 0; k--) {
      if (p[k].text === ")") depth++;
      else if (p[k].text === "(") { if (!depth) return ["(", k]; depth--; }
      // A whole CASE … END before n is one value of the clause.
      else if (!depth && word(p[k]) === "end") cases++;
      else if (!depth && cases && word(p[k]) === "case") cases--;
      else if (!depth && !cases && CLAUSES.has(word(p[k]))) return [word(p[k]), k];
      else if (!depth && p[k].text === ";") return [";", k];
    }
    return ["", -1];
  };
  const OUTPUT_END = new Set(["from", "as", "union", "intersect", "except", "order", "limit", "where", "group", "having", "on", "returning"]);
  const keepJsonb = (p: Part[], s: number, e: number): boolean => {
    const prev = p[s - 1], next = p[e + 1];
    if (next && ["->", "->>"].includes(next.text)) return true;
    if (prev?.text === "(" && JSONB_DOCUMENTS.has(word(p[s - 2])) && p[s - 3]?.text !== "." && [",", ")"].includes(next?.text ?? "")) return true;
    if (word(p[s - 2]) === "json_patch" && prev?.text === "," && next?.text === ")") return true;
    // coalesce(col, '[]') as the document of a JSON function stays jsonb when every other argument is JSON.
    if (["coalesce", "ifnull"].includes(word(p[s - 2])) && prev?.text === "(" && next?.text === ",") {
      const close = closing(p, s - 1), outer = p[s - 3];
      const others = splitArgs(p.slice(s - 1 + 1, close)).slice(1);
      if (outer?.text === "(" && JSONB_DOCUMENTS.has(word(p[s - 4])) && [",", ")"].includes(p[close + 1]?.text ?? "")
        && others.every(arg => arg.length === 1 && (arg[0].kind === "string" && jsonLiteral(arg[0]) || word(arg[0]) === "null"))) return true;
    }
    if (next && ["=", "==", "!=", "<>"].includes(next.text) && jsonAtomAt(p, e + 2, true)) return true;
    if (prev && ["=", "==", "!=", "<>"].includes(prev.text) && !OPERATORS.has(next?.text ?? "") && jsonAtomAt(p, s - 2, false)) return true;
    if (word(next) === "is") return word(p[e + 2]) === "null" || word(p[e + 2]) === "not" && word(p[e + 3]) === "null";
    const [clause, at] = clauseOf(p, s);
    if (clause === "set" && next?.text === "=") return true;
    const ends = !next || [",", ")", ";"].includes(next.text) || OUTPUT_END.has(word(next)) || ["identifier", "quoted"].includes(next.kind);
    if ((clause === "select" || clause === "returning") && ends && (at === s - 1 || prev?.text === "," || ["distinct", "all"].includes(word(prev)))) return true;
    if (clause === "by" && (at === s - 1 || prev?.text === ",") && (!next || [",", ")", ";"].includes(next.text) || ["asc", "desc", "nulls", "limit", "having", "offset", "union", "window", "order"].includes(word(next)))) return true;
    // Column lists: INSERT INTO t (…), ON CONFLICT (…), CREATE INDEX … ON t (…), WITH name (…) AS.
    if (clause === "(" && (nameLike(p[at - 1]) && context.tables?.some(t => t.name.toLowerCase() === identifier(p[at - 1]).toLowerCase())
      || word(p[at - 1]) === "conflict" || word(p[closing(p, at) + 1]) === "as" && p[closing(p, at) + 2]?.text === "(")) return true;
    return false;
  };
  for (let i = 0; i < parts.length; i++) {
    const ref = jsonbRef(parts, i);
    if (!ref || keepJsonb(parts, ref[0], ref[1])) continue;
    use("jsonb-text");
    replace(parts, ref[0], ref[1], `omem_compat.json_minify(${render(parts.slice(ref[0], ref[1] + 1)).slice(parts[ref[0]].before.length)})`);
    i = ref[0];
  }
  functions(parts);
  compoundBooleans(parts);
  /**
   * A value written into a jsonb column must be jsonb: PostgreSQL has no implicit text→jsonb cast and none is
   * added. Parameters and literals take the column's type; JSON built by the JSON functions goes in as the
   * jsonb it already is (without the minified text); any other expression is converted with ::jsonb.
   */
  function jsonbWrites(p: Part[]) {
    const edits: Array<[number, number, "jsonb" | "text"]> = [];
    const jsonTarget = (t: TableShape | undefined, name: string): "jsonb" | "text" | undefined => {
      const c = columnOf(t, name); return !c ? undefined : t!.columnTypes?.[c] === "jsonb" ? "jsonb" : t!.jsonText?.includes(c) ? "text" : undefined;
    };
    const tableAt = (n: number) => context.tables?.find(t => t.name.toLowerCase() === identifier(p[n]).toLowerCase());
    /** Depth-0 comma-separated ranges of p[from..to], inclusive. */
    const ranges = (from: number, to: number) => {
      const out: Array<[number, number]> = []; let depth = 0, start = from;
      for (let n = from; n <= to; n++) {
        if (p[n].text === "(") depth++; else if (p[n].text === ")") depth--;
        else if (!depth && p[n].text === ",") { out.push([start, n - 1]); start = n + 1; }
      }
      if (to >= from) out.push([start, to]);
      return out;
    };
    /** Index of the last part of an expression starting at from, before a depth-0 comma or a stop word. */
    const expressionEnd = (from: number, stops: string[]) => {
      let depth = 0, n = from;
      for (; n < p.length; n++) {
        if (p[n].text === "(") depth++;
        else if (p[n].text === ")") { if (!depth) break; depth--; }
        else if (!depth && (p[n].text === "," || p[n].text === ";" || stops.includes(word(p[n])))) break;
      }
      return n - 1;
    };
    const assignments = (at: number, table: TableShape | undefined) => {
      for (let n = at; n < p.length;) {
        if (!nameLike(p[n]) || p[n + 1]?.text !== "=") return;
        const end = expressionEnd(n + 2, ["where", "from", "returning"]);
        const kind = jsonTarget(table, identifier(p[n])); if (kind) edits.push([n + 2, end, kind]);
        if (p[end + 1]?.text !== ",") return;
        n = end + 2;
      }
    };
    /** Output expressions of a SELECT (each branch of a compound) written into the columns in order. */
    const selected = (at: number, columns: string[], table: TableShape | undefined) => {
      for (let n = at; n < p.length;) {
        if (word(p[n]) !== "select") return;
        let from = n + 1; if (["distinct", "all"].includes(word(p[from]))) from++;
        // The list runs to the first depth-0 clause keyword.
        let stop = from, depth = 0;
        for (; stop < p.length; stop++) {
          if (p[stop].text === "(") depth++; else if (p[stop].text === ")") { if (!depth) break; depth--; }
          else if (!depth && (p[stop].text === ";" || ["from", "where", "group", "order", "limit", "union", "intersect", "except", "on", "returning"].includes(word(p[stop])))) break;
        }
        ranges(from, stop - 1).forEach(([s, e], k) => {
          if (e - 1 > s && word(p[e - 1]) === "as") e -= 2;
          else if (e > s && ["identifier", "quoted"].includes(p[e].kind) && p[e - 1].text !== "." && (["identifier", "quoted", "string", "number", "parameter"].includes(p[e - 1].kind) || p[e - 1].text.endsWith(")"))) e -= 1;
          const kind = columns[k] ? jsonTarget(table, columns[k]) : undefined; if (kind) edits.push([s, e, kind]);
        });
        // Further branches of a compound SELECT.
        depth = 0; n = stop;
        for (; n < p.length; n++) {
          if (p[n].text === "(") depth++; else if (p[n].text === ")") { if (!depth) return; depth--; }
          else if (!depth && (p[n].text === ";" || ["on", "returning"].includes(word(p[n])))) return;
          else if (!depth && word(p[n]) === "select" && ["union", "intersect", "except", "all"].includes(word(p[n - 1]))) break;
        }
      }
    };
    for (let i = 0; i < p.length; i++) {
      if (word(p[i]) === "update" && word(p[i - 1]) !== "do") {
        let n = i + 1; if (word(p[n]) === "or") n += 2;
        const table = tableAt(n);
        let depth = 0, k = n;
        for (; k < p.length; k++) {
          if (p[k].text === "(") depth++; else if (p[k].text === ")") { if (!depth) break; depth--; }
          else if (!depth && (word(p[k]) === "set" || p[k].text === ";")) break;
        }
        if (word(p[k]) === "set") assignments(k + 1, table);
      } else if (word(p[i]) === "update" && word(p[i - 1]) === "do" && word(p[i + 1]) === "set") {
        let k = i; while (k >= 0 && !(word(p[k]) === "into" && ["insert", "replace", "ignore"].includes(word(p[k - 1])))) k--;
        if (k >= 0) assignments(i + 2, tableAt(k + 1));
      } else if (word(p[i]) === "into" && ["insert", "replace", "ignore"].includes(word(p[i - 1]))) {
        const table = tableAt(i + 1); if (!table) continue;
        let n = i + 2; if (word(p[n]) === "as") n += 2;
        let columns = table.columns;
        if (p[n]?.text === "(" && !["select", "with"].includes(word(p[n + 1]))) {
          const close = closing(p, n); if (close < 0) continue;
          columns = ranges(n + 1, close - 1).map(([s]) => identifier(p[s])); n = close + 1;
        }
        if (word(p[n]) === "values") {
          for (let k = n + 1; p[k]?.text === "(";) {
            const close = closing(p, k); if (close < 0) break;
            ranges(k + 1, close - 1).forEach(([s, e], c) => { const kind = columns[c] ? jsonTarget(table, columns[c]) : undefined; if (kind) edits.push([s, e, kind]); });
            if (p[close + 1]?.text !== ",") break;
            k = close + 2;
          }
        } else if (word(p[n]) === "select") selected(n, columns, table);
      }
    }
    for (const [s, e, kind] of edits.sort((a, b) => b[0] - a[0])) {
      if (e < s) continue;
      const slice = p.slice(s, e + 1), text = render(slice).slice(slice[0].before.length).trim();
      // Every parameter in a value written to a JSON column: jsonb refuses some escapes JSON allows (`jsonbSafe`).
      for (const t of tokenize(text, "postgres").tokens) if (t.kind === "parameter" && /^\$\d+$/.test(t.text)) {
        const parameter = result.parameters.find(x => x.postgres === Number(t.text.slice(1))); if (parameter) parameter.jsonText = true;
      }
      if (kind === "text") continue;
      if (slice.length === 1 && (["parameter", "string"].includes(slice[0].kind) || ["null", "default"].includes(word(slice[0])))) continue;
      if (slice.length === 3 && slice[1].text === "." && word(slice[0]) === "excluded") continue;
      const ref = jsonbRef(p, e); if (ref && ref[0] === s) continue;
      const built = text.startsWith(MINIFY) ? jsonbOf(text) : undefined;
      use("jsonb-write");
      replace(p, s, e, built ?? `(${text})::jsonb`);
    }
  }
  jsonbWrites(parts);
  for (let i = 1; i < parts.length; i++) {
    if (["year", "month", "day", "hour", "minute", "second"].includes(word(parts[i]))
      && ([",", ";"].includes(parts[i + 1]?.text ?? ";") || word(parts[i + 1]) === "from")) {
      const previous = parts[i - 1];
      if (["number", "string"].includes(previous.kind) || previous.kind === "punctuation" && previous.text.includes("(") && previous.text !== "(") {
        use("keyword-alias"); parts[i].text = `as ${parts[i].text}`;
      }
    }
  }
  for (let i = 0; i < parts.length; i++) if (word(parts[i]) === "join") {
    let depth = 0, conditioned = false;
    for (let n = i + 1; n < parts.length; n++) {
      if (parts[n].text === "(") depth++;
      else if (parts[n].text === ")") { if (!depth) break; depth--; }
      if (!depth && ["where", "join", "group", "order", "union", "limit", "having", "returning"].includes(word(parts[n]))) break;
      if (!depth && ["on", "using"].includes(word(parts[n]))) conditioned = true;
    }
    if (word(parts[i - 1]) === "cross" && conditioned) { use("cross-join-on"); parts[i - 1].text = ""; }
    else if (!conditioned && !["cross", "natural", "left", "right", "full"].includes(word(parts[i - 1]))) {
      use("join-without-on"); parts[i].text = "cross join";
    }
  }
  // REPLACE INTO is INSERT OR REPLACE INTO at the start of a statement.
  for (let i = 0; i < parts.length; i++) if (word(parts[i]) === "replace" && word(parts[i + 1]) === "into" && (i === 0 || parts[i - 1].text === ";")) {
    parts.splice(i, 1, { ...parts[i], kind: "keyword", text: "insert" }, { ...parts[i], kind: "keyword", before: " ", text: "or" }, { ...parts[i], kind: "keyword", before: " ", text: "replace" });
  }
  // INSERT modifiers are statement-level, outside expressions.
  for (let i = 0; i < parts.length; i++) {
    if (word(parts[i]) !== "insert" || word(parts[i + 1]) !== "or") continue;
    const mode = word(parts[i + 2]);
    if (word(parts[i + 3]) !== "into" || !parts[i + 4]) { fail("insert-shape", "INSERT OR 缺少 INTO 或目标表"); continue; }
    if (!["ignore", "replace"].includes(mode)) { fail("insert-conflict-mode", `INSERT OR ${mode} 尚未覆盖`); continue; }
    use(`insert-${mode}`);
    const end = parts.findIndex((t, j) => j > i && t.text === ";"); const stop = end < 0 ? parts.length : end;
    let insertion = parts.findIndex((t, j) => j > i && j < stop && word(t) === "returning"); if (insertion < 0) insertion = stop;
    const existing = parts.slice(i, stop).some(t => word(t) === "conflict");
    let suffix = " on conflict do nothing";
    if (existing) fail("insert-conflict-combination", "INSERT OR 和显式 ON CONFLICT 组合需要单独决定");
    if (mode === "replace" && !existing) {
      const plan = replacePlan(parts, i, insertion, stop);
      if (plan.error) { fail(plan.error.code, plan.error.message); continue; }
      if (plan.statement !== undefined) { replace(parts, i, stop - 1, plan.statement); continue; }
      suffix = plan.suffix!; parts[i].text += " " + REPLACE_MARKER;
    }
    if (!existing && suffix) parts.splice(insertion, 0, { ...parts[i], kind: "punctuation", before: "", text: suffix });
    replace(parts, i + 1, i + 2, parts[i + 2].before);
  }
  /**
   * SQLite comparisons are integers 0/1, so one UNION branch may give `a='x'` where another gives 0. PostgreSQL
   * needs one type per output column: where a column mixes booleans with other values, the booleans become
   * integers. A column that is boolean in every branch stays boolean.
   */
  function compoundBooleans(p: Part[]) {
    const groups = new Map<string, number[]>(), compound = new Set<string>(), stack: number[] = [-1];
    let statement = 0;
    for (let i = 0; i < p.length; i++) {
      if (p[i].text === "(") stack.push(i); else if (p[i].text === ")") stack.pop(); else if (p[i].text === ";") statement++;
      const key = `${statement}:${stack.at(-1)}`;
      if (word(p[i]) === "select") groups.set(key, [...groups.get(key) ?? [], i]);
      else if (["union", "intersect", "except"].includes(word(p[i]))) compound.add(key);
    }
    const stops = ["from", "union", "intersect", "except", "where", "group", "order", "limit", "having", "window"];
    const wraps: Array<[number, number]> = [];
    for (const [key, selects] of groups) {
      if (!compound.has(key) || selects.length < 2) continue;
      // Each branch's output expressions, without their aliases.
      const branches = selects.map(start => {
        let n = start + 1; if (["distinct", "all"].includes(word(p[n]))) n++;
        const items: Array<[number, number]> = []; let depth = 0, from = n;
        for (; n <= p.length; n++) {
          const t = p[n];
          if (t?.text === "(") depth++;
          else if (t?.text === ")" && depth) depth--;
          else if (!depth && (!t || t.text === ")" || t.text === ";" || t.text === "," || stops.includes(word(t)))) {
            items.push([from, n - 1]); from = n + 1;
            if (t?.text !== ",") break;
          }
        }
        return items.map(([s, e]) => {
          // An alias follows an operand: a value, a closing parenthesis, a rewritten call, END or NULL; not an operator.
          const before = p[e - 1];
          const operator = before?.kind === "punctuation" && before.text !== ")" && before.text.length <= 3;
          if (e - 1 > s && word(before) === "as") e -= 2;
          else if (e > s && ["identifier", "quoted"].includes(p[e].kind) && !operator && (before.kind !== "keyword" || ["end", "null"].includes(word(before)))) e -= 1;
          const sql = render(p.slice(s, e + 1));
          return { s, e, kind: word(p[s]) === "null" && s === e ? "null" : booleanExpression(sql) ? "boolean" : "other" };
        });
      });
      const width = Math.min(...branches.map(b => b.length));
      for (let column = 0; column < width; column++) {
        const kinds = new Set(branches.map(b => b[column].kind));
        if (kinds.has("boolean") && kinds.has("other")) for (const b of branches) if (b[column].kind === "boolean") wraps.push([b[column].s, b[column].e]);
      }
    }
    if (wraps.length) use("compound-boolean");
    for (const [s, e] of wraps.sort((x, y) => y[0] - x[0])) replace(p, s, e, `(${render(p.slice(s, e + 1)).slice(p[s].before.length)})::integer`);
  }
  /**
   * SQLite's REPLACE deletes every row that conflicts on any unique key, then inserts: omitted columns take their
   * defaults, the row gets a new rowid, foreign-key ON DELETE actions run, and (recursive_triggers is off) delete
   * triggers do not. ON CONFLICT DO UPDATE gives the same rows only with one conflict key, no insert or update
   * triggers and no foreign keys pointing at the table; otherwise the statement deletes the conflicting rows itself.
   */
  function replacePlan(p: Part[], i: number, insertion: number, stop: number): { suffix?: string; statement?: string; error?: { code: string; message: string } } {
    const tableName = identifier(p[i + 4]), table = context.tables?.find(t => t.name.toLowerCase() === tableName.toLowerCase());
    // Without a column list the values follow the table's own columns.
    const listed = p[i + 5]?.text === "(" && !["select", "with"].includes(word(p[i + 6])), colEnd = listed ? closing(p, i + 5) : i + 4;
    if (!table || colEnd < 0 || colEnd >= insertion) return { error: { code: "replace-key", message: "REPLACE 需要已知的目标表" } };
    if (table.indexes?.some(index => index.unique && (index.partial || index.columns.some(c => c.name === null)))) return { error: { code: "replace-key", message: "REPLACE 的目标表有条件或表达式唯一索引，冲突行无法按列判定" } };
    const columns = listed ? splitArgs(p.slice(i + 6, colEnd)).map(a => identifier(a[0])) : table.columns;
    const hidden = table.rowid && !table.columns.includes(table.rowid) ? table.rowid : undefined;
    const keys = [table.primaryKey, ...table.uniqueKeys, ...(hidden && columns.includes(hidden) ? [[hidden]] : [])].filter(k => k.length);
    const active: string[][] = [];
    for (const key of keys.filter((k, n) => keys.findIndex(x => x.join(",") === k.join(",")) === n)) {
      if (key.every(c => columns.includes(c))) active.push(key);
      // An omitted rowid alias gets a fresh identity value and cannot conflict.
      else if (!(key.length === 1 && key[0] === table.rowid)) return { error: { code: "replace-key", message: `REPLACE 省略了唯一键 ${key.join(",")} 的列，SQLite 按默认值判冲突` } };
    }
    if (!active.length) return { suffix: "" };
    // Delete triggers fire on neither side; insert and update triggers would fire for the wrong branch.
    if (active.length === 1 && !table.triggers?.some(event => event !== "delete") && !table.referencedBy?.length) {
      const key = active[0];
      // EXCLUDED carries the proposed row: given values, defaults for omitted columns and a newly drawn rowid.
      const updates = [...table.columns, ...(hidden ? [hidden] : [])].filter(c => !key.includes(c)).map(c => `${nameSql(c)}=excluded.${nameSql(c)}`);
      // With every column in the key the row is still rewritten, so changes counts it as SQLite does.
      if (!updates.length) updates.push(`${nameSql(key[0])}=excluded.${nameSql(key[0])}`);
      return { suffix: ` on conflict (${key.map(nameSql).join(",")}) do update set ${updates.join(",")}` };
    }
    if (i > 0 && p[i - 1].text !== ";") return { error: { code: "replace-shape", message: "带 WITH 的 REPLACE 需要单独处理" } };
    if (table.triggers?.includes("delete")) return { error: { code: "replace-delete-trigger", message: "SQLite 的 REPLACE 删除冲突行时不触发删除触发器，PostgreSQL 会触发" } };
    const type = (c: string) => table.columnTypes?.[c] ?? (c === table.rowid ? "bigint" : undefined);
    const cast = (expression: string, c: string) => type(c) ? `cast(${expression} as ${type(c)})` : expression;
    const source = p.slice(colEnd + 1, insertion), names = columns.map(nameSql).join(",");
    let rows: string;
    if (word(source[0]) === "values") {
      const tuples = splitArgs(source.slice(1)).map(t => t[0]?.text === "(" && closing(t, 0) === t.length - 1 ? splitArgs(t.slice(1, -1)) : undefined);
      if (tuples.some(t => !t || t.length !== columns.length || t.some(e => e.length === 1 && word(e[0]) === "default"))) return { error: { code: "replace-shape", message: "REPLACE 的 VALUES 与列清单对不上或含 DEFAULT" } };
      rows = "values " + tuples.map(t => `(${t!.map((e, n) => cast(render(e).trim(), columns[n])).join(",")})`).join(",");
    } else if (["select", "with"].includes(word(source[0]))) {
      rows = `select ${columns.map(c => cast(`"__omem_replace_source".${nameSql(c)}`, c)).join(",")} from (${render(source).trim()}) as "__omem_replace_source"(${names})`;
    } else return { error: { code: "replace-shape", message: "REPLACE 只支持 VALUES 或 SELECT 来源" } };
    const target = render([p[i + 4]]).trim();
    const match = active.map(k => `(${k.map(c => `"__omem_replace_old".${nameSql(c)}="__omem_replace_new".${nameSql(c)}`).join(" and ")})`).join(" or ");
    // The scalar subquery runs the delete to completion before the first row is inserted.
    return { statement: `with "__omem_replace_rows"(${names}) as (${rows}), "__omem_replace_deleted" as (delete from ${target} as "__omem_replace_old" where exists(select 1 from "__omem_replace_rows" as "__omem_replace_new" where ${match}) returning 1) `
      + `insert ${REPLACE_MARKER} into ${target}(${names}) select * from "__omem_replace_rows" where (select count(*) from "__omem_replace_deleted")>=0${render(p.slice(insertion, stop))}` };
  }
  for (let i = 0; i < parts.length; i++) if (word(parts[i]) === "on" && word(parts[i + 1]) === "conflict") {
    use("on-conflict"); if (word(parts[i + 2]) === "do" && word(parts[i + 3]) === "update") fail("conflict-target", "PostgreSQL DO UPDATE 必须指定冲突目标");
  }
  const words = lex.tokens.filter(isCode).map(t => word(t));
  if (words.some(w => ["pragma", "attach", "detach", "vacuum", "reindex"].includes(w))) fail("sqlite-administration", "SQLite 文件/目录管理语句不翻译");
  if (words.includes("autoincrement") || words.includes("strict") || words.some((w, i) => w === "without" && words[i + 1] === "rowid")) fail("sqlite-ddl", "历史 SQLite DDL 需由第 3 步正式表结构替代");
  result.sql = render(parts) + tail;
  // A SQLite slot used both as JSON and as ordinary text gets separate PG bindings.
  const slots = new Map<number, number>(), bindings: Parameter[] = [];
  result.sql = tokenize(result.sql, "postgres").tokens.map(t => {
    if (t.kind !== "parameter" || !/^\$\d+$/.test(t.text)) return t.text;
    const original = Number(t.text.slice(1)); let slot = slots.get(original);
    if (!slot) { slot = slots.size + 1; slots.set(original, slot); bindings.push({ ...result.parameters.find(p => p.postgres === original)!, postgres: slot }); }
    return `$${slot}`;
  }).join("");
  result.parameters = bindings;
  for (const [marker, original] of opaque) result.sql = result.sql.replaceAll(marker, original);
  const ignored = updateIgnore(result.sql, context.tables!);
  if (ignored.sql !== result.sql || ignored.error) use('update-ignore');
  if (ignored.error) fail('update-conflict-mode', ignored.error);
  result.sql = ignored.sql;
  const recursive = recursiveTerms(result.sql);
  if (recursive !== result.sql) use('recursive-terms');
  result.sql = recursive;
  const each = eachValueDocuments(result.sql, context.tables ?? []);
  if (each !== result.sql) use("json-each-value");
  result.sql = each;
  return result;
}

const VALUE_READERS = new Set(["json_extract", "json_numeric", "json_value", "json_type", "json_array_length", "json_each", "json_each_j", "json_compare", "json_text"]);
/**
 * A JSON function whose document is a json_each value (`json_extract(h.value,'$.ref')`) would print the element
 * as text and parse it again; json_each_j gives each value as jsonb too, and the function reads that. Only for
 * a json_each whose value is read that way; an unaliased json_each's bare `value` only when it is the sole
 * source of the statement (a table with a value column would make the name ambiguous).
 */
function eachValueDocuments(sql: string, tables: TableShape[]): string {
  const code = tokenize(sql, "postgres").tokens.filter(isCode);
  const calls: Array<{ name: number; alias: string }> = [];
  for (let i = 0; i + 3 < code.length; i++) {
    if (word(code[i]) !== "omem_compat" || code[i + 1].text !== "." || word(code[i + 2]) !== "json_each" || code[i + 3].text !== "(") continue;
    let end = i + 3, depth = 0;
    for (; end < code.length; end++) { if (code[end].text === "(") depth++; else if (code[end].text === ")" && --depth === 0) break; }
    const next = word(code[end + 1]) === "as" ? code[end + 2] : code[end + 1];
    const alias = next && ["identifier", "quoted"].includes(next.kind) ? identifier(next).toLowerCase() : "";
    calls.push({ name: i + 2, alias });
  }
  if (!calls.length) return sql;
  const sources = code.filter((t, n) => ["from", "join"].includes(word(code[n - 1])) && tables.some(x => x.name.toLowerCase() === identifier(t).toLowerCase())).length;
  const edits: Array<{ at: Token; text: string }> = [];
  for (const call of calls) {
    const sites: Token[] = [];
    for (let k = 0; k + 3 < code.length; k++) {
      if (word(code[k]) !== "omem_compat" || code[k + 1].text !== "." || !VALUE_READERS.has(word(code[k + 2])) || code[k + 3].text !== "(") continue;
      const a = code[k + 4], dot = code[k + 5], b = code[k + 6];
      if (call.alias && dot?.text === "." && identifier(a).toLowerCase() === call.alias && word(b) === "value" && [",", ")"].includes(code[k + 7]?.text)) sites.push(b);
      else if (!call.alias && calls.length === 1 && !sources && word(a) === "value" && [",", ")"].includes(dot?.text)) sites.push(a);
    }
    if (!sites.length) continue;
    edits.push({ at: code[call.name], text: "json_each_j" }, ...sites.map(at => ({ at, text: "jvalue" })));
  }
  // Calls in different branches may share an alias: each site is changed once, and every such call gives jvalue.
  const unique = [...new Map(edits.map(e => [e.at.start, e])).values()];
  let out = sql;
  for (const { at, text } of unique.sort((x, y) => y.at.start - x.at.start)) out = out.slice(0, at.start) + text + out.slice(at.end);
  return out;
}
