import { tokenize, isCode, word, identifier, type Token } from "../../../core/sql-dialect/lexer.ts";
import { type TableShape, type TranslationContext, type Translation, RULES } from "./rules.ts";

export interface Part extends Token { before: string }
export const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
export const nameSql = (s: string) => `"${s.replaceAll('"', '""')}"`;
export const decode = (p: Part | undefined) => p?.kind === "string" ? p.text.slice(1, -1).replaceAll("''", "'") : undefined;
export function partsOf(tokens: Token[]): { parts: Part[]; tail: string } {
  const parts: Part[] = []; let before = "";
  for (const t of tokens) { if (isCode(t)) { parts.push({ ...t, before }); before = ""; } else before += t.text; }
  return { parts, tail: before };
}
export function closing(p: Part[], start: number): number {
  let depth = 0;
  for (let i = start; i < p.length; i++) { if (p[i].text === "(") depth++; if (p[i].text === ")" && --depth === 0) return i; }
  return -1;
}
export function splitArgs(p: Part[]): Part[][] {
  const args: Part[][] = []; let depth = 0, start = 0;
  for (let i = 0; i < p.length; i++) {
    if (p[i].text === "(") depth++; else if (p[i].text === ")") depth--;
    if (!depth && p[i].text === ",") { args.push(p.slice(start, i)); start = i + 1; }
  }
  if (p.length) args.push(p.slice(start)); return args;
}
export function atomStart(p: Part[], end: number): number {
  if (end < 0) return -1;
  let start = end;
  if (p[end].text === ")") {
    let depth = 1; start--;
    for (; start >= 0; start--) { if (p[start].text === ")") depth++; else if (p[start].text === "(" && --depth === 0) break; }
    if (start < 0) return -1;
    if (word(p[start - 1])) start--;
  }
  while (start >= 2 && p[start - 1].text === ".") start -= 2;
  if (p[start]?.kind === "number" && ["-", "+"].includes(p[start - 1]?.text)
    && (start < 2 || ["(", ",", "=", "!=", "<>", "<", ">", "<=", ">="].includes(p[start - 2].text) || ["select", "when", "then", "else", "where", "and", "or"].includes(word(p[start - 2])))) start--;
  return start;
}
export function atomEnd(p: Part[], start: number): number {
  if (start >= p.length) return -1;
  let end = start;
  if (["-", "+"].includes(p[start].text) && p[start + 1]?.kind === "number") end++;
  else if (p[start].text === "(") end = closing(p, start);
  else if (word(p[start]) && p[start + 1]?.text === "(") end = closing(p, start + 1);
  while (end >= 0 && p[end + 1]?.text === ".") end += 2;
  return end;
}

