import { native } from "./json.ts";
import { tokenize, identifier, word } from "../lexer.ts";
import { closing, nameSql as q, partsOf, splitArgs, type Part } from "../expressions.ts";
import type { TableShape } from "../rules.ts";

export type Slot = number | { json:number } | "keys";
export interface Statement { sql:string; slots:Slot[] }
export interface Write {
  setup?:string;
  cleanup?:string;
  before?:Statement & { purpose:"skip"|"keys"|"rows" };
  after?:Statement;
  changes:"affected"|"matched"|"one"|"replace"|"locked";
  ignore?:number[];
}
const render=(parts:Part[])=>parts.map(p=>p.before+p.text).join("").trim();
const key=(p:Part)=>identifier(p).toLowerCase();

function statement(sql:string):Statement {
  const slots:Slot[]=[];
  const text=tokenize(sql).tokens.map(t=>{
    if (t.kind!=="parameter") return t.text;
    slots.push(t.text==="$keys"?"keys":t.text.startsWith("$j")?{json:Number(t.text.slice(2))}:Number(t.text.slice(1)));
    return "?";
  }).join("");
  return {sql:text,slots};
}

function top(p:Part[],start:number,...names:string[]) {
  for(let i=start;i<p.length;i++) {
    if (p[i].text==="(") i=closing(p,i);
    else if (names.includes(word(p[i]))) return i;
  }
  return p.length;
}

// 先算依赖旧值的右侧，再给引用的列赋值。只重排彼此有依赖的赋值。
function assignments(list:Part[][],table:TableShape,upsert:boolean,qualifier="") {
  const pending=list.map(a=>({name:key(a[0]),expr:a.slice(2),refs:new Set<string>()}));
  for(const a of pending) {
    for(let i=0;i<a.expr.length;i++) {
      const t=a.expr[i];
      if (a.expr[i+1]?.text==="." || a.expr[i+1]?.text==="(") continue;
      const col=key(t);
      if (!table.columns.includes(col)) continue;
      if (a.expr[i-1]?.text===".") {
        const qualifier=a.expr[i-2];
        if(key(qualifier)==="excluded") {qualifier.text="_incoming";continue;}
        if(key(qualifier)!==table.name) continue;
      } else if(upsert) t.text=q(table.name)+"."+q(col);
      if(col!==a.name) a.refs.add(col);
    }
  }
  const ordered:string[]=[];
  while(pending.length) {
    const i=pending.findIndex(a=>pending.every(b=>!b.refs.has(a.name)));
    if (i<0) return;
    const [a]=pending.splice(i,1);
    ordered.push(qualifier+q(a.name)+"="+render(a.expr));
  }
  return ordered.join(",");
}

