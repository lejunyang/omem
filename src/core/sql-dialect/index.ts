import { tokenize, isCode, word, identifier, type Token } from "./lexer.ts";
import baselineColumns from "../../../schema/postgres/columns.json" with { type: "json" };
import { outputShape } from "./shape.ts";
import { recursiveTerms } from './recursive.ts';
import { updateIgnore } from './update-ignore.ts';
export { tokenize } from "./lexer.ts";
export type Dialect = "postgres" | "mysql";
export interface TableShape { name: string; columns: string[]; primaryKey: string[]; uniqueKeys: string[][]; rowid?: string; columnTypes?: Record<string, string>; columnInfo?: Array<{name:string;notnull:number}>; checks?: string[]; indexes?: Array<{ unique: number; partial: number; sql?:string|null; columns: Array<{ name: string | null }> }>;
  /** Events of the SQLite triggers on this table ("insert" / "update" / "delete"); REPLACE picks its translation from them. */
  triggers?: string[];
  /** Foreign keys pointing at this table; REPLACE deletes conflicting rows, so their ON DELETE actions apply. */
  referencedBy?: Array<{ table: string; onDelete: string }>;
  /** JSON columns kept as text (JSON expression indexes still read them as jsonb). */
  jsonText?: string[] }
/** Marks a translated REPLACE: both of its branches count as an insert in the connection's insert history. */
export const REPLACE_MARKER = "/* omem:replace */";
export interface TranslationContext { tables?: TableShape[] }
export interface Parameter { postgres: number; sqlite: number; name?: string; encoding?: "json";
  /** Bound into a value written to a JSON column: the driver takes out the escapes jsonb refuses (`jsonbSafe`). */
  jsonText?: true }
