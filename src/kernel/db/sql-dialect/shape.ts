import { tokenize, isCode, word, identifier, afterExplain, type Token } from "./lexer.ts";
import type { TableShape } from "./index.ts";

interface Edit { start: number; end: number; text: string }
interface Relation { name: string; columns?: string[]; rowid?: string; hidden: Set<string> }
const quote = (s: string) => `"${s.replaceAll('"', '""')}"`;
const key = (s: string) => s.toLowerCase();
const named = (t: Token | undefined) => t && ["identifier", "quoted"].includes(t.kind);
const aliasKeywords = new Set("key rowid trigger view index table default check primary references by".split(" "));
const columnToken = (t: Token | undefined) => named(t) || aliasKeywords.has(word(t));
const boundaries = new Set("where group having order limit offset union intersect except returning window".split(" "));
const joinWords = new Set("join left right full inner outer cross natural on using indexed by".split(" "));

/** SQLite's default short_column_names=ON/full_column_names=OFF only.
 * https://sqlite.org/pragma.html#pragma_full_column_names: aliases, expression
 * source text, then bare column names. Parentheses around a column are ignored.
 * https://sqlite.org/c3ref/column_name.html explicitly leaves unnamed output
 * names unspecified across releases. Fixtures pin the Node SQLite convention;
 * changed PRAGMA modes and VALUES-only derived output are rejected, not guessed.
 * This pass uses source offsets before any dialect rewrite changes expressions.
 */