export function writeSql(sql:string,known:Map<string,TableShape>): (Statement & {write?:Write}) | {error:string} {
  const {parts:p}=partsOf(tokenize(sql).tokens);
  const start=top(p,0,"update","delete","insert","replace","select");
  const verb=word(p[start]);
  if (!verb || verb==="select") return statement(sql);
  const insert=verb==="insert" || verb==="replace";
  const into=insert ? top(p,start,"into") : verb==="delete" ? top(p,start,"from") : start;
  const name=key(p[into+1]),table=known.get(name);
  if(!table) return {error:"缺少写入目标的列清单："+name};
  const ret=top(p,into+2,"returning");
  const projection=render(p.splice(ret).slice(1));
  const write:Write={changes:"affected"};
  const done=(text:string)=>({...statement(text),write});
  const updateOf=(list:Part[][])=>{
    const fields=list.map(a=>key(a[0]));
    const triggers=(table as TableShape & {updateOf?:Record<string,string[]>}).updateOf ?? {};
    const events=Object.keys(triggers).filter(t=>triggers[t].some(c=>fields.includes(c)));
    if(events.length) {
      write.setup=`set @omem_update_of='${events.join(",")}'`;
      write.cleanup="set @omem_update_of=null";
    }
  };
  const rowid=table.rowid ?? table.primaryKey[0];
  if (insert) {
    const conflict=top(p,into+2,"conflict");
    const mode=word(p[start+2]);
    const replace=verb==="replace" || mode==="replace";
    if (replace && table.triggers?.includes("delete")) return {error:"REPLACE 会额外触发删除触发器"};
    const values=top(p,into+2,"values");
    const query=values===p.length;
    if (projection && query && (top(p,into+2,"from","union")<p.length)) return {error:"RETURNING 的来源查询可能有多行"};
    if (replace && query && top(p,into+2,"from")<p.length) return {error:"REPLACE 的来源查询可能有多行，数不出写了几行"};
    const cols=p[into+2]?.text==="(" ? splitArgs(p.slice(into+3,closing(p,into+2))).map(a=>key(a[0])) : table.columns;
    const end=values<p.length ? closing(p,values+1) : p.length;
    const args=splitArgs(p.slice(values+2,end)).map(render);
    const input=(c:string)=>args[cols.indexOf(c)];
    const hasConflict=conflict<p.length;
    const target=hasConflict && p[conflict+1].text==="(" ? splitArgs(p.slice(conflict+2,closing(p,conflict+1))).map(a=>key(a[0])) : [];
    const keys=[table.primaryKey,...table.uniqueKeys].filter(k=>k.length);
    const multiple=new Set(keys.map(k=>k.join(","))).size>1 || table.indexes?.some(i=>i.unique && (i.partial || i.columns.some(c=>!c.name)));
    const where=top(p,conflict+1,"where");
    const ignore=mode==="ignore" || hasConflict && top(p,conflict+1,"nothing")<p.length;
    if ((projection || hasConflict || replace || ignore) && end<p.length && p[end+1]?.text===",") return {error:"逐行冲突处理需要单行 VALUES"};
    if (hasConflict && target.some(c=>!input(c))) return {error:"冲突键缺少插入值"};
    const match=(keys:string[])=>keys.map(c=>q(c)+"="+input(c)).join(" and ");
    if (p[into+2]?.text!=="(" && (values<p.length || word(p[into+2])==="select")) p[into+1].text+="("+cols.map(q)+")";
    for (let i=values+1;i<end;i++) if (word(p[i])==="from" && key(p[i+1])===name)
      p[i+1].text=`(select * from ${q(name)} limit 18446744073709551615) as ${q(name)}`;
    let text=(replace?"replace":"insert")+" "+render(p.slice(into,hasConflict?conflict-1:p.length));
    if (start>0) {
      const select=top(p,into+2,"select");
      if(select===p.length || hasConflict) return {error:"CTE 插入仅支持 SELECT"};
      text="insert "+render(p.slice(into,select))+" "+render(p.slice(0,start))+" "+render(p.slice(select));
    }
    if (replace) write.changes="replace";
    if (ignore) {
      if (query) {
        // 来源查询可能有多行：逐行跳过冲突的，不能因为一行让整条语句失败。套一层，来源里有同名的表和列也不混。
        const at=top(p,into+2,"select");
        const source=(start>0?render(p.slice(0,start))+" ":"")+render(p.slice(at,hasConflict?conflict-1:p.length));
        text=`insert ${render(p.slice(into,at))} select * from (${source}) as _source(${cols.map((_,i)=>"_"+i)}) on duplicate key update ${q(rowid)}=${q(name)}.${q(rowid)}`;
      }
      else if (mode==="ignore") write.ignore=[1062,1048,1364,3819];
      else if (!target.length || !multiple) write.ignore=[1062];
      else write.before={...statement(`select 1 from ${q(name)} where ${match(target)} for update`),purpose:"skip"};
    } else if (hasConflict) {
      if (!target.length) return {error:"DO UPDATE 缺少冲突目标"};
      const set=top(p,conflict,"set");
      if (where<p.length) {
        const condition=p.slice(where+1);
        for(let i=0;i<condition.length;i++) if(word(condition[i])==="excluded") {
          condition.splice(i,3,{...condition[i],text:input(key(condition[i+2]))});
        }
        write.before={...statement(`select 1 from ${q(name)} where ${match(target)} and (${render(condition)}) is not true for update`),purpose:"skip"};
      }
      const list=splitArgs(p.slice(set+1,where));
      updateOf(list);
      const ordered=assignments(list,table,true);
      if(!ordered) return {error:"冲突更新的列循环引用"};
      let updates=ordered;
      if (multiple) {
        // 让错键冲突在第一项赋值时就报错，整条语句回滚。
        const same=target.map(c=>`${q(name)}.${q(c)}=_incoming.${q(c)}`).join(" and ");
        const at=ordered.indexOf("=");
        const first=splitArgs(partsOf(tokenize(ordered).tokens).parts);
        const expr=render(first[0].slice(2));
        updates=ordered.slice(0,at+1)+`if(${same},${expr},${native.json_length}(concat('wrong conflict key:',coalesce(_incoming.${q(target[0])},''))))`+
          first.slice(1).map(a=>","+render(a)).join("");
      }
      text+=" as _incoming on duplicate key update "+updates;
      write.changes="one";
    }
    if(projection) {
      const keys=target.length&&!ignore ? target:table.primaryKey;
      const condition=keys.length && keys.every(input) ? match(keys):q(rowid)+"=last_insert_id()";
      write.after=statement(`select ${projection} from ${q(name)} where ${condition}`);
    }
    return done(text);
  }

  const where=top(p,into+2,"where");
  const set=top(p,into+2,"set");
  const from=top(p,set+1,"from");
  const target=render(p.slice(into+1,Math.min(set,where)));
  const prefix=render(p.slice(0,start));
  const predicate=render(p.slice(where));
  const extra=from<where?" join "+render(p.slice(from+1,where)):"";
  let body=render(p.slice(0,where));
  if (verb==="update") {
    write.changes="matched";
    const list=splitArgs(p.slice(set+1,Math.min(from,where)));
    updateOf(list);
    const ordered=assignments(list,table,false,extra ? q(key(p[set-1]))+".":"");
    if (!ordered) return {error:"更新的列循环引用"};
    body=`${prefix} update ${target}${extra} set ${ordered}`;
  }
  if(projection) {
    const del=verb==="delete";
    const pk=table.primaryKey.length===1 && !p.slice(set+1,where).some(t=>key(t)===table.primaryKey[0]) ? table.primaryKey[0] : rowid;
    const id=q(pk);
    const type=table.columnTypes?.[pk] ?? "bigint";
    write.before={...statement(`${prefix} select ${del ? projection+",":""}${id} as __key from ${target}${extra} ${predicate} order by ${q(rowid)} for update`),purpose:del?"rows":"keys"};
    write.changes="locked";
    const ids=`${id} in (select k from ${native.json_table}($keys,'$[*]' columns(k ${type} path '$')) as _ids)`;
    if(!del) write.after=statement(`select ${projection} from ${q(name)} where ${ids} order by ${q(rowid)}`);
    return done(body+" where "+ids);
  }
  // 1093：只隔离子查询里的目标表，保留相关条件对外层别名的引用。
  const code=partsOf(tokenize(body+" "+predicate).tokens).parts;
  let depth=0;
  for(let i=0;i<code.length;i++) {
    if(code[i].text==="(") depth++;
    if(code[i].text===")") depth--;
    if(depth && ["from","join"].includes(word(code[i])) && key(code[i+1])===name) {
      const alias=code[i+2];
      const explicit=word(alias)==="as" || alias?.kind==="identifier" || alias?.kind==="quoted";
      code[i+1].text=`(select * from ${q(name)} limit 18446744073709551615)`+(explicit?"":" as "+q(name));
    }
    if(word(code[i])==="in" && word(code[i+2])==="select") {
      const stop=closing(code,i+1);
      if (top(code.slice(0,stop),i+2,"limit")<stop) {
        code[i+1].before+="(select * from ";code[stop].text=") as _limited)";
      }
    }
  }
  return done(render(code));
}