export interface Rule { name: string; match: string; rewrite: string; semantic?: string }
export interface Translation { sql: string; parameters: Parameter[]; rules: string[]; warnings: Array<{ rule: string; message: string }>; unsupported: Array<{ code: string; message: string; offset?: number }> }
export const RULES: readonly Rule[] = [
  { name: "output-star", match: "SELECT * / relation.* / RETURNING *", rewrite: "按 SQLite 基线列清单展开，不含补出的 rowid；未知来源拒绝" },
  { name: "output-expression", match: "未命名输出表达式", rewrite: "用原表达式文本补带引号别名，普通列按默认短列名" },
  { name: "output-alias", match: "输出别名及派生列引用", rewrite: "加双引号，按查询作用域保留大小写" },
  { name: "integer-predicate", match: "条件位置的裸数值常量", rewrite: "显式比较非零；保留 NULL", semantic: "仅处理确定的数值常量，不推断动态标量类型" },
  { name: "boolean-context", match: "条件位置（WHERE/ON/HAVING/搜索式 CASE WHEN/AND/OR/NOT 的操作数）的 json_extract", rewrite: "omem_compat.truth(…)：按 SQLite 真值转 boolean，保留 NULL", semantic: "文本按开头的数字算真假（'1x' 真、'abc' 假），JSON true/false 为 1/0，对象和数组为假" },
  { name: "compound-boolean", match: "UNION/INTERSECT/EXCEPT 同一输出列有的分支是比较、有的是其他值", rewrite: "该列的比较分支转 integer；各分支都是比较的列保持 boolean" },
  { name: "aggregate-numeric", match: "sum/avg 的参数是 json_extract 或看不出数值类型的列（CTE、子查询的列）", rewrite: "omem_compat.num(x)：文本按开头的数字取值，其他文本为 0；数值和布尔原样或转 1/0；avg 结果转 double precision", semantic: "sum 的结果类型随输入：文本输入得 numeric，SQLite 视取值为整数或实数" },
  { name: "round-digits", match: "round(x, n)", rewrite: "(round(omem_compat.num(x)::numeric, n))::double precision", semantic: "PostgreSQL 只有 numeric 版带位数的 round；结果按 SQLite 返回实数" },
  { name: "recursive-terms", match: "多种子/多递归边及递归 LIMIT", rewrite: "种子分组、LATERAL 索引边与有预算的物化入口", semantic: "保留 UNION 去重和节点预算；无排序的预算边界需验证候选集合" },
  { name: "update-ignore", match: "单列参数 UPDATE OR IGNORE", rewrite: "按唯一键、NOT NULL 和 CHECK 筛掉冲突行", semantic: "外键仍报错；条件/表达式唯一索引和多列更新需单独契约" },
  { name: "cast-integer", match: "CAST AS INTEGER", rewrite: "使用 bigint 保留 SQLite 的 64 位整数范围" },
  { name: "typeof", match: "typeof(x)", rewrite: "omem_compat.typeof(x)", semantic: "按 PostgreSQL 列类型返回 SQLite 类型名；JSON 标量已变 text 的边界须核对" },
  { name: "miss_knowledge_query", match: "miss_knowledge_query(x)", rewrite: "omem_compat.miss_knowledge_query(x)", semantic: "Unicode 查询形状规则与应用函数逐项比较" },
  { name: "parameters", match: "? / ?N / :name / @name / $name", rewrite: "$N，按 SQLite 槽位映射为连续位置" },
  { name: "insert-ignore", match: "insert or ignore", rewrite: "insert … on conflict do nothing", semantic: "SQLite 还忽略 NOT NULL/CHECK 违规；PostgreSQL 只忽略唯一冲突" },
  { name: "insert-replace", match: "insert or replace（以及语句开头的 REPLACE）", rewrite: "依基线元数据：只有一个冲突键、表上无插入/更新触发器且无外键引用时 on conflict … do update（省略列取默认值、换新行号）；否则先删冲突行再插入的单条语句", semantic: "NULL 写进有默认值的 NOT NULL 列时 SQLite 改用默认值，PostgreSQL 报非空约束；同一条语句里互相冲突的多行报错" },
  { name: "on-conflict", match: "on conflict", rewrite: "保留标准语法；无目标的 DO UPDATE 拒绝" },
  { name: "conflict-qualify", match: "DO UPDATE 中未限定的旧列", rewrite: "用目标表限定 RHS 列名" },
  { name: "is-value", match: "is [not] 数值/字符串", rewrite: "is [not] distinct from 值", semantic: "SQLite 的动态比较与 PostgreSQL 固定类型需回归" },
  { name: "json-numeric-is", match: "json_extract IS [NOT] 数值", rewrite: "json_numeric IS [NOT] DISTINCT FROM 数值", semantic: "JSON 数字和布尔按数值比较；字符串和 JSON null 不等于数字" },
  { name: "json-numeric", match: "JSON 标量在数值比较、算术和数值 COALESCE 中", rewrite: "边界用 json_numeric 返回 numeric", semantic: "数值上下文要求 JSON 数字/布尔；字符串与混合类型须差分回归" },
  { name: "json-parameter", match: "JSON 构造/写入的绑定值", rewrite: "参数标记 JSON 编码并显式转 jsonb；字符串常量转 text", semantic: "执行通道须对标记参数 JSON.stringify，保留字符串、数字与 null 类型" },
  { name: "parameter-null", match: "裸参数 IS [NOT] NULL", rewrite: "参数显式转 text 后判断 NULL" },
  { name: "unary-plus", match: "SQLite 去亲和性的 + 标识符", rewrite: "删除一元 +", semantic: "PostgreSQL 无运行时类型亲和性，混合类型比较需回归" },
  { name: "json-each-number", match: "整数列和 json_each.value 比较", rewrite: "在展开边界将 value 转 bigint", semantic: "该上下文的 JSON 数组须只含整数标识" },
  { name: "sqlite-catalogue", match: "sqlite_master / pragma_table_info / pragma table_info", rewrite: "兼容函数查询 PostgreSQL 当前 schema 元数据", semantic: "不含 FTS 影子表及 SQLite 内部表；运行时元数据范围需回归" },
  { name: "join-without-on", match: "省略 ON/USING 的 JOIN", rewrite: "按查询层级输出 CROSS JOIN" },
  { name: "keyword-alias", match: "表达式后的隐式日期单位别名", rewrite: "补 AS，保留原列名" },
  { name: "scalar-minmax", match: "min/max 两个以上参数", rewrite: "CASE 保持 NULL 传播，再用 least/greatest", semantic: "共同类型、排序规则及重复求值的表达式需回归" },
  { name: "char", match: "char(n)", rewrite: "chr(n)", semantic: "Unicode 编码范围和非法码点需回归" },
  { name: "cross-join-on", match: "CROSS JOIN … ON", rewrite: "JOIN … ON", semantic: "结果同内连接，SQLite CROSS JOIN 固定的优化顺序不保留" },
  { name: "ifnull", match: "ifnull(a,b)", rewrite: "coalesce(a,b)", semantic: "PostgreSQL 要求两个分支具有共同类型" },
  { name: "substr-negative", match: "substr(x, -n[, m])", rewrite: "omem_compat.substr(…)", semantic: "负起点从末尾数，同 SQLite；PostgreSQL 的 substr 把负起点当作第一个字符之前" },
  { name: "instr", match: "instr(a,b)", rewrite: "omem_compat.instr(a,b)", semantic: "首版只支持 text；BLOB 和动态数字转换需回归" },
  { name: "group-concat", match: "group_concat(x[,sep])", rewrite: "string_agg(x::text, sep)", semantic: "无 ORDER BY 时顺序未约定，SQLite 动态转换和 DISTINCT 需核对" },
  { name: "glob", match: "a [not] glob b", rewrite: "[not] omem_compat.glob(b,a)", semantic: "text 匹配；数字转换、方括号和 Unicode 行为需回归" },
  { name: "nocase", match: "x collate nocase", rewrite: "lower(x collate \"C\")", semantic: "SQLite NOCASE 只折叠 ASCII；需核对排序、索引与 Unicode" },
  { name: "indexed-by", match: "indexed by name", rewrite: "移除 SQLite 索引提示" },
  { name: "is-parameter", match: "is [not] 参数", rewrite: "is [not] distinct from 参数" },
  ...["strftime", "julianday", "unixepoch", "datetime", "date"].map(name => ({ name, match: `${name}(…)`, rewrite: "PostgreSQL 时间表达式；支持列值、now、已知字面量与动态间隔", semantic: "UTC、精度、非法日期及数字时间输入要回归" })),
  ...["json_extract", "json_each", "json_type", "json_valid", "json_array_length"].map(name => ({ name, match: `${name}(…)`, rewrite: `omem_compat.${name}(…)`, semantic: "JSON 文本边界；取值和展开返回 text，SQLite 动态标量类型需回归" })),
  { name: "json", match: "单参数的 json 函数", rewrite: "omem_compat.json(x)：按 json 类型校验，去掉字符串外的空白，成员保持原顺序；作其他 JSON 函数的参数时取 (x)::jsonb", semantic: "JSON5 输入 PostgreSQL 不认；SQLite 对重复键的处理未核对" },
  ...["json_set", "json_remove", "json_patch", "json_insert", "json_object", "json_array", "json_group_array", "json_group_object"].map(name => ({ name, match: `${name}(…)`, rewrite: "jsonb 原生操作/构造/聚合；结果按 JSON 文本边界返回", semantic: "JSON 子类型、参数类型、嵌套路径、空聚合与空值行为需回归" })),
  { name: "json-arrow", match: "x -> / ->> key/path", rewrite: "jsonb 路径操作", semantic: "text 转 jsonb，JSON 标量的动态类型和路径要回归" },
  { name: "json-each-value", match: "JSON 函数的文档是某个 json_each 的 value 列（从 h.value 里再取字段）", rewrite: "这个 json_each 换成 omem_compat.json_each_j，函数读它的 jvalue（jsonb）", semantic: "不再把元素打印成文本再解析；结果相同" },
  { name: "jsonb-text", match: "jsonb 列（columns.json 里类型为 jsonb）用在 JSON 函数的文档、输出列、与 JSON 值比较、IS NULL、GROUP/ORDER BY、列清单以外的位置", rewrite: "omem_compat.json_minify(列)：SQLite 那样的紧凑 JSON 文本", semantic: "对象成员按 jsonb 的顺序（先按键长再按字节），SQLite 保留写入顺序" },
  { name: "jsonb-write", match: "写进 jsonb 列的值（INSERT 的 VALUES / SELECT、UPDATE 和 DO UPDATE 的 SET）", rewrite: "参数和常量不动；JSON 函数造出的值直接用 jsonb，不经紧凑文本；其他表达式 (x)::jsonb", semantic: "写入的文本必须是 JSON；\\u0000 和落单的代理项 jsonb 拒收" },
  { name: "rowid", match: "隐含 rowid", rewrite: "普通表补同名 identity 列；整数主键别名由翻译层改写", semantic: "现有游标需迁入原 rowid；删除重插与整数主键别名要回归" },
  { name: "limit-negative", match: "limit -1", rewrite: "limit all" },
  { name: "boolean-arithmetic", match: "布尔表达式参与 + / SUM/MIN/MAX", rewrite: "布尔表达式显式转 integer", semantic: "保持 NULL 传播；表达式类型和聚合空集需回归" },
  { name: "division", match: "a / b", rewrite: "保留", semantic: "SQLite 按运行时类型选择整数除法；PostgreSQL 按列类型" },
  { name: "concat", match: "a || b", rewrite: "保留", semantic: "动态转换、二进制和 JSONB 的拼接语义需回归" },
  { name: "coalesce-types", match: "coalesce", rewrite: "保留", semantic: "动态类型分支需具有共同类型；空字符串仍与 NULL 不同" },
];
interface Part extends Token { before: string }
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
  if (p[start]?.kind === "number" && ["-", "+"].includes(p[start - 1]?.text)
    && (start < 2 || ["(", ",", "=", "!=", "<>", "<", ">", "<=", ">="].includes(p[start - 2].text) || ["select", "when", "then", "else", "where", "and", "or"].includes(word(p[start - 2])))) start--;
  return start;
}
function atomEnd(p: Part[], start: number): number {
  if (start >= p.length) return -1;
  let end = start;
  if (["-", "+"].includes(p[start].text) && p[start + 1]?.kind === "number") end++;
  else if (p[start].text === "(") end = closing(p, start);
  else if (word(p[start]) && p[start + 1]?.text === "(") end = closing(p, start + 1);
  while (end >= 0 && p[end + 1]?.text === ".") end += 2;
  return end;
}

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
