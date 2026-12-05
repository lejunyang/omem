import { tokenize, isCode, word, identifier, type Token } from "./lexer.ts";
export { tokenize } from "./lexer.ts";
export type Dialect = "postgres" | "mysql";
export interface TableShape { name: string; columns: string[]; primaryKey: string[]; uniqueKeys: string[][]; rowid?: string; indexes?: Array<{ unique: number; partial: number; columns: Array<{ name: string | null }> }> }
export interface TranslationContext { tables?: TableShape[] }
export interface Parameter { postgres: number; sqlite: number; name?: string }
export interface Rule { name: string; match: string; rewrite: string; semantic?: string }
export interface Translation { sql: string; parameters: Parameter[]; rules: string[]; warnings: Array<{ rule: string; message: string }>; unsupported: Array<{ code: string; message: string; offset?: number }> }
export const RULES: readonly Rule[] = [
  { name: "parameters", match: "? / ?N / :name / @name / $name", rewrite: "$N，按 SQLite 槽位映射为连续位置" },
  { name: "insert-ignore", match: "insert or ignore", rewrite: "insert … on conflict do nothing", semantic: "SQLite 还忽略 NOT NULL/CHECK 违规；PostgreSQL 只忽略唯一冲突" },
  { name: "insert-replace", match: "insert or replace", rewrite: "依元数据生成 on conflict … do update", semantic: "SQLite 删除后重插；更新的外键、触发器、rowid 和省略列默认值要回归" },
  { name: "on-conflict", match: "on conflict", rewrite: "保留标准语法；无目标的 DO UPDATE 拒绝" },
  { name: "conflict-qualify", match: "DO UPDATE 中未限定的旧列", rewrite: "用目标表限定 RHS 列名" },
  { name: "is-value", match: "is [not] 数值/字符串", rewrite: "is [not] distinct from 值", semantic: "SQLite 的动态比较与 PostgreSQL 固定类型需回归" },
  { name: "json-numeric-is", match: "json_extract IS [NOT] 数值", rewrite: "json_numeric IS [NOT] DISTINCT FROM 数值", semantic: "JSON 数字和布尔按数值比较；字符串和 JSON null 不等于数字" },
  { name: "scalar-minmax", match: "min/max 两个以上参数", rewrite: "least/greatest", semantic: "SQLite 任一 NULL 返回 NULL；PostgreSQL 忽略 NULL，接入前必须恢复 NULL 传播" },
  { name: "char", match: "char(n)", rewrite: "chr(n)", semantic: "Unicode 编码范围和非法码点需回归" },
  { name: "cross-join-on", match: "CROSS JOIN … ON", rewrite: "JOIN … ON", semantic: "结果同内连接，SQLite CROSS JOIN 固定的优化顺序不保留" },
  { name: "ifnull", match: "ifnull(a,b)", rewrite: "coalesce(a,b)", semantic: "PostgreSQL 要求两个分支具有共同类型" },
  { name: "instr", match: "instr(a,b)", rewrite: "omem_compat.instr(a,b)", semantic: "首版只支持 text；BLOB 和动态数字转换需回归" },
  { name: "group-concat", match: "group_concat(x[,sep])", rewrite: "string_agg(x::text, sep)", semantic: "无 ORDER BY 时顺序未约定，SQLite 动态转换和 DISTINCT 需核对" },
  { name: "glob", match: "a [not] glob b", rewrite: "[not] omem_compat.glob(b,a)", semantic: "text 匹配；数字转换、方括号和 Unicode 行为需回归" },
  { name: "nocase", match: "x collate nocase", rewrite: "lower(x collate \"C\")", semantic: "SQLite NOCASE 只折叠 ASCII；需核对排序、索引与 Unicode" },
  { name: "indexed-by", match: "indexed by name", rewrite: "移除 SQLite 索引提示" },
  { name: "is-parameter", match: "is [not] 参数", rewrite: "is [not] distinct from 参数" },
  ...["strftime", "julianday", "unixepoch", "datetime", "date"].map(name => ({ name, match: `${name}(…)`, rewrite: "PostgreSQL 时间表达式；只支持列值、now 和已知字面量修饰符", semantic: "UTC、精度、非法日期及数字时间输入要回归" })),
  ...["json_extract", "json_each", "json_type", "json_valid", "json_array_length"].map(name => ({ name, match: `${name}(…)`, rewrite: `omem_compat.${name}(…)`, semantic: "JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归" })),
  ...["json_set", "json_remove", "json_patch", "json_insert", "json_object", "json_array", "json_group_array", "json_group_object", "json"].map(name => ({ name, match: `${name}(…)`, rewrite: "jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回", semantic: "JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归" })),
  { name: "json-arrow", match: "x -> / ->> key/path", rewrite: "jsonb 路径操作", semantic: "text 转 jsonb，JSON 标量的动态类型和路径要回归" },
  { name: "rowid", match: "隐含 rowid", rewrite: "普通表补同名 identity 列；整数主键别名由翻译层改写", semantic: "现有游标需迁入原 rowid；删除重插与整数主键别名要回归" },
  { name: "limit-negative", match: "limit -1", rewrite: "limit all" },
  { name: "boolean-arithmetic", match: "布尔表达式参与 + / SUM", rewrite: "保留，交给 PostgreSQL 诊断", semantic: "SQLite 布尔值是整数，PostgreSQL 是 boolean" },
  { name: "division", match: "a / b", rewrite: "保留", semantic: "SQLite 按运行时类型选择整数除法；PostgreSQL 按列类型" },
  { name: "concat", match: "a || b", rewrite: "保留", semantic: "动态转换、二进制和 JSONB 的拼接语义需回归" },
  { name: "coalesce-types", match: "coalesce", rewrite: "保留", semantic: "动态类型分支需具有共同类型；空字符串仍与 NULL 不同" },
];
interface Part extends Token { before: string }
const render = (parts: Part[]) => parts.map(p => p.before + p.text).join("");
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;
const nameSql = (s: string) => `"${s.replaceAll('"', '""')}"`;
const decode = (p: Part | undefined) => p?.kind === "string" ? p.text.slice(1, -1).replaceAll("''", "'") : undefined;
function partsOf(tokens: Token[]): { parts: Part[]; tail: string } {
  const parts: Part[] = []; let before = "";
  for (const t of tokens) { if (isCode(t)) { parts.push({ ...t, before }); before = ""; } else before += t.text; }
  return { parts, tail: before };
}
function closing(p: Part[], start: number): number {
  let depth = 0;
  for (let i = start; i < p.length; i++) { if (p[i].text === "(") depth++; if (p[i].text === ")" && --depth === 0) return i; }
  return -1;
}
function splitArgs(p: Part[]): Part[][] {
  const args: Part[][] = []; let depth = 0, start = 0;
  for (let i = 0; i < p.length; i++) {
    if (p[i].text === "(") depth++; else if (p[i].text === ")") depth--;
    if (!depth && p[i].text === ",") { args.push(p.slice(start, i)); start = i + 1; }
  }
  if (p.length) args.push(p.slice(start)); return args;
}
function atomStart(p: Part[], end: number): number {
  if (end < 0) return -1;
  let start = end;
  if (p[end].text === ")") {
    let depth = 1; start--;
    for (; start >= 0; start--) { if (p[start].text === ")") depth++; else if (p[start].text === "(" && --depth === 0) break; }
    if (start < 0) return -1;
    if (word(p[start - 1])) start--;
  }
  while (start >= 2 && p[start - 1].text === ".") start -= 2;
  return start;
}
function atomEnd(p: Part[], start: number): number {
  if (start >= p.length) return -1;
  let end = start;
  if (p[start].text === "(") end = closing(p, start);
  else if (word(p[start]) && p[start + 1]?.text === "(") end = closing(p, start + 1);
  while (end >= 0 && p[end + 1]?.text === ".") end += 2;
  return end;
}

