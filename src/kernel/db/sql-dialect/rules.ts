export type Dialect = "postgres" | "mysql";
// JSON fields with a fixed scalar type in their writers. The column is resolved before using a path.
export const JSON_SCALARS: Record<string, Record<string, "number" | "string">> = {
  "item_stages.control": { "$.runnerDeadline": "number" },
  "search_log.results": { "$[*].ref": "string" },
};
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
export interface Translation { mysql?: import("./mysql/index.ts").MysqlPlan; sql: string; parameters: Parameter[]; rules: string[]; warnings: Array<{ rule: string; message: string }>; unsupported: Array<{ code: string; message: string; offset?: number }> }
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
