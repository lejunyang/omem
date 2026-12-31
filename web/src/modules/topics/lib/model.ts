import { fmt } from "../../../lib/time.js";

export type Scope = "personal" | "space";
export type Root = "items" | "definitions" | "pages" | "records";
export type Pick = { field: string; label?: string };
export type Value = string | number | boolean;
export type Rule = { field: string; op: string; value?: Value | Value[] };
export type Field = {
  field: string; label: string; kind: string; type: "text" | "date" | "number" | "reference" | "boolean";
  compare?: string[]; personal?: boolean; unit?: string; meaning?: string;
};
export type Draft = {
  name: string; question: string; root: Root; columns: Pick[]; stage?: string; column?: string; link?: string;
  where?: Rule[]; model?: { id: string; label: string; identity: string; fields: { id: string; label: string; meaning: string; type: string; unit?: string }[] };
};
export type Head = { id: string; scope: Scope; revision: string; enabled: boolean; draft: Draft; updatedAt: string };
export type Group = { scope: Scope; fields: Field[]; templates: { id: string; draft: Draft }[] };
export type Past = { revision: string; at: string; actor: string; enabled: boolean; draft: Draft };
export type Catalog = { groups: Group[]; topics: Head[]; history?: { head: Head; revisions: Past[] } };
export type Reading = {
  field: string; key?: string; value?: Value; state: "recorded" | "reported" | "conflict" | "empty" | "unknown";
  evidence: string; asOf?: string; until?: string; recordedAt?: string; confirmedBy?: string;
};
export type Row = {
  ref: string; matches: boolean; partial: boolean; missing: string[]; values: Reading[];
  origins: { kind: string; status: string; revision?: string; updatedAt?: string }[];
};
export type Page = { rows: Row[]; at: string; matched: number; next?: string; partial: boolean; note?: string; people?: Record<string, string> };
export type Result = Page & { head: Head; fields: Field[] };
export type Change = { scope: Scope; topic?: string; base?: string; draft?: Draft; pause?: true; restore?: string };
export type Trial = {
  plan: { draft: Draft; scope: Scope; enabled: boolean; seal: string; added: string[]; lost: string[] };
  fields?: Field[]; sample: Page | null; existing: Head[]; blocker: string | null;
};
export type Request = { kind: string; id: string; state: string; version: string };
export const scopeName = { space: "空间共享", personal: "仅自己" };
export const roots = { items: "事项和流程", definitions: "数据口径", pages: "知识页", records: "补充记录" };
export const base = (space: string) => "/api/topics/" + encodeURIComponent(space);
export const shortTime = (at: string) => fmt(at, { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
export const labelOf = (fields: Field[], id: string) => fields.find(f => f.field === id.split("#")[0])?.label ?? id.split("#")[0];
export const operations: Record<string, string> = {
  known: "有值", missing: "未填或待核实", contains: "包含", eq: "等于", in: "属于", from: "不早于或不小于", through: "不晚于或不大于", withinDays: "未来几天内",
};
export const ops = (f?: Field) => {
  const list = ["known", "missing"];
  if (f?.compare?.includes("contains")) list.push("contains");
  if (f?.compare?.includes("eq")) list.push("eq", "in");
  if (f?.compare?.includes("range")) list.push("from", "through", ...(f.type === "date" ? ["withinDays"] : []));
  return list.map(value => ({ label: operations[value], value }));
};
export function available(group: Group, d: Draft): Field[] {
  const fields = group.fields.filter(f => f.kind === d.root || d.root === "items" && f.kind === "flows" || d.link && f.kind === "items");
  return [...(d.model?.fields ?? []).map(f => {
    const type: Field["type"] = f.type === "instant" || f.type === "date" ? "date" : f.type === "number" ? "number"
      : f.type === "boolean" ? "boolean" : ["person", "item"].includes(f.type) ? "reference" : "text";
    return { ...f, field: "records." + f.id, kind: "records", type,
      compare: ["eq", ...(["date", "number"].includes(type) ? ["range"] : type === "text" ? ["contains"] : [])] };
  }), ...fields];
}
export const phrase = (r: Rule, fields: Field[]) => [labelOf(fields, r.field), operations[r.op], Array.isArray(r.value) ? r.value.join("、") : r.value].filter(x => x !== undefined).join(" ");
export function ruleValue(r: Rule, input: string, f?: Field) {
  const read = (raw: string) => {
    const s = raw.trim();
    if (!s) return "";
    if (r.op === "withinDays" || f?.type === "number") return Number.isFinite(+s) ? +s : s;
    if (f?.type === "boolean") return s === "是" || s === "true" ? true : s === "否" || s === "false" ? false : s;
    return s;
  };
  return r.op === "in" ? input.split(/[,，、]/).map(read) : read(input);
}
export const askFor = (space: string, draft: string) => ({ path: "/ask", query: { space, draft } });
