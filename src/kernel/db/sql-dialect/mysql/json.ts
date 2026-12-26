// 函数索引只作候选筛选。完整谓词另行比较 JSON null 和超过 191 字符的值。
export function jsonIndexValue(doc: string, path: string, prefix?: {width:number;collation:string}) {
  const raw = `json_extract(nullif(${doc},''),${path})`;
  if (prefix) return `left(json_unquote(${raw}) collate ${prefix.collation},${prefix.width})`;
  return `json_unquote(nullif(${raw},cast('null' as json))) collate utf8mb4_0900_bin`;
}

export function scalar(raw: string) {
  return `(case json_type(${raw}) collate utf8mb4_0900_bin when 'NULL' then null when 'BOOLEAN' then if(json_unquote(${raw}) collate utf8mb4_0900_bin='true','1','0') else json_unquote(${raw}) collate utf8mb4_0900_bin end collate utf8mb4_0900_bin)`;
}
export function jsonType(raw: string) {
  return `case json_type(${raw}) collate utf8mb4_0900_bin when 'STRING' then 'text' when 'BOOLEAN' then json_unquote(${raw}) collate utf8mb4_0900_bin when 'DOUBLE' then 'real' else lower(json_type(${raw})) collate utf8mb4_0900_bin end`;
}

// JSON_TABLE 展开键，再取原值。对象的键和数组的下标分别处理，避免把对象当单元素数组。
export function each(doc: string, path: string) {
  const root = path === "'$'" ? `cast(${doc} as json)` : `json_extract(${doc},${path})`;
  const key = "if(obj,member_name,cast(n-1 as char))";
  const field = "if(obj,concat('.',json_quote(member_name) collate utf8mb4_0900_bin),if(arr,concat('[',n-1,']'),''))";
  return `lateral (select ${key} as "key",${scalar("v")} as "value",${jsonType("v")} as "type",
    if(json_type(v) collate utf8mb4_0900_bin in ('ARRAY','OBJECT'),null,${scalar("v")}) as atom,n as id,null as parent,
    concat(${path},if(obj and member_name regexp '^[A-Za-z][A-Za-z0-9]*$',concat('.',member_name),${field})) as fullkey,${path} as path,cast(v as char) as __json,
    if(obj,json_quote(member_name) collate utf8mb4_0900_bin,if(arr,cast(n-1 as char),null)) as __key,
    if(json_type(v) collate utf8mb4_0900_bin in ('ARRAY','OBJECT'),null,cast(v as char)) as __atom
    from (select ${root} as d) as _doc
    join lateral (select json_type(d) collate utf8mb4_0900_bin='OBJECT' obj,json_type(d) collate utf8mb4_0900_bin='ARRAY' arr) as _kind
    join json_table(if(obj,json_keys(d),d),'$[*]' columns(n for ordinality,member_name longtext path '$')) as _keys
    join lateral (select json_extract(d,concat('$',${field})) v) as _item where d is not null)`;
}
