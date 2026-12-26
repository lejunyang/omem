import type { SQLInputValue } from "node:sqlite";
import type { SqlParams } from "../sync.ts";
import type { Parameter } from "../sql-dialect/index.ts";
import type { Column, WireValue } from "./types.ts";
import { SqlDriverError } from "./errors.ts";

export function safeInteger(value: number | bigint | string, backend = "PostgreSQL"): number {
  const n = typeof value === "string" ? BigInt(value) : value;
  if (n > Number.MAX_SAFE_INTEGER || n < Number.MIN_SAFE_INTEGER || typeof n === "number" && !Number.isSafeInteger(n)) throw new SqlDriverError("range", {}, backend);
  return Number(n);
}
/**
 * SQLite has no exact decimals: a value is INTEGER or REAL. NUMERIC (PostgreSQL's sum/avg of integers, numeric
 * literals, json_numeric) therefore reads as a number by default: integral values within the safe range as integers,
 * larger ones are refused like int8, others as the nearest double. `exact-numeric` keeps the decimal text;
 * `decimal-number` refuses values a double cannot hold exactly.
 */
export type OutputContract = "default" | "exact-numeric" | "decimal-number" | "json-scalar";
function sqliteNumber(text: string): number {
  if (/^-?\d+$/.test(text)) return safeInteger(text);
  // PostgreSQL spells non-finite numerics NaN / Infinity / -Infinity, which Number() reads as well.
  return Number(text);
}
const JSONB_OID = 3802;
/** jsonb's text form puts whitespace only after separators; strings keep theirs. */
export function compactJson(text: string): string {
  return text.includes(" ") ? text.replace(/"(?:\\.|[^"\\])*"|\s+/g, token => token[0] === '"' ? token : "") : text;
}
export function outputValue(value: WireValue, column: Column, contract: OutputContract = "default"): null | string | number | Uint8Array<ArrayBuffer> {
  if (value === null) return null;
  if (contract === "json-scalar") {
    const text = value as string;
    if (/^-?\d+$/.test(text)) return safeInteger(text);
    if (/^-?\d/.test(text)) { const number = Number(text); if (!Number.isFinite(number)) throw new SqlDriverError("range"); return number; }
    if (text[0] === "[" || text[0] === "{") return text.replace(/"(?:\\.|[^"\\])*"|\s+/g, token => token[0] === '"' ? token : "");
    const parsed: unknown = JSON.parse(text);
    return parsed === null ? null : typeof parsed === "boolean" ? Number(parsed) : parsed as string;
  }
  // A jsonb column reads as the compact JSON text SQLite keeps (jsonb's text form has a space after each , and :).
  if (column.oid === JSONB_OID && typeof value === "string") return compactJson(value);
  if (column.oid === 20 || typeof value === "bigint") return safeInteger(value as string | bigint);
  if (typeof value === "boolean") return Number(value);
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (typeof value === "object") throw new SqlDriverError("type");
  if (column.oid === 1700 && contract === "decimal-number") {
    const text = value as string, number = Number(text);
    // Compare exact decimal coefficients/exponents, rather than counting significant digits.
    const canonical = (s: string) => {
      const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(s)!;
      let digits = (m[2] + (m[3] ?? "")).replace(/^0+/, ""), exponent = Number(m[4] ?? 0) - (m[3]?.length ?? 0);
      if (!digits) return "0";
      while (digits.endsWith("0")) { digits = digits.slice(0, -1); exponent++; }
      return `${m[1] === "-" ? "-" : ""}${digits}e${exponent}`;
    };
    if (!Number.isFinite(number) || canonical(text) !== canonical(String(number))) throw new SqlDriverError("range");
    return number;
  }
  if (column.oid === 1700 && contract !== "exact-numeric") return sqliteNumber(value as string);
  return value as null | string | number;
}
/**
 * JSON text as jsonb takes it. JSON allows the escape \u0000 and lone UTF-16 surrogates (JSON.stringify writes
 * both for such strings); jsonb refuses them, and so does every JSON expression index over a text column. The
 * NUL escape is dropped and a lone surrogate becomes U+FFFD, the same as the SQLite import does; everything
 * else, an escaped backslash before "u0000" and valid surrogate pairs included, stays as it is.
 */
export function jsonbSafe(text: string): string {
  if (!text.includes("\\u")) return text;
  return text.replace(/\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})|\\[\s\S]/g, (match, high: string | undefined, _low: string | undefined, single: string | undefined) => {
    if (high || single === undefined) return match;
    const code = parseInt(single, 16);
    if (code === 0) return "";
    return code >= 0xd800 && code <= 0xdfff ? "\\ufffd" : match;
  });
}
export function reorderParameters(mapping: Parameter[], params: SqlParams): WireValue[] {
  const first = params[0], named = first !== null && typeof first === "object" && !ArrayBuffer.isView(first);
  const positional = named ? params.slice(1) as SQLInputValue[] : params as SQLInputValue[];
  const namedSlots = new Set(mapping.filter(parameter => parameter.name).map(parameter => parameter.sqlite));
  const result: WireValue[] = [];
  for (const parameter of mapping) {
    const record = first as Record<string, SQLInputValue>;
    const index = parameter.sqlite - 1 - (named ? [...namedSlots].filter(slot => slot < parameter.sqlite).length : 0);
    const value = parameter.name && named ? record[parameter.name] ?? record[parameter.name.slice(1)] : positional[index];
    // NULL is present and must not fall through to a bare-name binding.
    const bound = parameter.name && named && Object.hasOwn(record, parameter.name) ? record[parameter.name] : value;
    if (bound === undefined) throw new SqlDriverError("type");
    const encoded = ArrayBuffer.isView(bound) ? new Uint8Array(bound.buffer, bound.byteOffset, bound.byteLength) : bound;
    if (parameter.encoding === "json") {
      if (encoded instanceof Uint8Array) throw new SqlDriverError("type");
      if (typeof encoded === "number" && !Number.isFinite(encoded)) throw new SqlDriverError("range");
      const text = typeof encoded === "bigint" ? String(encoded) : JSON.stringify(encoded);
      result[parameter.postgres - 1] = typeof text === "string" ? jsonbSafe(text) : text;
    } else result[parameter.postgres - 1] = parameter.jsonText && typeof encoded === "string" ? jsonbSafe(encoded) : encoded as WireValue;
  }
  return result;
}
