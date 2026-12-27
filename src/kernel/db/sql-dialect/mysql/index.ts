import { identifier, tokenize, word } from "../lexer.ts";
import { partsOf, closing, splitArgs, atomStart, atomEnd, nameSql, lit, decode, type Part } from "../expressions.ts";
import { querySources } from "../sources.ts";
import { updateIgnore } from "../update-ignore.ts";
import { outputShape } from "../shape.ts";
import type { TableShape, Translation } from "../rules.ts";
import { native, each, scalar, jsonIndexValue, compactJsonText } from "./json.ts";
import { builtin, fold } from "./functions.ts";

import { writeSql, type Slot, type Write } from "./write.ts";

export interface MysqlPlan {
  write?: Write;
  columns: string[];
  json: string[];
  compact: string[];
  slots: Slot[];
}
const render = (p: Part[]) => p.map(t => t.before+t.text).join("").trim();
const reserved = new Set("trigger accessible before both call change condition current_date cursor desc duration empty external function get grant groups interval key keys leading leave library lines lock long loop of option out groups over partition precision purge qualify range rank read reads recursive references release repeat return right row rows schema signal stored system usage use window write".split(" "));
const boundary = /^(where|join|on|cross|inner|left|right|union|group|order|limit|having|returning|indexed|set|using|except|intersect)$/;
const numeric = /^(?:bigint|double|integer|real|numeric)/i;
const numberText = "'^[[:space:]]*[+-]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][+-]?[0-9]+)?[[:space:]]*$'";
const nullJson = (s: string) => `nullif(${s},cast('null' as json))`;
const jsonNumber = (s: string) => `${native.json_type}(${s}) collate utf8mb4_0900_bin in ('INTEGER','DOUBLE','BOOLEAN')`;

// JSON 作为另一层 JSON 函数的参数或排序键时仍保留类型，布尔遵循 SQLite 的整数约定。
function jsonOperand(raw:string) {
  const bool=`if(${native.json_unquote}(${raw}) collate utf8mb4_0900_bin='true','1','0')`;
  return `cast(if(${native.json_type}(${raw}) collate utf8mb4_0900_bin='BOOLEAN',cast(${bool} as json),${nullJson(raw)}) as json)`;
}

function tableInfo(table: TableShape & {defaults?:Record<string,string>}) {
  return table.columnInfo!.map(({name,notnull},i)=>{
    const type=table.columnTypes![name];
    const label=type==="bigint"?"INTEGER":type==="double"?"REAL":type==="longblob"?"BLOB":"TEXT";
    const value=table.defaults?.[name];
    return `select ${i} cid,${lit(name)} name,'${label}' type,${notnull} as "notnull",${value==null?"null":lit(value)} dflt_value,${table.primaryKey.indexOf(name)+1} pk`;
  }).join(" union all ");
}

function catalogue(table: string) {
  return `select ordinal_position-1 cid,column_name name,
    case data_type when 'bigint' then 'INTEGER' when 'double' then 'REAL' when 'longblob' then 'BLOB' else 'TEXT' end type,
    is_nullable='NO' as "notnull",column_default dflt_value,column_key='PRI' pk
    from information_schema.columns where table_schema=database() and table_name=${table} and column_name<>'rowid'`;
}