/** Pure translation; unsupported syntax is data, never an exception. */
export function translate(sql: string, dialect: Dialect, context: TranslationContext = {}): Translation {
  const lex = tokenize(sql);
  const result: Translation = { sql, parameters: [], rules: [], warnings: [], unsupported: [...lex.issues] };
  const use = (name: string) => {
    if (!result.rules.includes(name)) result.rules.push(name);
    const rule = RULES.find(r => r.name === name);
    if (rule?.semantic && !result.warnings.some(w => w.rule === name)) result.warnings.push({ rule: name, message: rule.semantic });
  };
  const fail = (code: string, message: string, offset?: number) => { if (!result.unsupported.some(e => e.code === code)) result.unsupported.push({ code, message, offset }); };
  if (dialect !== "postgres") { fail("dialect-not-implemented", "MySQL 方言预留，尚未实现"); return result; }
  if (lex.issues.length) return result;
  const { parts, tail } = partsOf(lex.tokens);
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
  const replace = (p: Part[], start: number, end: number, text: string) => {
    const first = p[start]; p.splice(start, end - start + 1, { ...first, kind: "punctuation", text });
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
      if (["min", "max"].includes(name) && a.length >= 2) { use("scalar-minmax"); out = `${name === "max" ? "greatest" : "least"}(${a.join(",")})`; }
      else if (name === "char") { use("char"); if (arity(1)) out = `chr(${a[0]})`; }
      else if (name === "ifnull") { use(name); if (arity(2)) out = `coalesce(${a.join(",")})`; }
      else if (["instr", "json_extract", "json_each", "json_type", "json_valid", "json_array_length"].includes(name)) {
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
        out = `jsonb_build_${name === "json_object" ? "object" : "array"}(${a.join(",")})::text`;
      } else if (["json_group_array", "json_group_object"].includes(name)) {
        use(name); if (arity(name === "json_group_array" ? 1 : 2)) out = `jsonb_${name === "json_group_array" ? "agg" : "object_agg"}(${a.join(",")})::text`;
      } else if (name === "json") { use(name); if (arity(1)) out = `(${a[0]})::jsonb`; }
      else if (["json_set", "json_insert", "json_remove"].includes(name)) {
        use(name); let value = `(${a[0]})::jsonb`;
        if (a.length < 2 || name !== "json_remove" && a.length % 2 !== 1) fail("json-mutation-arity", `${name} 的路径和值数量不匹配`);
        for (let n = 1; n < a.length; n += name === "json_remove" ? 1 : 2) {
          const path = decode(args[n][0]);
          if (args[n].length !== 1 || path === undefined || !/^\$(?:\.[\w-]+|\[\d+\])+$/.test(path)) { fail("json-path", "JSON 写路径只覆盖静态对象键和非负数组下标"); continue; }
          const keys = [...path.matchAll(/\.([\w-]+)|\[(\d+)\]/g)].map(m => lit(m[1] ?? m[2]));
          const pgPath = `array[${keys.join(",")}]::text[]`;
          if (name === "json_remove") value = `(${value} #- ${pgPath})`;
          else if (name === "json_insert") value = `omem_compat.json_insert(${value},${pgPath},to_jsonb(${a[n + 1]}))`;
          else value = `jsonb_set(${value},${pgPath},to_jsonb(${a[n + 1]}),true)`;
        }
        out = `(${value})::text`;
      } else if (name === "json_patch") { use(name); if (arity(2)) out = `omem_compat.json_patch((${a[0]})::jsonb,(${a[1]})::jsonb)::text`; }
      else if (["strftime", "julianday", "unixepoch", "datetime", "date"].includes(name)) {
        use(name); const offset = name === "strftime" ? 1 : 0;
        const input = args[offset], dateValue = decode(input?.[0]);
        let time = !input || dateValue === "now" ? "current_timestamp" : `(${a[offset]})::timestamptz`;
        for (let n = offset + 1; n < args.length; n++) {
          const mod = args[n].length === 1 ? decode(args[n][0]) : undefined;
          if (mod === "unixepoch" && n === offset + 1) time = `to_timestamp((${a[offset]})::double precision)`;
          else if (mod && /^[+-]?\d+(?:\.\d+)? (?:days?|hours?|minutes?|seconds?|months?|years?)$/.test(mod)) time = `(${time} + interval ${lit(mod)})`;
          else fail("time-modifier", `${name} 的时间修饰符尚未覆盖：${mod ?? "动态"}`);
        }
        if (name === "julianday") out = `(extract(epoch from ${time}) / 86400.0 + 2440587.5)`;
        else if (name === "unixepoch") out = `floor(extract(epoch from ${time}))::bigint`;
        else if (name === "datetime" || name === "date") out = `to_char(${time} at time zone 'UTC', '${name === "date" ? "YYYY-MM-DD" : "YYYY-MM-DD HH24:MI:SS"}')`;
        else {
          const fmt = args[0]?.length === 1 ? decode(args[0][0]) : undefined;
          if (fmt === "%s") out = `floor(extract(epoch from ${time}))::bigint::text`;
          else if (fmt) {
            const formats: Record<string, string> = { "%Y": "YYYY", "%m": "MM", "%d": "DD", "%H": "HH24", "%M": "MI", "%S": "SS", "%f": "SS.MS", "%F": "YYYY-MM-DD", "%T": "HH24:MI:SS", "%%": "%" };
            let format = "", good = true;
            for (let j = 0; j < fmt.length; j++) { if (fmt[j] !== "%") format += fmt[j]; else { const key = fmt.slice(j, j + 2); j++; if (formats[key]) format += formats[key]; else good = false; } }
            if (good) out = `to_char(${time} at time zone 'UTC',${lit(format)})`; else fail("time-format", "strftime 格式尚未覆盖");
          } else fail("time-format", "strftime 需要静态格式");
        }
      } else {
        if (name === "coalesce") use("coalesce-types");
        const inner = args.flatMap((arg, n) => n < args.length - 1 ? [...arg, commas[n]] : arg);
        p.splice(i + 2, end - i - 2, ...inner);
        i += inner.length + 2;
        continue;
      }
      if (out !== undefined) { replace(p, i, end, out + (RULES.some(r => r.name === name) || name === "group_concat" ? comments : "")); }

    }
    // Infix rules run after function children have become atoms.
    for (let i = 0; i < p.length; i++) {
      if (["->", "->>"].includes(p[i].text)) {
        use("json-arrow"); const start = atomStart(p, i - 1), end = atomEnd(p, i + 1);
        if (start < 0 || end < 0) { fail("json-arrow-expression", "JSON 箭头操作数未覆盖"); continue; }
        const left = render(p.slice(start, i)).slice(p[start].before.length), right = render(p.slice(i + 1, end + 1)), key = decode(p[i + 1]);
        let path: string;
        if (key !== undefined) path = lit(key.startsWith("$") ? key : `$.${key}`);
        else if (p[i + 1].kind === "number") path = lit(`$[${p[i + 1].text}]`);
        else { fail("json-arrow-path", "JSON 箭头的动态路径尚未覆盖"); path = right; }
        const value = `(${left})::jsonb #> omem_compat.json_path(${path})`;
        replace(p, start, end, p[i].text === "->>" ? `omem_compat.json_extract((${left})::text,${path})${p[i].before}${p[i + 1].before}` : `(${value})::text${p[i].before}${p[i + 1].before}`); i = start;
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
        if (rhs && ["parameter", "string", "number"].includes(rhs.kind)) { use(rhs.kind === "parameter" ? "is-parameter" : "is-value"); p[i].text = neg ? "is distinct from" : "is not distinct from"; if (neg) p[i + 1].text = ""; }
      } else if (word(p[i]) === "limit" && p[i + 1]?.text === "-" && p[i + 2]?.text === "1") {
        use("limit-negative"); replace(p, i + 1, i + 2, `all${p[i + 2].before}`);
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
  for (let i = 0; i < parts.length; i++) {
    const table = context.tables?.find(t => t.name.toLowerCase() === identifier(parts[i]).toLowerCase());
    if (table && ["from", "join", "into", "update"].includes(word(parts[i - 1]))) {
      references.set(table.name.toLowerCase(), table);
      const alias = word(parts[i + 1]) === "as" ? parts[i + 2] : parts[i + 1];
      if (alias?.kind === "identifier") references.set(identifier(alias).toLowerCase(), table);
    }
  }
  const refTables = [...new Set(references.values())];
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
        use("conflict-qualify"); p.text = `${target.text}.${nameSql(column)}`;
      }
    }
  }
  functions(parts);
  for (let i = 0; i < parts.length; i++) if (word(parts[i]) === "cross" && word(parts[i + 1]) === "join") {
    const end = parts.findIndex((t, n) => n > i + 1 && ["where", "join", "group", "order", "union", "limit"].includes(word(t)));
    if (parts.slice(i + 2, end < 0 ? parts.length : end).some(t => word(t) === "on")) { use("cross-join-on"); parts[i].text = ""; }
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
    if (mode === "replace") {
      const tableName = identifier(parts[i + 4]), table = context.tables?.find(t => t.name.toLowerCase() === tableName.toLowerCase());
      const keys = table ? [table.primaryKey, ...table.uniqueKeys].filter(k => k.length) : [];
      const unique = keys.filter((k, n) => keys.findIndex(x => x.join(",") === k.join(",")) === n);
      const colEnd = parts[i + 5]?.text === "(" ? closing(parts, i + 5) : -1;
      if (!table || unique.length !== 1 || colEnd < 0 || table.indexes?.some(index => index.unique && (index.partial || index.columns.some(c => c.name === null)))) fail("replace-key", "REPLACE 需要显式列清单和唯一确定的主键/唯一键");
      else {
        const columns = splitArgs(parts.slice(i + 6, colEnd)).map(a => identifier(a[0]));
        const key = unique[0]; const updates = table.columns.filter(c => !key.includes(c) && c !== "rowid").map(c => `${nameSql(c)}=${columns.includes(c) ? `excluded.${nameSql(c)}` : "default"}`);
        suffix = ` on conflict (${key.map(nameSql).join(",")}) do ${updates.length ? `update set ${updates.join(",")}` : "nothing"}`;
      }
    }
    if (!existing) parts.splice(insertion, 0, { ...parts[i], kind: "punctuation", before: "", text: suffix });
    replace(parts, i + 1, i + 2, parts[i + 2].before);
  }
  for (let i = 0; i < parts.length; i++) if (word(parts[i]) === "on" && word(parts[i + 1]) === "conflict") {
    use("on-conflict"); if (word(parts[i + 2]) === "do" && word(parts[i + 3]) === "update") fail("conflict-target", "PostgreSQL DO UPDATE 必须指定冲突目标");
  }
  const words = lex.tokens.filter(isCode).map(t => word(t));
  if (words.some(w => ["pragma", "attach", "detach", "vacuum", "reindex"].includes(w))) fail("sqlite-administration", "SQLite 文件/目录管理语句不翻译");
  if (words.includes("autoincrement") || words.includes("strict") || words.some((w, i) => w === "without" && words[i + 1] === "rowid")) fail("sqlite-ddl", "历史 SQLite DDL 需由第 3 步正式表结构替代");
  result.sql = render(parts) + tail;
  return result;
}
