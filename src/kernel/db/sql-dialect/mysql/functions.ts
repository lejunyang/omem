import { type Part, decode, lit } from "../expressions.ts";
import { native, jsonType } from "./json.ts";

export function fold(sql: string) {
  // LOWER 和不分大小写的排序规则都会折叠非 ASCII 字符。
  for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") sql = `replace(${sql},_utf8mb4'${c}',_utf8mb4'${c.toLowerCase()}')`;
  return sql;
}

function time(fn: string, args: string[], parts: Part[][]) {
  const at = fn === "strftime" ? 1 : 0;
  const x = args[at];
  let date = !x || x === "'now'" ? "utc_timestamp(3)" : args[at + 1] === "'unixepoch'"
    ? `timestampadd(microsecond,round((${x})*1000)*1000,'1970-01-01 00:00:00.000')`
    : `cast(trim(trailing 'Z' from ${x}) as ${native.datetime}(3))`;
  for (const modifier of args.slice(at+1)) {
    if (modifier === "'unixepoch'") continue;
    const unit = / (days?|hours?|minutes?|seconds?)'$/i.exec(modifier)?.[1];
    if (!unit) return;
    date = `timestampadd(${unit.replace(/s$/, "")},cast(substring_index(${modifier},' ',1) as signed),${date})`;
  }
  const us = `timestampdiff(microsecond,'1970-01-01',${date})`;
  if (fn === "unixepoch") return `floor(${us}/1000000)`;
  if (fn === "julianday") return `(2440587.5e0+${us}/86400000000e0)`;
  const fmt = fn === "date" ? "%Y-%m-%d" : fn === "datetime" ? "%Y-%m-%d %H:%M:%S" : decode(parts[0][0]);
  if (!fmt) return;
  if (fmt === "%s") return `cast(floor(${us}/1000000) as char)`;
  const pieces = fmt.replaceAll("%M","%i").split("%f");
  const expressions = pieces.map(s => `date_format(${date},${lit(s)})`);
  return pieces.length === 1 ? expressions[0] : `concat(${expressions.join(`,left(date_format(${date},'%s.%f'),6),`)})`;
}

export function builtin(fn: string, a: string[], parts: Part[][]): string | undefined {
  const [x,y,z] = a;
  switch (fn) {
    case "datetime": case "date": case "strftime": case "unixepoch": case "julianday": return time(fn,a,parts);
    case "char": return `${native.char}(${a} using utf8mb4)`;
    case "rtrim": case "ltrim": return y ? `trim(${fn==="rtrim"?"trailing":"leading"} ${y} from ${x})` : undefined;
    case "iif": return `if(${a})`;
    case "total": return `coalesce(sum(${x})+0e0,0e0)`;
    case "max": case "min": return a.length > 1 ? `${fn === "max" ? "greatest" : "least"}(${a})` : undefined;
    case "round": return `round(cast(${x} as decimal(65,30)),greatest(0,${y ?? 0}))`;
    case "length": return `char_length(${x})`;
    case "lower": return fold(x);
    case "substr": {
      if (/^[1-9]\d*$/.test(y) && (!z || /^\d+$/.test(z))) return;
      const start = `if((${y})<0,char_length(${x})+(${y})+1,${y})`;
      if (!z) return `substr(${x},greatest(1,${start}))`;
      const first = `(${start}+least(0,${z}))`;
      return `substr(${x},greatest(1,${first}),greatest(0,abs(${z})+least(0,${first}-1)))`;
    }
    case "group_concat": {
      const order = x.match(/\s+order\s+by\s+.+$/i)?.[0] ?? "";
      const sep = y?.split(/\s+order\s+by\s+/i);
      return `${native.group_concat}(${x}${sep?.[1] && !order ? " order by "+sep[1] : ""} separator ${sep?.[0] ?? "','"} )`;
    }
    case "json_type": return jsonType(y ? `${native.json_extract}(${x},${y})` : x);
    case "json_array_length": {
      const raw = y ? `${native.json_extract}(${x},${y})` : x;
      return `if(${native.json_type}(${raw}) collate utf8mb4_0900_bin='ARRAY',${native.json_length}(${raw}),if(${raw} is null,null,0))`;
    }
    case "json": return `cast(${x} as json)`;
    case "json_patch": return `${native.json_merge_patch}(${a})`;
    case "json_group_object": return `coalesce(${native.json_objectagg}(${a}),${native.json_object}())`;
    case "json_insert": case "json_set": case "json_remove": {
      const args = a.map((v,i) => i%2 && v.endsWith("[#]'") ? `concat(left(${v},char_length(${v})-2),${native.json_length}(${x},left(${v},char_length(${v})-3)),']')` : v);
      return `${fn}(${args})`;
    }
  }
}