export function mysqlTranslation(sql: string, known: Map<string,TableShape>): Translation {
  const shaped = outputShape(sql,[...known.values()],true);
  const lex = tokenize(shaped.sql);
  const plan: MysqlPlan = { columns: shaped.columns ?? [], json: [], compact: [], slots: [] };
  const result: Translation = { sql, mysql: plan, parameters: [], rules: [...shaped.rules], warnings: [], unsupported: [...lex.issues,...shaped.unsupported] };
  const fail = (code: string, message: string) => { result.unsupported.push({code,message}); return result; };
  if (result.unsupported.length) return result;
  const { parts: p } = partsOf(lex.tokens);
  if (p.at(-1)?.text === ";") p.pop();

  const w = (i: number) => word(p[i]);
  if (w(0) === "explain") plan.columns = [];
  const src = querySources(p,known);
  if (p.some(t => /^(\w+_fts|chunks_vec|vec_chunks|bm25|fts5|match)$/.test(word(t)))) return fail("virtual-table","全文和向量查询交给专用适配");
  if (w(0)==="pragma") {
    if (w(1)!=="table_info") return fail("pragma","SQLite 专用连接设置");
    plan.columns=["cid","name","type","notnull","dflt_value","pk"];
    const name=decode(p[3]) ?? identifier(p[3]);
    const table=known.get(name.toLowerCase());
    result.sql = table?.columnInfo && table.columnTypes ? tableInfo(table) : catalogue(lit(name));
    return result;
  }
  let max = 0;
  const names = new Map<string,number>(), positions = new Map<number,number>();
  for (const t of p) if (t.kind === "parameter") {
    const name = t.text.startsWith("?") ? undefined : t.text;
    const slot = name ? names.get(name) ?? ++max : t.text === "?" ? ++max : Number(t.text.slice(1));
    if (slot < 1) return fail("parameter-index","参数从 1 开始");
    max = Math.max(max,slot);
    if (name) names.set(name,slot);
    if (!positions.has(slot)) {
      positions.set(slot,positions.size+1);
      result.parameters.push({postgres:positions.size,sqlite:slot,...(name ? {name} : {})});
    }
    t.text = "$"+positions.get(slot);
  }
  const refs = (i: number) => src(p[i],p[i-1]?.text==="." ? p[i-2] : undefined);
  const type = (i: number) => refs(i)[0]?.table?.columnTypes?.[identifier(p[i]).toLowerCase()];
  const namesAt = new Map<Part,string>();
  const parents: string[] = [], nested = new Set<Part>();
  // 写入语句里的查询直接进表，要的是取出来的值；只有返回给调用方的行才留着 JSON 类型，读回时再还原。
  let writes: boolean | undefined;
  for (let i=0;i<p.length;i++) {
    if (p[i].text==="(") parents.push(w(i-1));
    if (p[i].text===")") parents.pop();
    const depth=parents.length;
    if (w(i).startsWith("json") && parents.at(-1)?.startsWith("json_")) nested.add(p[i]);
    if (depth===0 && /^(select|insert|update|delete|replace)$/.test(w(i))) writes ??= w(i)!=="select";
    if (depth===0 && (w(i)==="returning" || w(i)==="select" && !writes)) {
      let j=i+1;
      for (;j<p.length;j++) {
        if (p[j].text==="(") { j=closing(p,j); if (j<0) return fail("syntax","括号未闭合"); }
        else if (w(j)==="from" || boundary.test(w(j))) break;
      }
      for (const col of splitArgs(p.slice(i+1,j))) {
        if (word(col[0])==="distinct") col.shift();
        const alias=col.at(-1);
        if (!alias) continue;
        if (alias.kind==="quoted" && col.length>1 && col.at(-2)?.text!==".") {
          col.pop(); if (word(col.at(-1))==="as") col.pop();
        }
        if (col[1]?.text==="(" && closing(col,1)===col.length-1) namesAt.set(col[0],identifier(alias));
        if (col.at(-2)?.text==="->>" && atomStart(col,col.length-3)===0) namesAt.set(col.at(-2)!,identifier(alias));
        if (col[0]?.text==="(" && word(col[1])==="select" && word(col[2])==="json_extract"
          && ["as","from"].includes(word(col[closing(col,3)+1]))) namesAt.set(col[2],identifier(alias));
        const field=identifier(col.at(-1)).toLowerCase();
        if (["value","key","atom"].includes(field) && src(col.at(-1)!,col.length===3 ? col[0]:undefined).some(r=>r.each)) {
          const t=col.at(-1)!;
          plan.json.push(identifier(alias));
          t.text = (field==="value" ? "__json" : "__"+field)+(t===alias ? " as "+nameSql(field) : "");
        }
      }
    }
  }
  for (let i=0;i<p.length;i++) {
    const token=p[i], name=w(i);
    if (token.kind==="quoted" && !token.text.startsWith('"')) token.text=nameSql(identifier(token));
    if (name==="from" && p[i+1]?.text==="(" && w(i+2)==="select") {
      const end=closing(p,i+1), next=p[end+1];
      if (!next || next.text===")" || boundary.test(w(end+1))) {
        p.splice(end+1,0,{...token,kind:"punctuation",before:" ",text:"as _derived"});
      }
    }
    if (name==="rowid") token.text=nameSql(refs(i)[0]?.table?.rowid ?? "rowid");
    if (name==="by" && !["group","order","partition","indexed"].includes(w(i-1))) token.text='"by"';
    if (reserved.has(name) && !(name==="recursive" && w(i-1)==="with") && !(name==="desc" || name==="right" && w(i+1)==="join" || name==="over" && p[i+1]?.text==="(" || name==="partition" && w(i+1)==="by" || name==="rows" && w(i+1)==="between" || name==="rank" && p[i+1]?.text==="(" || name==="release" && i===0)) {
      token.text=nameSql(token.text); token.kind="quoted";
    }
    if (name==="indexed" && w(i+1)==="by") {
      token.text="force index ("+nameSql(identifier(p[i+2]))+")";
      p.splice(i+1,2); continue;
    }
    if (name==="materialized" && (w(i-1)==="as" || w(i-1)==="not")) {
      if (w(i-1)==="not") p[i-1].text="";
      token.text="";
    }
    if (name==="cross" && w(i+1)==="join") { token.text="straight_join"; p[i+1].text=""; }
    if (name==="limit" && p[i+1]?.text==="-" && p[i+2]?.text==="1") { p[i+1].text=""; p[i+2].text="18446744073709551615"; }
    if (name==="begin") { token.text="start transaction"; if(w(i+1)==="immediate") p[i+1].text=""; }
    if (name==="sqlite_master" || name==="sqlite_schema") {
      // 8.0 往 UNION 内推 LIKE 时会再解析一次反斜线转义符，报 1210。和 LIMIT -1 一样保留全部行。
      token.text = "(select table_name name,table_name tbl_name,if(table_type='VIEW','view','table') type from information_schema.tables where table_schema=database() and table_name<>'omem_mock_revision_keys' union all select trigger_name,event_object_table,'trigger' from information_schema.triggers where trigger_schema=database() and trigger_name not in ('mock_revision_key','cascade_runs','cascade_sources','cascade_conversations') limit 18446744073709551615)"+
        (!w(i+1) || boundary.test(w(i+1)) ? " as "+name : "");
    }
    if (name==="as") {
      if (w(i+1)==="text") p[i+1].text="char";
      if (["integer","bigint"].includes(w(i+1))) p[i+1].text="signed";
      if (["real","numeric"].includes(w(i+1))) p[i+1].text="double";
    }
    if (token.text==="==") token.text="=";
    if (token.text==="+" && ["=","(",",","!=","<>"].includes(p[i-1]?.text)) token.text="";
    if (token.text==="/" && [i-1,i+1].every(j=>p[j]?.kind==="number" ? /^\d+$/.test(p[j].text) : type(j)==="bigint")) token.text=" div ";
    if (name==="values" && w(i-2)==="as" && p[i-1].text==="(") {
      const end=closing(p,i+1);
      token.text="select "; p[i+1].text="";p[end].text="";
      for (const arg of splitArgs(p.slice(i+2,end))) if (arg[0].kind==="parameter" || arg[0].kind==="string") arg[0].text=`cast(${arg[0].text} as ${native.char}(65535))`;
    }
  }
  const replace = (from: number,to: number,text: string) => {
    const t={...p[from],text,kind:"punctuation" as const};
    p.splice(from,to-from+1,t);
    return t;
  };
  const json = new Map<Part,{raw:string;prefix?:string}>();
  for (let i=p.length-1;i>=0;i--) {
    if (p[i].text==="->>") {
      const start=atomStart(p,i-1); let raw=`${native.json_extract}(${render(p.slice(start,i))},${p[i+1].text})`;
      const path=decode(p[i+1]);
      if (path && !path.startsWith("$")) raw=raw.replace(p[i+1].text,lit("$."+path));
      const alias=namesAt.get(p[i]);
      if (alias) { plan.json.push(alias); replace(start,i+1,`cast(${raw} as char)`); }
      else json.set(replace(start,i+1,scalar(raw)),{raw});
      i=start; continue;
    }
    const fn=w(i);
    if (!fn || p[i+1]?.text!=="(") continue;
    const end=closing(p,i+1);
    if (end<0) return fail("syntax","括号未闭合");
    const args=splitArgs(p.slice(i+2,end)), a=args.map(render);
    if (/^json_(extract|type|array_length|each|set|insert|remove)$/.test(fn)) {
      // SQLite 用 [#-1] 指数组末项。只改路径字面量，值里也可能有这段文字。
      for (let n=1;n<a.length;n+=fn==="json_remove"?1:2) {
        if (args[n].length===1 && args[n][0].kind==="string") a[n]=a[n].replaceAll("[#-1]","[last]");
      }
    }
    const [x,y]=a;
    const alias=namesAt.get(p[i]);
    // MySQL 的 / 先按小数位舍入，转整数又会四舍五入。整段除法取整直接用 DIV，保留跨日边界。
    if (fn==="cast" && args[0].at(-1)?.text==="signed" && args[0].at(-4)?.text==="/" &&
        args[0][0].text==="(" && closing(args[0],0)===args[0].length-5 && /^\d+$/.test(args[0].at(-3)!.text)) {
      args[0].at(-4)!.text=" div ";
    }
    if (fn==="pragma_table_info") {
      replace(i,end,`lateral (${catalogue(x)})`+(p[end+1] ? "" : " as pragma_table_info")); continue;
    }
    if (fn==="json_each") {
      // 先按 ON 筛出匹配行，再展开这批行的 JSON，其余行的同一列可以是普通文本。
      if (p[i-1]?.text===",") p[i-1].text=" straight_join ";
      const next = p[end+1];
      const named = next && (next.kind==="quoted" || next.kind==="identifier" && !boundary.test(w(end+1)) || w(end+1)==="as");
      replace(i,end,each(x,y??"'$'")+(named ? "" : " as json_each"));
      continue;
    }
    if (fn==="json_extract") {
      if (a.length!==2) return fail("json-path","只支持一个 JSON 路径");
      const doc=w(end+1)==="collate" && w(end+2)==="nocase" ? `nullif(${x},_utf8mb4'')` : x;
      const raw=`${native.json_extract}(${doc},${y})`;
      if (alias) { plan.json.push(alias); replace(i,end,`cast(${raw} as char)`); continue; }
      if (w(i-1)==="by" && w(i-2)==="order" && !["is","=","!="].includes(w(end+1)||p[end+1]?.text)) {
        replace(i,end,jsonOperand(raw));
        continue;
      }
      const t=replace(i,end,scalar(raw));
      json.set(t,{raw,prefix:args[1][0].kind==="string" ? jsonIndexValue(x,y,{width:191,collation:"utf8mb4_0900_bin"}) : undefined});
      continue;
    }
    if (["count","sum","avg","max","min","total"].includes(fn) && w(end+1)==="filter") {
      const stop=closing(p,end+2);
      const filtered=`if(${render(p.slice(end+4,stop))},${x==="*" ? 1:x},null)`;
      replace(i,stop,fn==="total"?`coalesce(sum(${filtered})+0e0,0e0)`:`${fn}(${filtered})`); continue;
    }
    if (alias && /^(json|json_object|json_array|json_set|json_insert|json_patch|json_remove|json_group_array|json_group_object)$/.test(fn)) plan.compact.push(alias);
    if (fn==="json" && !nested.has(p[i])) {
      // json() 作为文本用时保留原有键序。作为另一层 JSON 函数的参数时仍传 JSON 值。
      replace(i,end,compactJsonText(`if(${native.json_type}(${x}) is null,null,cast(${x} as char))`));
      continue;
    }
    if (alias && (fn==="coalesce" || fn==="ifnull") && a.length===2 && args[0].length===1 && args[1][0].kind==="number") {
      const extract=json.get(args[0][0]);
      if (extract) {
        plan.json.push(alias);
        replace(i,end,`coalesce(cast(${nullJson(extract.raw)} as char),cast(${y} as char))`);
        continue;
      }
    }
    if (fn==="json_array" || fn==="json_object") {
      const fields=args.map((arg,n)=>{
        const extract=(fn==="json_array" || n%2===1) && arg.length===1 && json.get(arg[0]);
        return extract ? jsonOperand(extract.raw) : a[n];
      });
      // JSON 参与 UNION 时按文本列的排序规则合并。嵌套构造时保留数组、对象和数字的类型。
      const value=`${native[fn]}(${fields})`;
      const text=`cast(${value} as char) collate utf8mb4_0900_bin`;
      replace(i,end,nested.has(p[i]) ? value : writes ? compactJsonText(text) : text); continue;
    }
    if (fn==="typeof") {
      const kind = args[0][0].kind;
      const t = type(i+2);
      const label = kind==="number" ? (/^\d+$/.test(x)?"integer":"real") : t==="bigint"?"integer":t==="double"?"real":t==="longblob"?"blob":"text";
      replace(i,end,`if(${x} is null,'null','${label}')`);continue;
    }
    if (fn==="json_group_array") {
      const v=json.get(args[0][0]);
      const order=args[0].findIndex(t=>word(t)==="order");
      const field=render(order<0 ? args[0]:args[0].slice(0,order));
      const expr=v ? `if(${native.json_type}(${v.raw}) collate utf8mb4_0900_bin='BOOLEAN',${field},cast(${v.raw} as char))` : `cast(${native.json_extract}(${native.json_array}(${field}),'$[0]') as char)`;
      replace(i,end,`concat('[',coalesce(${native.group_concat}(coalesce(${expr},'null') ${order<0 ? "":render(args[0].slice(order))}),''),']')`);continue;
    }
    const text=builtin(fn,a,args);
    if(!text && /^(datetime|date|strftime|unixepoch|julianday|printf)$/.test(fn)) return fail("function","未覆盖的格式或修饰符："+fn);
    if (text) {
      const storedJson=writes && p[i-1]?.text==="=" && /^json_(set|insert|remove|patch)$/.test(fn);
      replace(i,end,storedJson ? compactJsonText(text) : text);
    }
  }
  for (let i=0;i<p.length;i++) {
    const op=w(i) || p[i].text;
    if (op==="nulls") {
      const dir=w(i-1), last=i-(["asc","desc"].includes(dir)?2:1);
      const start=atomStart(p,last), expr=render(p.slice(start,last+1));
      p[start].text=`(${expr}) is null ${w(i+1)==="first" ? "desc":"asc"},`+p[start].text;
      p.splice(i,2);i--;continue;
    }
    if (op==="collate" && w(i+1)==="nocase") {
      const start=atomStart(p,i-1);
      const val=fold(render(p.slice(start,i))), sign=p[i+2]?.text;
      if ([">=",">","<=","<"].includes(sign) && p[i+3]?.kind==="parameter") {
        // 前缀相同的两个长地址仍要比较全文，边界不能排除前缀相等的行。
        const bound=fold(p[i+3].text);
        replace(start,i+3,`(left(${val},191) ${sign[0]}= left(${bound},191) and ${val} ${sign} ${bound})`);
      } else replace(start,i+1,val);
      i=start;continue;
    }
    if (!["like","glob","is","=","!=","<>",">","<",">=","<="].includes(op)) continue;
    // SQLite 用一元 + 去掉列亲和性，前面已去掉符号。比较时要取到右边的整列。
    const unary=p[i+1]?.text==="";
    let right=i+(unary?2:1);
    let sign=op;
    if (op==="is") {
      const neg=w(right)==="not"; if(neg) right++;
      // 函数索引以有无向量开头。MySQL 要把这个表达式和常量比较，才能按键查找。
      if (w(right)==="null" && w(i-1)==="embedding" && refs(i-1).some(r=>r.table && ["chunks","memories","ask_vectors"].includes(r.table.name))) {
        const start=atomStart(p,i-1);
        replace(start,right,`((${render(p.slice(start,right+1))})=1)`);
        i=start; continue;
      }
      if (w(right)==="null" || ["true","false"].includes(w(right))) continue;
      const distinct=w(right)==="distinct";
      if (distinct) right+=2;
      sign=neg!==distinct ? "not-equal" : "<=>";
    }
    const not=w(i-1)==="not", last=i-(not?2:1);
    let left=atomStart(p,last), end=atomEnd(p,right);
    if (left<0 || end<0) continue;
    if (["where","select","and","or","when","on","not","by"].includes(w(left)) && p[left+1]?.text==="(") left++;
    if (op==="like" || op==="glob") {
      while (p[end+1]?.text==="||") end=atomEnd(p,end+2);
      const val=render(p.slice(left,last+1)), pattern=render(p.slice(right,end+1));
      if (op==="glob") {
        const escaped=`regexp_replace(${pattern},'([.^$+(){}|\\\\])','\\\\$1')`;
        replace(left,end,`(${not?"not ":""}regexp_like(${val},concat('^',replace(replace(${escaped},'*','.*'),'?','.'),'$'),'cn'))`);
      } else {
        replace(left,last,fold(val)); const offset=last-left;
        replace(right-offset,end-offset,fold(pattern)); i=right-offset; continue;
      }
      i=left;continue;
    }
    if (op==="=" && (w(left-1)==="set" || p[left-1]?.text==="," && p.slice(0,left).some(t=>word(t)==="set"))) continue;
    const leftCol=type(last), rightCol=type(end);
    const eachValue=(start:number,end:number)=>{
      if(identifier(p[end]).toLowerCase()!=="value" || !refs(end).some(s=>s.each)) return;
      return {raw:`cast(${render(p.slice(start,end))}__json as json)`,prefix:undefined};
    };
    const jl=json.get(p[last])??eachValue(left,last),jr=json.get(p[right])??eachValue(right,end);
    const l=render(p.slice(left,last+1)), r=render(p.slice(right,end+1));
    let value: string | undefined;
    const compare=(l:string,r:string)=>sign==="not-equal" ? `not (${l}<=>${r})` : `${l} ${sign} ${r}`;
    if ((jl || jr) && p[end+1]?.text!=="||" && p[left-1]?.text!=="||") {
      const j=(jl??jr)!, arg=jl?r:l, col=jl?rightCol:leftCol;
      const other=jl?p[right]:p[last], val=jl?l:r;
      const test=(x:string,y:string)=>jl ? compare(x,y):compare(y,x);
      if (jl && j.prefix && sign==="=" && unary && p[right+1]?.text==="." && !numeric.test(col ?? "")) {
        // MySQL 的函数索引只认与常量比较的范围。先排除没有关联字段的行，再按完整 ID 连接。
        value=`(${j.prefix}>=_utf8mb4'' and ${test(val,arg)})`;
      } else if (other.kind==="number" || other.kind==="string" || other.kind==="parameter" || col) {
        const string=other.kind==="string" || col && !numeric.test(col);
        const param=other.kind==="parameter";
        const num=jsonNumber(j.raw);
        const text=col ? arg : `cast(${arg} as char)`;
        if (param) {
          const bound=`cast($j${arg.slice(1)} as json)`;
          value=test(jsonOperand(j.raw),nullJson(bound));
          if (j.prefix && sign==="=" && jl) {
            // 真、假和 1、0 在 SQLite 是同一值，索引中保留了 JSON 拼法。
            const bool=`case ${text} when '1' then 'true' when '0' then 'false' end`;
            value=`((${j.prefix}=left(${text},191) or ${j.prefix}=${bool}) and ${value})`;
          }
        } else if (string) {
          const match=col ? test(val,text) : `if(${num},${test("1","2")},${test(val,text)})`;
          value=col ? match : `if(${nullJson(j.raw)} is null,${test("null",arg)},${match})`;
          if (j.prefix && sign==="=" && jl && !col) value=`(${j.prefix}=left(${text},191) and ${value})`;
        } else {
          const asNum=col ? `regexp_like(${val},${numberText})` : num;
          value=`if(${asNum},${test(`cast(${val} as double)`,arg)},${test(`if(${nullJson(j.raw)} is null,null,2)`,"1")})`;
        }
      }
    } else if ((p[last].kind==="string" && p[right].kind==="number" || p[last].kind==="number" && p[right].kind==="string")
      && p[left-1]?.text!=="||" && p[end+1]?.text!=="||") {
      value=p[last].kind==="string" ? compare("2","1") : compare("1","2");
    } else if (rightCol && !leftCol && ["number","parameter","string"].includes(p[last].kind)) {
      if(numeric.test(rightCol) && p[last].kind!=="number") value=`if(regexp_like(cast(${l} as char),${numberText}),${compare(l,r)},${compare("2",`if(${l} is null or ${r} is null,null,1)`)})`;
      else if(!numeric.test(rightCol) && !/blob/.test(rightCol)) value=compare(`cast(${l} as char)`,r);
    } else if (op==="is") {
      if(leftCol && !numeric.test(leftCol) && ["number","parameter"].includes(p[right].kind)) value=compare(l,`cast(${r} as char)`);
      else if(leftCol && numeric.test(leftCol) && ["string","parameter"].includes(p[right].kind))
        value=`if(${r} is null or regexp_like(cast(${r} as char),${numberText}),${compare(l,r)},${compare("1","2")})`;
      else value=compare(l,r);
    }
    else if (leftCol && ["number","parameter","string"].includes(p[right].kind) && p[end+1]?.text!=="||") {
      if (!numeric.test(leftCol) && !/blob/.test(leftCol) && p[right].kind!=="string") {
        p[right].text=`cast(${p[right].text} as char)`;
      } else if (numeric.test(leftCol) && p[right].kind!=="number" && !["+", "-", "*","/"].includes(p[end+1]?.text)) {
        // SET 和 WHERE 都用等号，赋值由列本身完成类型转换。
        // 条件里不能套 if，MySQL 认不出能走索引的比较。SQLite 里不是数字的文本比任何数字都大。
        const test=["where","and","or","on","when","("].includes(w(left-1)||p[left-1]?.text) && !["is","!=","<>"].includes(op);
        const isNumber=`regexp_like(cast(${r} as char),${numberText})`;
        if(test) value=op.startsWith("<") ? `${compare(l,r)} or (not ${isNumber} and ${l} is not null)` : `${compare(l,r)} and ${isNumber}`;
        else value=`if(regexp_like(cast(${r} as char),${numberText}),${compare(l,r)},${compare(`if(${l} is null or ${r} is null,null,1)`,"2")})`;
      }
    }
    // 比较的两边类型相同，MySQL 才会用 length(…) 上的函数索引。
    else if (p[right].kind==="parameter" && p[last].text.startsWith("char_length(")) value=`${l} ${sign} cast(${r} as signed)`;
    if (value) { replace(left,end,`(${value})`);i=left; }
  }
  const translated=render(p);
  const ignore=w(0)==="update" && w(1)==="or" ? updateIgnore(translated,[...known.values()],"mysql") : {sql:translated};
  if(ignore.error) return fail("mysql-ignore",ignore.error);
  const out=writeSql(ignore.sql,known);
  if ("error" in out) return fail("mysql-write",out.error);
  result.sql=out.sql;
  plan.slots=out.slots;
  if(out.write) plan.write=out.write;
  return result;
}
