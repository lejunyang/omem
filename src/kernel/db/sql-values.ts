import { createHash } from "node:crypto";
import { tokenize, isCode, word, identifier } from "./sql-dialect/lexer.ts";

export type SqlValue = null | string | number | boolean | { bigint: string } | { blob: string } | { json: unknown } | { real: string } | { decimal: string };
export type ValueRow = Record<string, SqlValue>;
export function encodeValue(value: unknown): SqlValue {
  if (typeof value === "number" && !Number.isFinite(value)) return Number.isNaN(value) ? null : {real:String(value)};
  if (typeof value === "bigint") return { bigint: String(value) };
  if (ArrayBuffer.isView(value)) return { blob: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("hex") };
  return value as null | string | number | boolean;
}
export function decodeValue(value: SqlValue): unknown {
  if (value && typeof value === "object") return "bigint" in value ? BigInt(value.bigint) : "blob" in value ? Buffer.from(value.blob, "hex") : "real" in value ? Number(value.real) : "decimal" in value ? Number(value.decimal) : value.json;
  return value;
}
function stable(value: unknown): string {
  if (value instanceof JsonNumber) return "json-number:"+value.value;
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => JSON.stringify(k)+":"+stable(v)).join(",") + "}";
  if(typeof value === "number" && !Number.isFinite(value))return `number:${String(value)}`;
  return JSON.stringify(value);
}
function numericText(value: string): string {
  const m=/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value)!;
  let digits=(m[2]+(m[3]??"")).replace(/^0+/,"");
  if(!digits)return "0";
  let exponent=BigInt(m[4]??"0")-BigInt(m[3]?.length??0);
  while(digits.endsWith("0")){digits=digits.slice(0,-1);exponent++;}
  return (m[1]==="-"?"-":"")+digits+"e"+exponent;
}
class JsonNumber {
  value: string;
  constructor(value: string) { this.value = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) ? numericText(value) : value; }
  toJSON() { return {jsonNumber:this.value}; }
}
/** JSON syntax is checked once; number tokens retain exact decimal coefficients/exponents. */
export function parseJsonExact(text: string): unknown {
  JSON.parse(text);
  let pos=0;
  const ws=()=>{while(/[ \t\r\n]/.test(text[pos]??"x"))pos++;};
  const read=():unknown=>{
    ws();const c=text[pos];
    if(c==='"'){
      const start=pos++;while(text[pos]!=='"'){if(text[pos]==='\\')pos++;pos++;}pos++;
      return JSON.parse(text.slice(start,pos));
    }
    if(c==='['){pos++;ws();const values:unknown[]=[];while(text[pos]!==']'){values.push(read());ws();if(text[pos]===','){pos++;ws();}}pos++;return values;}
    if(c==='{'){
      pos++;ws();const value:Record<string,unknown>=Object.create(null);
      while(text[pos]!=='}'){const key=read() as string;ws();pos++;value[key]=read();ws();if(text[pos]===','){pos++;ws();}}
      pos++;return value;
    }
    for(const [token,value] of [['true',true],['false',false],['null',null]] as const)if(text.startsWith(token,pos)){pos+=token.length;return value;}
    const token=/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos))![0];pos+=token.length;return new JsonNumber(token);
  };
  return read();
}
function jsonValue(value: unknown): unknown {
  if(value instanceof JsonNumber)return value;
  if(typeof value==='number')return new JsonNumber(String(value));
  if(Array.isArray(value))return value.map(jsonValue);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,jsonValue(v)]));
  return value;
}
export function normalizedValue(value: SqlValue, types = false, json = false): unknown {
  if(json && value !== null) {
    if(typeof value==='object' && 'json' in value)return {json:jsonValue(value.json)};
    if(typeof value==='string'){try{return {json:parseJsonExact(value)};}catch{return {jsonText:value};}}
    return {json:jsonValue(value)};
  }
  if (value && typeof value === "object") {
    if ("json" in value) return {json:jsonValue(value.json)};
    if ("blob" in value) return value;
    if ("real" in value) return {number:value.real};
    if ("decimal" in value) return {number:numericText(value.decimal)};
    return "bigint" in value ? { number: numericText(value.bigint) } : value;
  }
  if (typeof value === "number") return { number: Number.isFinite(value) ? numericText(String(value)) : String(value) };
  if (types && typeof value === "boolean") return { number: value ? "1e0" : "0" };
  if (typeof value === "string") {
    if(types && ["Infinity","-Infinity"].includes(value))return {number:value};
    if (types && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) {
      return { number: numericText(value) };
    }
    if (/^\s*[\[{]/.test(value)) { try { return { json: parseJsonExact(value) }; } catch { /* Ordinary text remains text. */ } }
  }
  return value;
}
export function rowKey(row: ValueRow, types = false, jsonColumns: readonly string[] = []): string {
  return stable(Object.fromEntries(Object.entries(row).map(([k,v]) => [k,normalizedValue(v,types,jsonColumns.includes(k))])));
}
export function summarizeRows(rows: ValueRow[], jsonColumns: readonly string[] = []) {
  const keys = rows.map(row => rowKey(row,false,jsonColumns));
  const digest = (values: string[]) => createHash("sha256").update(stable(values)).digest("hex");
  return { rows: rows.length, ordered: digest(keys), unordered: digest([...keys].sort()), preview: rows.slice(0,3) };
}
export type Comparison = "same" | "type-only" | "different";
/** Multisets retain duplicates. No numeric-text coercion is counted as a pass. */
export function compareRows(sqlite: ValueRow[], postgres: ValueRow[], ordered: boolean, jsonColumns: readonly string[] = []): Comparison {
  const keys = (rows: ValueRow[], types: boolean) => { const values = rows.map(row=>rowKey(row,types,jsonColumns)); return ordered ? values : values.sort(); };
  if (sqlite.length !== postgres.length) return "different";
  if (stable(keys(sqlite,false)) === stable(keys(postgres,false))) return "same";
  return stable(keys(sqlite,true)) === stable(keys(postgres,true)) ? "type-only" : "different";
}

export interface JsonProjection { name: string; quoted: boolean; function: string }
/** Known JSON-producing projections with explicit aliases; scalar extractors keep dynamic types. */
export function jsonProjections(sql: string): JsonProjection[] {
  const code=tokenize(sql).tokens.filter(isCode);let depth=0,select=-1;
  for(let i=0;i<code.length;i++){
    if(code[i].text==='(')depth++;else if(code[i].text===')')depth--;
    else if(depth===0&&word(code[i])==='union')return [];
    else if(depth===0&&word(code[i])==='select')select=i;
  }
  if(select<0)return [];
  const fields:JsonProjection[]=[];let star=false;const labels:string[]=[];let start=select+1;depth=0;
  const project=(end:number)=>{
    const parts=code.slice(start,end);if(word(parts[0])==='distinct')parts.shift();
    if(parts.length===1&&parts[0].text==='*'||parts.length===3&&parts[1].text==='.'&&parts[2].text==='*'){star=true;return;}
    const last=parts.at(-1);
    if(last&&['identifier','keyword','quoted'].includes(last.kind))labels.push(last.kind==='quoted'?identifier(last):word(last));
    const name=word(parts[0]);if(!['json','json_array','json_object','json_group_array','json_group_object','json_set','json_insert','json_remove','json_patch'].includes(name)||parts[1]?.text!=='(')return;
    let d=0,close=-1;for(let n=1;n<parts.length;n++){if(parts[n].text==='(')d++;else if(parts[n].text===')'&&--d===0){close=n;break;}}
    const alias=word(parts[close+1])==='as'?parts[close+2]:parts[close+1];
    if(!alias||!['identifier','keyword','quoted'].includes(alias.kind))return;
    fields.push({name:identifier(alias),quoted:alias.kind==='quoted',function:name});
  };
  for(let i=select+1;i<code.length;i++){
    if(code[i].text==='(')depth++;else if(code[i].text===')')depth--;
    if(depth===0&&word(code[i])==='from'){project(i);return star?[]:fields.filter(f=>labels.filter(n=>n===(f.quoted?f.name:f.name.toLowerCase())).length===1);}
    if(depth===0&&code[i].text===','){project(i);start=i+1;}
  }
  project(code.length);return star?[]:fields.filter(f=>labels.filter(n=>n===(f.quoted?f.name:f.name.toLowerCase())).length===1);
}