export function outputShape(sql: string, tables: TableShape[], mysql = false) {
  const ts = tokenize(sql).tokens.filter(isCode), edits: Edit[] = [], rules = new Set<string>();
  const unsupported: Array<{ code: string; message: string; offset?: number }> = [];
  const pairs = new Map<number, number>(), stack: number[] = [];
  ts.forEach((t, i) => { if (t.text === "(") stack.push(i); else if (t.text === ")") { const s = stack.pop(); if (s !== undefined) pairs.set(s, i); } });
  const fail = (message: string, i: number) => unsupported.push({ code: "output-shape", message, offset: ts[i]?.start });
  const edit = (start: number, end: number, text: string, rule: string) => { edits.push({ start, end, text }); rules.add(rule); };
  const alias = (i: number) => { const name = identifier(ts[i]); if (ts[i].text !== quote(name)) edit(ts[i].start, ts[i].end, quote(name), "output-alias"); return name; };
  const chunks = (start: number, end: number) => {
    const out: Array<[number, number]> = []; let s = start;
    for (let i = start; i < end; i++) { if (pairs.has(i)) i = pairs.get(i)!; else if (ts[i].text === ",") { out.push([s, i]); s = i + 1; } }
    if (s < end) out.push([s, end]); return out;
  };
  const tableMap = new Map(tables.map(t => [key(t.name), t.columns]));
  const rowids = new Map(tables.map(t => [key(t.name), t.rowid]));
  const functionColumns: Record<string, string[]> = {
    json_each: ["key", "value", "type", "atom", "id", "parent", "fullkey", "path"],
    sqlite_master: ["type", "name", "tbl_name", "rootpage", "sql"],
    sqlite_schema: ["type", "name", "tbl_name", "rootpage", "sql"],
  };
  function query(start: number, end: number, inherited: Map<string, string[] | undefined>, derived = false): string[] | undefined {
    const ctes = new Map(inherited), handled = new Set<number>();
    let first = start;
    if (word(ts[first]) === "with") {
      first++; if (word(ts[first]) === "recursive") first++;
      while (first < end) {
        const name = identifier(ts[first++]); let explicit: string[] | undefined;
        if (ts[first]?.text === "(") {
          const close = pairs.get(first)!;
          explicit = chunks(first + 1, close).map(([s]) => alias(s)); first = close + 1;
        }
        if (word(ts[first++]) !== "as") { fail("CTE 缺少 AS", first - 1); return; }
        if (word(ts[first]) === "not") first++;
        if (word(ts[first]) === "materialized") first++;
        const close = pairs.get(first);
        if (close === undefined) { fail("CTE 查询括号未闭合", first); return; }
        ctes.set(key(name), explicit); handled.add(first);
        const cols = query(first + 1, close, ctes, true);
        ctes.set(key(name), explicit ?? cols); first = close + 1;
        if (ts[first]?.text !== ",") break; first++;
      }
    }
    const relations: Relation[] = [], merged = new Set<string>(), children = new Map<number, string[] | undefined>();
    // Derived relations precede projection resolution; scalar children are also
    // translated but never contribute columns to the parent's SELECT *.
    for (let i = first; i < end; i++) if (pairs.has(i)) {
      const close = pairs.get(i)!;
      if (!handled.has(i) && ["select", "with"].includes(word(ts[i + 1]))) children.set(i, query(i + 1, close, ctes, true));
      i = close;
    }
    let from = -1, select = -1, returning = -1, compound = end;
    for (let i = first; i < end; i++) {
      if (pairs.has(i)) { i = pairs.get(i)!; continue; }
      const w = word(ts[i]);
      if (w === "select" && select < 0) select = i;
      if (w === "from" && from < 0 && !(mysql && word(ts[i-1]) === "distinct")) from = i;
      if (w === "returning") returning = i;
      if (["union", "intersect", "except"].includes(w)) { compound = i; break; }
    }
    const targetAt = word(ts[first]) === "update" ? first + 1 : word(ts[first]) === "insert" ? ts.findIndex((t, i) => i > first && i < end && word(t) === "into") + 1 : -1;
    if (returning >= 0 && targetAt >= 0) {
      const target = identifier(ts[targetAt]);
      const targetAlias = word(ts[targetAt + 1]) === "as" ? ts[targetAt + 2] : undefined;
      const name = targetAlias ? targetAlias.kind === "quoted" ? identifier(targetAlias) : key(identifier(targetAlias)) : target;
      relations.push({ name, columns: tableMap.get(key(target)), rowid: rowids.get(key(target)), hidden: new Set() });
      if (select >= 0 && select < returning) query(select, returning, ctes);
    }
    if (from >= 0 && from < compound) {
      let want = true, natural = false;
      for (let i = from + 1; i < compound; i++) {
        const w = word(ts[i]);
        if (boundaries.has(w)) break;
        if (w === "natural") natural = true;
        if (w === "join" || ts[i].text === ",") { want = true; continue; }
        if (w === "using" && ts[i + 1]?.text === "(") {
          const close = pairs.get(i + 1)!;
          for (const [s] of chunks(i + 2, close)) { const c = key(identifier(ts[s])); relations.at(-1)?.hidden.add(c); merged.add(c); }
          i = close; continue;
        }
        if (!want) { if (pairs.has(i)) i = pairs.get(i)!; continue; }
        if (joinWords.has(w)) continue;
        let name = identifier(ts[i]), columns: string[] | undefined, rowid: string | undefined;
        if (ts[i].text === "(") {
          columns = children.get(i); i = pairs.get(i)!; name = "";
          if (columns && word(ts[i + 1]) !== "as" && !(named(ts[i + 1]) && !boundaries.has(word(ts[i + 1])) && !joinWords.has(word(ts[i + 1])))) {
            name = `__omem_shape_${ts[i].start}`;
            while (sql.includes(name)) name += "_";
            edit(ts[i].end, ts[i].end, ` as ${quote(name)}`, "output-star");
          }
        }
        else {
          if (ts[i + 1]?.text === ".") { i += 2; name = identifier(ts[i]); }
          columns = ctes.has(key(name)) ? ctes.get(key(name)) : tableMap.get(key(name)) ?? functionColumns[key(name)];
          if (!ctes.has(key(name))) rowid = rowids.get(key(name));
          if (ts[i].kind !== "quoted") name = key(name);
          if (ts[i + 1]?.text === "(") i = pairs.get(i + 1)!;
        }
        if (word(ts[i + 1]) === "as") { name = identifier(ts[i + 2]); i += 2; if (ts[i].kind !== "quoted") name = key(name); }
        else if (named(ts[i + 1]) && !boundaries.has(word(ts[i + 1])) && !joinWords.has(word(ts[i + 1]))) { name = identifier(ts[++i]); if (ts[i].kind !== "quoted") name = key(name); }
        const hidden = new Set<string>();
        if (natural && columns) for (const c of columns) if (relations.some(r => r.columns?.some(x => key(x) === key(c)))) { hidden.add(key(c)); merged.add(key(c)); }
        relations.push({ name, columns, rowid, hidden }); want = false; natural = false;
      }
    }
    const projection = returning >= 0 ? returning + 1 : select >= 0 ? select + 1 : -1;
    if (projection < 0) return;
    let pstart = projection; if (["distinct", "all"].includes(word(ts[pstart]))) pstart++;
    let pend = returning >= 0 ? end : from >= 0 ? from : compound;
    for (let i = pstart; i < pend; i++) { if (pairs.has(i)) i = pairs.get(i)!; else if (boundaries.has(word(ts[i])) || ts[i].text === ";") { pend = i; break; } }
    const outputs: string[] = [];
    const outputRelations = returning >= 0 && targetAt >= 0 ? relations.slice(0, 1) : relations;
    const references = (s: number, e: number) => {
      for (let i = s; i < e; i++) {
        if (pairs.has(i) && children.has(i)) { i = pairs.get(i)!; continue; }
        if (key(identifier(ts[i])) === "rowid") {
          const rs = ts[i - 1]?.text === "." ? relations.filter(r => key(r.name) === key(identifier(ts[i - 2]))) : relations;
          if (rs.length === 1 && rs[0].rowid && rs[0].rowid !== "rowid") edit(ts[i].start, ts[i].end, quote(rs[0].rowid!), "rowid");
          else if (rs.length === 1 && !rs[0].rowid && !rs[0].columns?.some(c => key(c) === "rowid")) fail("派生关系没有显式 rowid 列；SQLite 的视图 rowid 行为受版本与编译选项影响", i);
          continue;
        }
        if (!named(ts[i]) || ts[i + 1]?.text === "(") continue;
        if (ts[i - 1]?.text === ".") {
          const r = relations.find(r => key(r.name) === key(identifier(ts[i - 2])));
          const c = r?.columns?.find(c => key(c) === key(identifier(ts[i])));
          if (c && c !== identifier(ts[i])) edit(ts[i].start, ts[i].end, quote(c), "output-alias");
          else if (c && /[A-Z]/.test(c)) edit(ts[i].start, ts[i].end, quote(c), "output-alias");
        } else {
          const candidates = [...new Set(relations.flatMap(r => r.columns?.filter(c => key(c) === key(identifier(ts[i]))) ?? []))];
          const c = candidates.length === 1 ? candidates[0] : outputs.find(c => key(c) === key(identifier(ts[i])));
          if (c && /[A-Z]/.test(c)) edit(ts[i].start, ts[i].end, quote(c), "output-alias");
        }
      }
    };
    for (const [s, e] of chunks(pstart, pend)) {
      if (e === s + 1 && ts[s].text === "*" || e === s + 3 && ts[s + 1].text === "." && ts[s + 2].text === "*") {
        const selected = e === s + 1 ? outputRelations : outputRelations.filter(r => key(r.name) === key(identifier(ts[s])));
        // MySQL 安装和全文索引的附表没有 SQLite 隐藏列。单表整行读取直接沿用驱动返回的列名。
        if (mysql && !derived && s === pstart && e === pend && selected.length === 1 && selected[0].name && !selected[0].columns) continue;
        if (!selected.length || selected.some(r => !r.columns || !r.name)) { fail("星号来源的列清单未知；需要表、视图或子查询元数据", s); return; }
        const expanded = selected.flatMap(r => r.columns!.filter(c => e !== s + 1 || !r.hidden.has(key(c))).map(c => {
          let output = c, serial = 0;
          if (derived) while (outputs.some(x => key(x) === key(output))) output = `${c}:${++serial}`;
          outputs.push(output);
          return { c: output, text: `${e === s + 1 && merged.has(key(c)) ? quote(c) : `${quote(r.name)}.${quote(c)}`}${output === c ? "" : ` as ${quote(output)}`}` };
        }));
        edit(ts[s].start, ts[e - 1].end, expanded.map(c => c.text).join(", "), "output-star"); continue;
      }
      let a = -1, exprEnd = e;
      for (let i = s; i < e; i++) { if (pairs.has(i)) i = pairs.get(i)!; else if (word(ts[i]) === "as") { a = i + 1; exprEnd = i; } }
      const last = ts[e - 1], previous = ts[e - 2];
      if (a < 0 && e > s + 1 && (named(last) || last.kind === "string" || aliasKeywords.has(word(last))) && last.start > previous.end
        && ![".", "+", "-", "*", "/", "=", "!=", "<>", "<", ">", "<=", ">=", "||", "->", "->>"].includes(previous.text)
        && !["is", "not", "collate", "and", "or", "like", "glob", "in", "then", "else"].includes(word(previous))) { a = e - 1; exprEnd = a; }
      let name: string;
      if (a >= 0) {
        name = last.kind === "string" ? last.text.slice(1, -1).replaceAll("''", "'") : identifier(ts[a]);
        if (ts[a].text !== quote(name)) edit(ts[a].start, ts[a].end, quote(name), "output-alias");
        if (exprEnd === a && ["year", "month", "day", "hour", "minute", "second"].includes(key(name))) rules.add("keyword-alias");
      }
      else {
        let b = s, z = exprEnd;
        while (ts[b]?.text === "(" && pairs.get(b) === z - 1) { b++; z--; }
        const bare = z === b + 1 && columnToken(ts[b]) || z === b + 3 && ts[b + 1].text === "." && columnToken(ts[b + 2]);
        if (bare) {
          const raw = identifier(ts[z - 1]);
          const rs = z === b + 3 ? outputRelations.filter(r => key(r.name) === key(identifier(ts[b]))) : outputRelations;
          name = key(raw) === "rowid" && rs.length === 1 ? rs[0].rowid ?? raw : rs.flatMap(r => r.columns ?? []).find(c => key(c) === key(raw)) ?? raw;
          if (key(raw) === "rowid" && rs.length > 0 || /[A-Z]/.test(name)) edit(ts[exprEnd - 1].end, ts[exprEnd - 1].end, ` as ${quote(name)}`, "output-expression");
        } else { name = sql.slice(ts[s].start, ts[exprEnd - 1].end); edit(ts[exprEnd - 1].end, ts[exprEnd - 1].end, ` as ${quote(name)}`, "output-expression"); }
      }
      references(s, exprEnd);
      if (derived && outputs.some(x => key(x) === key(name))) {
        let unique = name, serial = 0; while (outputs.some(x => key(x) === key(unique))) unique = `${name}:${++serial}`;
        if (a >= 0) edit(ts[a].start, ts[a].end, quote(unique), "output-alias");
        else edit(ts[exprEnd - 1].end, ts[exprEnd - 1].end, ` as ${quote(unique)}`, "output-expression");
        name = unique;
      }
      outputs.push(name);
    }
    references(pend, compound);
    if (compound < end) {
      let next = compound + 1; if (["all", "distinct"].includes(word(ts[next]))) next++;
      const recursiveScope = new Map(ctes);
      for (const [name, cols] of recursiveScope) if (!cols) recursiveScope.set(name, outputs);
      query(next, end, recursiveScope, derived);
    }
    return outputs;
  }
  let columns: string[] | undefined;
  let start = 0;
  for (let i = 0; i <= ts.length; i++) if (i === ts.length || ts[i].text === ";") {
    let qstart = afterExplain(ts, start);
    if (word(ts[start]) === "create" && word(ts[start + 1]) === "view") {
      const as = ts.findIndex((t, n) => n > start && n < i && word(t) === "as"); if (as >= 0) qstart = as + 1;
    }
    if (qstart < i) columns = query(qstart, i, new Map()); start = i + 1;
  }
  const unique = [...new Map(edits.map(e => [`${e.start}:${e.end}`, e])).values()].sort((a, b) => b.start - a.start || b.end - a.end);
  let translated = sql; for (const e of unique) translated = translated.slice(0, e.start) + e.text + translated.slice(e.end);
  return { sql: translated, columns, rules: [...rules], unsupported };
}