/** 每条 SQL 的表达式规则共用原始参数、别名和表结构。完成列类型推断后再改写函数调用。 */
export function expressionRules(
  parts: Part[], context: TranslationContext, result: Translation,
  render: (value: Part[]) => string, use: (name: string) => void,
  fail: (code: string, message: string, offset?: number) => void,
) {
  const replace = (p: Part[], start: number, end: number, text: string) => {
    const first = p[start]; p.splice(start, end - start + 1, { ...first, kind: "punctuation", text });
  };
  function isNumeric(p: Part[]): boolean {
    if (p.length === 1 && p[0].kind === "number") return true;
    if (p.length === 2 && ["-", "+"].includes(p[0].text) && p[1].kind === "number") return true;
    if (p.length === 1 && p[0].text.includes("omem_compat.json_numeric(")) return true;
    if (p.length === 1 && p[0].text.trim().startsWith("coalesce(")) {
      const code = partsOf(tokenize(p[0].text).tokens).parts;
      return splitArgs(code.slice(2, -1)).every(isNumeric);
    }
    const column = identifier(p.at(-1));
    const tables = p.length === 3 && p[1].text === "." ? [references.get(identifier(p[0]).toLowerCase())] : refTables;
    const types = tables.flatMap(t => t?.columnTypes?.[column] ? [t.columnTypes[column]] : []);
    return types.length > 0 && types.every(t => ["bigint", "numeric", "double precision"].includes(t));
  }
  /**
   * A json_extract value or a column whose type the translation cannot see as numeric (a CTE or subquery
   * column is often json_extract text): SQLite reads its number at run time, PostgreSQL needs one.
   */
  function dynamicOperand(p: Part[]): boolean {
    if (p.length === 1 && p[0].kind === "punctuation" && p[0].text.trim().startsWith("omem_compat.json_extract(")) return true;
    const column = p.length === 1 && ["identifier", "quoted"].includes(p[0].kind) || p.length === 3 && p[1].text === "." && ["identifier", "quoted"].includes(p[2].kind);
    return column && !isNumeric(p) && !booleanAliases.has(identifier(p.at(-1)).toLowerCase());
  }
  const numericJson = (sql: string) => {
    if (sql.trim().startsWith("omem_compat.json_extract(")) { use("json-numeric"); return sql.replace("omem_compat.json_extract(", "omem_compat.json_numeric("); }
    return sql;
  };
  // JSON built or changed here returns SQLite's minified text; nested JSON functions take the jsonb back unwrapped.
  const MINIFY = "omem_compat.json_minify(", JSON_TEXT = "omem_compat.json(";
  const jsonText = (jsonb: string) => `${MINIFY}${jsonb})`;
  // SQLite's one-argument json keeps the member order as text; inside another JSON function it is the jsonb of x.
  const jsonbOf = (sql: string): string | undefined => {
    const text = sql.trim(), prefix = [MINIFY, JSON_TEXT].find(p => text.startsWith(p));
    if (!prefix || !text.endsWith(")")) return;
    let depth = 0;
    for (const t of tokenize(text).tokens.filter(isCode)) {
      if (t.text === "(") depth++;
      else if (t.text === ")" && --depth === 0) {
        if (t.end !== text.length) return;
        const inner = text.slice(prefix.length, -1);
        return prefix === MINIFY ? inner : `(${inner})::jsonb`;
      }
    }
  };
  const jsonParameters = new Map<number, number>();
  const jsonValue = (arg: Part[]) => {
    const sql = render(arg);
    if (arg.length === 1 && arg[0].kind === "parameter") {
      use("json-parameter"); const original = result.parameters.find(p => `$${p.postgres}` === arg[0].text)!;
      let slot = jsonParameters.get(original.postgres);
      if (!slot) { slot = result.parameters.length + 1; jsonParameters.set(original.postgres, slot); result.parameters.push({ ...original, postgres: slot, encoding: "json" }); }
      return `(${arg[0].before}$${slot})::jsonb`;
    }
    let value = arg.length === 1 && (arg[0].kind === "string" || word(arg[0]) === "null") ? `(${sql})::text` : sql;
    if (value !== sql) use("json-parameter");
    value = jsonbOf(value) ?? value;
    if (value.trim().startsWith("omem_compat.json_extract(")) value = value.replace("omem_compat.json_extract(", "omem_compat.json_value(");
    return `coalesce(to_jsonb(${value}),'null'::jsonb)`;
  };
  const booleanAliases = new Set<string>();
  for (let i = 0; i < parts.length; i++) if (word(parts[i]) === "exists" && parts[i + 1]?.text === "(") {
    const end = closing(parts, i + 1), alias = word(parts[end + 1]) === "as" ? parts[end + 2] : parts[end + 1];
    if (alias && ["identifier", "quoted"].includes(alias.kind) && [",", "from"].includes(word(parts[word(parts[end + 1]) === "as" ? end + 3 : end + 2]) || parts[word(parts[end + 1]) === "as" ? end + 3 : end + 2]?.text)) booleanAliases.add(identifier(alias).toLowerCase());
  }
  const booleanExpression = (sql: string): boolean => {
    if (sql.trim().endsWith("::integer")) return false;
    if (sql.trim().startsWith("omem_compat.json_compare(")) return true;
    const code = tokenize(sql).tokens.filter(isCode);
    while (code[0]?.text === "(" && code.at(-1)?.text === ")") {
      let d = 0, end = -1;
      for (let n = 0; n < code.length; n++) { if (code[n].text === "(") d++; else if (code[n].text === ")" && --d === 0) { end = n; break; } }
      if (end !== code.length - 1) break; code.shift(); code.pop();
    }
    if (word(code[0]) === "exists" || code.length === 1 && booleanAliases.has(identifier(code[0]).toLowerCase())) return true;
    if (['select','case'].includes(word(code[0]))) return false;
    let depth = 0;
    return code.some(t => { if (t.text === "(") depth++; else if (t.text === ")") depth--; return !depth && (["in", "is", "like", "glob", "and", "or", "between"].includes(word(t)) || ["=", "!=", "<>", "<", ">", "<=", ">="].includes(t.text)); });
  };
  function functions(p: Part[]): Part[] {
    for (let i = 0; i < p.length; i++) {
      const name = word(p[i]);
      if (!name || p[i + 1]?.text !== "(" || p[i - 1]?.text === ".") continue;
      const end = closing(p, i + 1);
      if (end < 0) { fail("unbalanced-parentheses", "函数括号未闭合", p[i].start); continue; }
      const raw = p.slice(i + 2, end), args = splitArgs(raw).map(a => functions(a));
      let commaDepth = 0; const commas = raw.filter(t => { if (t.text === "(") commaDepth++; else if (t.text === ")") commaDepth--; return !commaDepth && t.text === ","; });
      const a = args.map(render);
      const comments = p[i + 1].before + p[end].before + commas.map(t => t.before).join("");
      let out: string | undefined;
      const arity = (...counts: number[]) => { if (counts.includes(a.length)) return true; fail("function-arity", `${name} 的参数个数未覆盖：${a.length}`); return false; };
      if (["min", "max"].includes(name) && a.length >= 2) { use("scalar-minmax"); out = `(case when array_position(array[${a.join(",")}],null) is not null then null else ${name === "max" ? "greatest" : "least"}(${a.join(",")}) end)`; }
      else if (["sum", "min", "max"].includes(name) && a.length === 1 && booleanExpression(a[0])) { use("boolean-arithmetic"); out = `${name}((${a[0]})::integer)`; }
      else if (["sum", "avg"].includes(name) && a.length === 1 && dynamicOperand(args[0])) { use("aggregate-numeric"); out = name === "avg" ? `(avg(omem_compat.num(${a[0]})))::double precision` : `sum(omem_compat.num(${a[0]}))`; }
      else if (name === "round" && a.length === 2) { use("round-digits"); out = `(round((omem_compat.num(${a[0]}))::numeric,${a[1]}))::double precision`; }
      else if (name === "substr" && args[1]?.[0]?.text === "-") { use("substr-negative"); if (arity(2, 3)) out = `omem_compat.substr(${a.join(",")})`; }
      else if (name === "char") { use("char"); if (arity(1)) out = `chr(${a[0]})`; }
      else if (name === "ifnull") { use(name); if (arity(2)) out = `coalesce(${a.join(",")})`; }
      else if (["typeof", "miss_knowledge_query", "instr", "json_extract", "json_each", "json_type", "json_valid", "json_array_length"].includes(name)) {
        use(name);
        const counts = name === "instr" || name === "json_extract" ? [2] : ["json_type", "json_each", "json_array_length"].includes(name) ? [1, 2] : [1];
        if (arity(...counts)) {
          if (name === "instr" && args[0].length === 1 && args[0][0].text.endsWith("::jsonb")) a[0] = `(${a[0]})::text`;
          out = `omem_compat.${name}(${a.join(",")})`;
        }
      } else if (name === "group_concat") {
        use("group-concat"); if (arity(1, 2)) {
          const distinct = word(args[0][0]) === "distinct";
          const value = render(distinct ? args[0].slice(1) : args[0]);
          out = `string_agg(${distinct ? "distinct " : ""}(${value})::text,${a[1] ?? "','"})`;
        }
      } else if (["json_object", "json_array"].includes(name)) {
        use(name); if (name === "json_object" && a.length % 2) fail("json-object-arity", "json_object 需要键值成对");
        const values = args.map((arg, n) => name === "json_object" && n % 2 === 0 ? (arg.length === 1 && arg[0].kind === "parameter" ? `(${a[n]})::text` : a[n]) : jsonValue(arg));
        out = jsonText(`jsonb_build_${name === "json_object" ? "object" : "array"}(${values.join(",")})`);
      } else if (["json_group_array", "json_group_object"].includes(name)) {
        use(name); if (arity(name === "json_group_array" ? 1 : 2)) {
          const distinct = word(args[0][0]) === "distinct";
          let order = "";
          const last = args.at(-1)!; let depth = 0;
          const orderAt = last.findIndex((t, n) => { if (t.text === "(") depth++; else if (t.text === ")") depth--; return !depth && word(t) === "order" && word(last[n + 1]) === "by"; });
          if (orderAt >= 0) { order = render(last.slice(orderAt)); args[args.length - 1] = last.slice(0, orderAt); }
          const values = args.map((arg, n) => {
            const value = distinct && n === 0 ? arg.slice(1) : arg;
            return name === "json_group_object" && n === 0 ? `(${render(value)})::text` : jsonValue(value);
          });
          const aggregate = `coalesce(jsonb_${name === "json_group_array" ? "agg" : "object_agg"}(${values.join(",")}${order}), '${name === "json_group_array" ? "[]" : "{}"}'::jsonb)`;
          out = jsonText(distinct ? `omem_compat.json_distinct_array(${aggregate})` : aggregate);
        }
      } else if (name === "json") { use(name); if (arity(1)) out = jsonbOf(a[0]) !== undefined && a[0].trim().startsWith(MINIFY) ? a[0] : `${JSON_TEXT}${a[0]})`; }
      else if (["json_set", "json_insert", "json_remove"].includes(name)) {
        use(name); let value = jsonbOf(a[0]) ?? `(${a[0]})::jsonb`;
        if (a.length < 2 || name !== "json_remove" && a.length % 2 !== 1) fail("json-mutation-arity", `${name} 的路径和值数量不匹配`);
        for (let n = 1; n < a.length; n += name === "json_remove" ? 1 : 2) {
          value = `omem_compat.json_mutate(${value},(${a[n]})::text,${name === "json_remove" ? "'null'::jsonb" : jsonValue(args[n + 1])},'${name.slice(5)}')`;
        }
        out = jsonText(value);
      } else if (name === "json_patch") { use(name); if (arity(2)) out = jsonText(`omem_compat.json_patch(${a.map(v => jsonbOf(v) ?? `(${v})::jsonb`).join(",")})`); }
      else if (["strftime", "julianday", "unixepoch", "datetime", "date"].includes(name)) {
        use(name); const offset = name === "strftime" ? 1 : 0;
        const input = args[offset], dateValue = decode(input?.[0]);
        let time = !input || dateValue === "now" ? "current_timestamp" : `omem_compat.time_input((${a[offset]})::text)`;
        for (let n = offset + 1; n < args.length; n++) {
          const mod = args[n].length === 1 ? decode(args[n][0]) : undefined;
          if (mod === "unixepoch" && n === offset + 1) time = `to_timestamp((${a[offset]})::double precision)`;
          else if (mod && /^[+-]?\d+(?:\.\d+)? (?:days?|hours?|minutes?|seconds?|months?|years?)$/.test(mod)) time = `(${time} + interval ${lit(mod)})`;
          else if (!mod) time = `(${time} + (${a[n]})::interval)`;
          else fail("time-modifier", `${name} 的时间修饰符尚未覆盖：${mod}`);
        }
        if (name === "julianday") out = `((round(extract(epoch from ${time}) * 1000) + 210866760000000)::double precision / 86400000.0)`;
        else if (name === "unixepoch") out = `floor(extract(epoch from ${time}))::bigint`;
        else if (name === "datetime" || name === "date") out = `to_char(${time} at time zone 'UTC', '${name === "date" ? "YYYY-MM-DD" : "YYYY-MM-DD HH24:MI:SS"}')`;
        else {
          const fmt = args[0]?.length === 1 ? decode(args[0][0]) : undefined;
          if (fmt === "%s") out = `floor(extract(epoch from ${time}))::bigint::text`;
          else if (fmt) {
            const formats: Record<string, string> = { "%Y": "YYYY", "%m": "MM", "%d": "DD", "%H": "HH24", "%M": "MI", "%S": "SS", "%f": "SS.MS", "%F": "YYYY-MM-DD", "%T": "HH24:MI:SS" };
            // Literal text goes in to_char quotes when it has letters: "DDTHH24" would read TH as an ordinal suffix.
            let format = "", literal = "", good = true;
            const flush = () => { format += /[\p{L}"\\]/u.test(literal) ? `"${literal.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : literal; literal = ""; };
            for (let j = 0; j < fmt.length; j++) {
              if (fmt[j] !== "%") { literal += fmt[j]; continue; }
              const key = fmt.slice(j, j + 2); j++;
              if (key === "%%") literal += "%"; else if (formats[key]) { flush(); format += formats[key]; } else good = false;
            }
            flush();
            if (good) out = `to_char(${time} at time zone 'UTC',${lit(format)})`; else fail("time-format", "strftime 格式尚未覆盖");
          } else fail("time-format", "strftime 需要静态格式");
        }
      } else {
        if (name === "coalesce") {
          use("coalesce-types");
          // A numeric branch (a literal or a numeric column) gives every branch the same type.
          if (args.some(arg => isNumeric(arg))) {
            out = `coalesce(${a.map(value => booleanExpression(value) ? `(${value})::integer` : numericJson(value)).join(",")})`;
          }
        }
        if (out !== undefined) { replace(p, i, end, out); continue; }
        const inner = args.flatMap((arg, n) => n < args.length - 1 ? [...arg, commas[n]] : arg);
        p.splice(i + 2, end - i - 2, ...inner);
        i += inner.length + 2;
        continue;
      }
      if (out !== undefined) { replace(p, i, end, out + (RULES.some(r => r.name === name) || name === "group_concat" ? comments : "")); }

    }
    // Infix rules run after function children have become atoms.
    for (let i = 0; i < p.length; i++) {
      if (["=", "!=", "<>", "<", ">", "<=", ">=", "+", "-", "*", "/"].includes(p[i].text)) {
        const operator = p[i];
        const left = atomStart(p, i - 1), right = atomEnd(p, i + 1);
        if (left >= 0 && right >= 0) {
          const lhs = render(p.slice(left, i)), rhs = render(p.slice(i + 1, right + 1));
          if (['+','-','*','/'].includes(operator.text) && lhs.trim().startsWith('omem_compat.json_extract(') && rhs.trim().startsWith('omem_compat.json_extract(')) {
            replace(p,left,right,`${numericJson(lhs)} ${operator.text} ${numericJson(rhs)}`); i=left; continue;
          }
          if (["=", "!=", "<>", "<", ">", "<=", ">="].includes(operator.text)) {
            const jsonLeft = lhs.trim().startsWith("omem_compat.json_extract(") && isNumeric(p.slice(i + 1, right + 1));
            const jsonRight = rhs.trim().startsWith("omem_compat.json_extract(") && isNumeric(p.slice(left, i));
            if (jsonLeft || jsonRight) {
              use("json-numeric");
              const json = (jsonLeft ? lhs : rhs).trim(), value = jsonLeft ? rhs : lhs;
              const inverse: Record<string, string> = { "<": ">", ">": "<", "<=": ">=", ">=": "<=" };
              const op = jsonLeft ? operator.text : inverse[operator.text] ?? operator.text;
              replace(p, left, right, `omem_compat.json_compare(${json.slice("omem_compat.json_extract(".length, -1)},${value},${lit(op)})`); i = left; continue;
            }
          }
          if (p[i + 1]?.kind === "number" || isNumeric(p.slice(i + 1, right + 1))) {
            const changed = numericJson(lhs); if (changed !== lhs) replace(p, left, i - 1, changed.slice(p[left].before.length));
          }
          // Indexes may have shifted after replacing a qualified left operand.
          const op = p.findIndex((part, n) => n >= left && part === operator);
          if (op >= 0 && (p[op - 1]?.kind === "number" || isNumeric(p.slice(atomStart(p, op - 1), op)))) {
            const end = atomEnd(p, op + 1), value = render(p.slice(op + 1, end + 1)), changed = numericJson(value);
            if (changed !== value) replace(p, op + 1, end, changed.slice(p[op + 1].before.length));
          }
          i = op;
        }
      }
      if (p[i]?.text === "+") {
        const end = atomEnd(p, i + 1);
        if (end >= 0 && booleanExpression(render(p.slice(i + 1, end + 1)))) {
          use("boolean-arithmetic"); replace(p, i + 1, end, `(${render(p.slice(i + 1, end + 1)).trim()})::integer`);
        }
      }
      if (["->", "->>"].includes(p[i].text)) {
        use("json-arrow"); const start = atomStart(p, i - 1), end = atomEnd(p, i + 1);
        if (start < 0 || end < 0) { fail("json-arrow-expression", "JSON 箭头操作数未覆盖"); continue; }
        const left = render(p.slice(start, i)).slice(p[start].before.length), right = render(p.slice(i + 1, end + 1)), key = decode(p[i + 1]);
        let path: string;
        if (key !== undefined) path = lit(key.startsWith("$") ? key : `$.${key}`);
        else if (p[i + 1].kind === "number") path = lit(`$[${p[i + 1].text}]`);
        else { fail("json-arrow-path", "JSON 箭头的动态路径尚未覆盖"); path = right; }
        const value = `(${left})::jsonb #> omem_compat.json_path(${path})`;
        replace(p, start, end, p[i].text === "->>" ? `omem_compat.json_extract(${left},${path})${p[i].before}${p[i + 1].before}` : `(${value})::text${p[i].before}${p[i + 1].before}`); i = start;
      } else if (word(p[i]) === "glob") {
        use("glob"); const neg = word(p[i - 1]) === "not", leftEnd = i - (neg ? 2 : 1);
        const start = atomStart(p, leftEnd), end = atomEnd(p, i + 1);
        if (start < 0 || end < 0) { fail("glob-expression", "GLOB 操作数形状未覆盖"); continue; }
        const left = render(p.slice(start, leftEnd + 1)).slice(p[start].before.length), right = render(p.slice(i + 1, end + 1));
        replace(p, start, end, `${neg ? "not " : ""}omem_compat.glob(${right},${left})${p[i].before}${neg ? p[i - 1].before : ""}`); i = start;
      } else if (word(p[i]) === "collate" && word(p[i + 1]) === "nocase") {
        use("nocase"); const start = atomStart(p, i - 1);
        if (start < 0) fail("collation-expression", "NOCASE 操作数形状未覆盖");
        else { const value = render(p.slice(start, i)).slice(p[start].before.length); replace(p, start, i + 1, `lower(${value} collate "C")${p[i].before}${p[i + 1].before}`); i = start; }
      } else if (word(p[i]) === "indexed" && word(p[i + 1]) === "by" && p[i + 2]) {
        use("indexed-by"); replace(p, i, i + 2, p[i + 1].before + p[i + 2].before);
      } else if (word(p[i]) === "is") {
        const neg = word(p[i + 1]) === "not", rhs = p[i + (neg ? 2 : 1)];
        if (rhs?.kind === "number" && p[i - 1]?.text.startsWith("omem_compat.json_extract(")) {
          use("json-numeric-is"); p[i - 1].text = p[i - 1].text.replace("omem_compat.json_extract(", "omem_compat.json_numeric(");
        }
        if (rhs && (["parameter", "string", "number"].includes(rhs.kind) || rhs.text === '(' && word(p[i + (neg ? 3 : 2)]) === 'select')) { use(rhs.kind === "parameter" ? "is-parameter" : "is-value"); p[i].text = neg ? "is distinct from" : "is not distinct from"; if (neg) p[i + 1].text = ""; }
        if (word(rhs) === "null" && p[i - 1]?.kind === "parameter") { use("parameter-null"); replace(p, i - 1, i - 1, `(${p[i - 1].text})::text`); }
      } else if (word(p[i]) === "limit" && p[i + 1]?.text === "-" && p[i + 2]?.text === "1") {
        use("limit-negative"); replace(p, i + 1, i + 2, `all${p[i + 2].before}`);
      }
    }
    // BETWEEN's AND is not a boolean boundary, even with a complex lower bound.
    const betweenConjunctions = new Set<number>(), betweenDepths = new Set<number>();
    let conditionDepth = 0;
    for (let i = 0; i < p.length; i++) {
      if (p[i].text === "(") conditionDepth++;
      else if (p[i].text === ")") conditionDepth--;
      else if (word(p[i]) === "between") betweenDepths.add(conditionDepth);
      else if (word(p[i]) === "and" && betweenDepths.delete(conditionDepth)) betweenConjunctions.add(i);
    }
    // `case x when v` compares x with v: that WHEN starts no condition. Finds the CASE the WHEN belongs to.
    const simpleWhen = (n: number) => {
      let depth = 0, ends = 0;
      for (let k = n - 1; k >= 0; k--) {
        if (p[k].text === ")") depth++;
        else if (p[k].text === "(") { if (!depth) return false; depth--; }
        else if (!depth && word(p[k]) === "end") ends++;
        else if (!depth && word(p[k]) === "case") { if (ends) ends--; else return word(p[k + 1]) !== "when"; }
      }
      return false;
    };
    // A literal is a predicate only between condition boundaries, never in SELECT or BETWEEN.
    for (let i = 0; i < p.length; i++) {
      const numeric = p[i].kind === 'number' || p[i].kind === 'punctuation' && /^(?:omem_compat\.json_valid\(|coalesce\(.*(?:json_numeric\(|::integer))/s.test(p[i].text.trim());
      // json_extract gives text; as a condition SQLite takes the truth of its value (a JSON true is 1).
      const json = p[i].kind === "punctuation" && p[i].text.trim().startsWith("omem_compat.json_extract(");
      if (!numeric && !json) continue;
      let nested=0,inFunction=false;
      for(let n=i-1;n>=0;n--) {
        if(p[n].text===')')nested++;
        else if(p[n].text==='(') {
          if(nested){nested--;continue;}
          const before=word(p[n-1]);
          if(before&&!['select','where','having','on','when','and','or','not','exists','as','in'].includes(before)){inFunction=true;break;}
          if(before)break;
        }
        // A condition keyword inside a function's parentheses starts a condition of its own: json(case when … end).
        else if(!nested&&['where','having','on','when','and','or','not'].includes(word(p[n])))break;
      }
      if(inFunction)continue;
      let left = i - 1, right = i + 1;
      while (p[left]?.text === "(") left--;
      while (p[right]?.text === ")") right++;
      if ((["where", "having", "on", "when", "and", "or", "not"].includes(word(p[left])) || ['and','or'].includes(word(p[right])) && !betweenConjunctions.has(right) && (!p[left] || ['(', ','].includes(p[left].text) || word(p[left])==='select'))
        && (!p[right] || ["and", "or", "then", "group", "order", "limit", "union", "returning"].includes(word(p[right])) || p[right].text === ";")
        && !betweenConjunctions.has(left) && !(word(p[left]) === "when" && simpleWhen(left))) {
        if (json) { use("boolean-context"); replace(p, i, i, `omem_compat.truth(${p[i].text})`); continue; }
        use("integer-predicate"); replace(p, i, i, `(${p[i].text} <> 0)`);
      }
    }
    return p;
  }
  // Hazard markers do not try to force dynamic SQLite expressions to compile.
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].text === "/") use("division");
    if (parts[i].text === "||") use("concat");
    if (parts[i].text === "+" && parts[i + 1]?.text === "(" || word(parts[i]) === "sum" && parts[i + 1]?.text === "(" && parts.slice(i + 2, closing(parts, i + 1)).some(t => ["in", "is", "like"].includes(word(t)) || ["=", "!=", "<", ">"].includes(t.text))) use("boolean-arithmetic");
    if (word(parts[i]) === "rowid" && word(parts[i - 1]) !== "without") use("rowid");
  }
  const references = new Map<string, TableShape>();
  for (let i=0;i<parts.length;i++) if(word(parts[i])==='cast'&&parts[i+1]?.text==='(') {
    const end=closing(parts,i+1);
    if(word(parts[end-2])==='as'&&word(parts[end-1])==='integer'){parts[end-1].text='bigint';use('cast-integer');}
  }
  for (let i = 0; i < parts.length; i++) {
    const table = context.tables?.find(t => t.name.toLowerCase() === identifier(parts[i]).toLowerCase());
    // CREATE INDEX … ON t: its expressions and conditions are about t.
    if (table && (["from", "join", "into", "update"].includes(word(parts[i - 1])) || word(parts[i - 1]) === "on" && word(parts[0]) === "create" && parts.slice(0, i).some(t => word(t) === "index"))) {
      references.set(table.name.toLowerCase(), table);
      const alias = word(parts[i + 1]) === "as" ? parts[i + 2] : parts[i + 1];
      if (alias && ["identifier", "quoted"].includes(alias.kind)) references.set(identifier(alias).toLowerCase(), table);
    }
  }
  const refTables = [...new Set(references.values())];
  return { replace, isNumeric, references, refTables, functions, MINIFY, jsonbOf, booleanExpression };
}
