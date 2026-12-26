// MySQL 的函数名集中在这里，和匹配输入的 SQLite 词分开。
export const native = {
  json_type:"json_type", json_extract:"json_extract", json_unquote:"json_unquote",
  json_quote:"json_quote", json_table:"json_table", json_keys:"json_keys", json_length:"json_length",
  json_array:"json_array", json_object:"json_object", json_objectagg:"json_objectagg",
  json_merge_patch:"json_merge_patch", group_concat:"group_concat", datetime:"datetime", char:"char",
};

// 更新后的 JSON 写进文本列时，保留引号内的空白和转义，去掉分隔符旁的空白。
// 单个字符串太长，正则会超过 MySQL 的步数上限（regexp_time_limit）报 3699：实测 16 万字符能过，24 万不行。
// 超过 10 万字符的原样写入，内容一样，只多了分隔符旁的空格。
export function compactJsonText(sql: string) {
  return String.raw`if(char_length(${sql})>100000,${sql},regexp_replace(${sql},'("(?:[^"\\]++|\\.)*+")|[[:space:]]+','$1'))`;
}

// 函数索引只作候选筛选。完整谓词另行比较 JSON null 和超过 191 字符的值。
export function jsonIndexValue(doc: string, path: string, prefix?: {width:number;collation:string}) {
  // 不写明字符集，8.0 认不出查询里的和索引里的是同一个表达式。
  const raw = `${native.json_extract}(nullif(${doc},_utf8mb4''),${path})`;
  if (prefix) return `left(${native.json_unquote}(${raw}) collate ${prefix.collation},${prefix.width})`;
  return `${native.json_unquote}(nullif(${raw},cast('null' as json))) collate utf8mb4_0900_bin`;
}

export function scalar(raw: string) {
  return `(case ${native.json_type}(${raw}) collate utf8mb4_0900_bin when _utf8mb4'NULL' then null when _utf8mb4'BOOLEAN' then if(${native.json_unquote}(${raw}) collate utf8mb4_0900_bin=_utf8mb4'true',_utf8mb4'1',_utf8mb4'0') else ${native.json_unquote}(${raw}) collate utf8mb4_0900_bin end collate utf8mb4_0900_bin)`;
}
export function jsonType(raw: string) {
  return `case ${native.json_type}(${raw}) collate utf8mb4_0900_bin when 'STRING' then 'text' when 'BOOLEAN' then ${native.json_unquote}(${raw}) collate utf8mb4_0900_bin when 'DOUBLE' then 'real' else lower(${native.json_type}(${raw})) collate utf8mb4_0900_bin end`;
}

// JSON_TABLE 展开键，再取原值。对象的键和数组的下标分别处理，避免把对象当单元素数组。
export function each(doc: string, path: string) {
  // _doc 加 limit 1 让 MySQL 8.0 先取绑定值。重复引用同一个 CTE 时，合并派生表会丢掉参数。
  const root = path === "'$'" ? `cast(${doc} as json)` : `${native.json_extract}(${doc},${path})`;
  const key = "if(obj,member_name,cast(n-1 as char))";
  const field = `if(obj,concat('.',${native.json_quote}(member_name) collate utf8mb4_0900_bin),if(arr,concat('[',n-1,']'),''))`;
  return `lateral (select ${key} as "key",${scalar("v")} as "value",${jsonType("v")} as "type",
    if(${native.json_type}(v) collate utf8mb4_0900_bin in ('ARRAY','OBJECT'),null,${scalar("v")}) as atom,n as id,null as parent,
    concat(${path},if(obj and member_name regexp '^[A-Za-z][A-Za-z0-9]*$',concat('.',member_name),${field})) as fullkey,${path} as path,cast(v as char) as __json,
    if(obj,${native.json_quote}(member_name) collate utf8mb4_0900_bin,if(arr,cast(n-1 as char),null)) as __key,
    if(${native.json_type}(v) collate utf8mb4_0900_bin in ('ARRAY','OBJECT'),null,cast(v as char)) as __atom
    from (select ${root} as d limit 1) as _doc
    join lateral (select ${native.json_type}(d) collate utf8mb4_0900_bin='OBJECT' obj,${native.json_type}(d) collate utf8mb4_0900_bin='ARRAY' arr) as _kind
    join ${native.json_table}(if(obj,${native.json_keys}(d),d),'$[*]' columns(n for ordinality,member_name longtext path '$')) as _keys
    join lateral (select ${native.json_extract}(d,concat('$',${field})) v) as _item where d is not null)`;
}
