import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { PROFILE_NAME } from "../profiles.ts";
import { jsonPathPattern } from "../../../kernel/base/json-path.ts";
import { browserId } from "../bridge/browser-bridge.ts";
import { sensitiveKey, redactRecordedJwts } from "../recording/redact.ts";

const clean = (s: string) => !sensitiveKey(s) && !["__proto__", "prototype", "constructor"].includes(s);
const key = z.string().regex(/^[a-zA-Z_][\w-]{0,63}$/).refine(clean, "不允许凭据或保留字段");
const value = z.string().max(256).refine(s => !/[\x00-\x1f]|\[REDACTED/i.test(s) && redactRecordedJwts(s) === s, "不能使用凭据或已遮盖的值");
const param = z.discriminatedUnion("mode", [
  z.strictObject({ name: key, mode: z.literal("fixed"), value }),
  z.strictObject({ name: key, mode: z.enum(["integer", "identifier"]) }),
]);
const fixedPath = z.string().max(1024).regex(/^\/[a-zA-Z0-9._~/-]*$/).refine(s => !s.includes("//") && !s.split("/").some(p => p === "." || p === ".."), "需要固定路径");
export const requestSchema = z.strictObject({
  browserId,
  origin: z.string().max(300).refine(s => {
    const u = URL.parse(s);
    return u?.protocol === "https:" && u.origin === s;
  }, "请填 HTTPS 网站来源"),
  path: fixedPath,
  managed: z.strictObject({
    profile: z.string().regex(PROFILE_NAME),
    probe: fixedPath,
    field: z.string().min(3).max(200).regex(jsonPathPattern),
  }).optional(),
  filter: z.strictObject({ array: key, key, equals: value.refine(s => !!s) }).optional(),
  params: z.array(param).max(20).refine(ps => new Set(ps.map(p => p.name.toLowerCase())).size === ps.length, "参数名重复"),
});
export const inputSchema = z.record(key, value);
export type QueryRequest = z.infer<typeof requestSchema>;
// Filter before sampling and again on every call, including private delivery. A missing
// discriminator is schema drift, never an invitation to fall back to the unfiltered list.
export function filtered(body: unknown, filter?: QueryRequest["filter"]) {
  if (!filter) return body;
  const invalid = () => new HttpError(409, "列表或筛选字段不匹配，请重新试查");
  const { array, key, equals } = filter;
  if (!body || typeof body !== "object" || !Object.hasOwn(body, array)) throw invalid();
  const rows = (body as Record<string, unknown>)[array];
  if (!Array.isArray(rows)) throw invalid();
  const selected = rows.filter(row => {
    if (!row || typeof row !== "object" || !Object.hasOwn(row, key) || !scalar(row[key])) throw invalid();
    return String(row[key]) === equals;
  });
  if (selected.length > 100) throw invalid();
  return { ...body, [array]: selected };
}

export function parameters(request: QueryRequest, input: Record<string, string>) {
  const entries = request.params.map(p => {
    if (p.mode === "fixed") return [p.name, p.value];
    const s = input[p.name];
    if (typeof s !== "string" || !(p.mode === "integer" ? /^[1-9][0-9]{0,29}$/ : /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/).test(s))
      throw new HttpError(400, "缺少或无效的查询参数 " + p.name);
    return [p.name, s];
  });
  if (Object.keys(input).length !== request.params.filter(p => p.mode !== "fixed").length)
    throw new HttpError(400, "只能提供开放的查询参数");
  return Object.fromEntries(entries) as Record<string, string>;
}

export const grantSchema = z.strictObject({
  members: z.array(z.string().min(1).max(128)).min(1).max(100),
  chat: z.string().regex(/^oc_[\w-]{1,128}$/),
  mode: z.enum(["confirm", "auto"]),
  audience: z.enum(["private", "group"]),
  days: z.number().int().min(1).max(365),
  limit: z.number().int().min(1).max(100),
});
export const nameSchema = z.string().trim().min(1).max(80).regex(/^[^\r\n<>]+$/);
export type Grant = Omit<z.infer<typeof grantSchema>, "days"> & { id: string; expires: number; paused: boolean; since: number };
export type Query = {
  id: string; name: string; owner: string; request: QueryRequest; grants: Grant[];
  identity: { profile: string; name: string; label: string; probe: string };
  fields: Field[];
};

type Scalar = string | number | boolean;
export type Field = { path: string; type: string };
type Sample = Field & { value: Scalar | Scalar[] };
// Only scalar leaves are selectable. A path never grants future children of an object.
const scalar = (v: unknown): v is Scalar => typeof v === "boolean" || (typeof v === "number" && Number.isSafeInteger(v)) ||
  (typeof v === "string" && v.length <= 1024 && v === redactRecordedJwts(v) && !v.includes("[REDACTED"));
export function samples(body: unknown): Sample[] {
  const out: Sample[] = [];
  function visit(v: unknown, path: string, depth: number) {
    if (depth > 8 || out.length >= 200) return;
    if (scalar(v) && path) out.push({ path, type: typeof v, value: v });
    else if (Array.isArray(v) && !path.includes("[]") && v.length && v.length <= 100) visit(v[0], path + "[]", depth + 1);
    else if (v && typeof v === "object" && !Array.isArray(v))
      for (const [k, child] of Object.entries(v)) if (key.safeParse(k).success) visit(child, path ? path + "." + k : k, depth + 1);
  }
  visit(body, "", 0);
  return out.flatMap(field => {
    try { return [{ ...field, value: project(body, [field])[field.path] }]; }
    catch { return []; }
  });
}
export function project(body: unknown, fields: Field[]): Record<string, Scalar | Scalar[]> {
  const invalid = () => new HttpError(409, "返回字段缺失、类型变化或结果过长，请共享人重新试查");
  const result = Object.fromEntries(fields.map(({ path, type }) => {
    let values = [body];
    for (const part of path.split(".")) {
      const array = part.endsWith("[]");
      const k = array ? part.slice(0, -2) : part;
      values = values.flatMap(v => {
        if (k && (!key.safeParse(k).success || !v || typeof v !== "object" || Array.isArray(v) || !Object.hasOwn(v, k))) throw invalid();
        const child = k ? (v as Record<string, unknown>)[k] : v;
        if (!array) return [child];
        if (!Array.isArray(child) || child.length > 100) throw invalid();
        return child;
      });
    }
    if (!values.every((v): v is Scalar => scalar(v) && typeof v === type)) throw invalid();
    return [path, path.includes("[]") ? values : values[0]];
  }));
  if (!fields.length || JSON.stringify(result).length > 8000) throw invalid();
  return result;
}
