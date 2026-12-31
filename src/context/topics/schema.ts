import { z } from "zod";
import { HttpError, sha256, stableJson } from "../../core/util.ts";
import type { ObjectField } from "../../kernel/modules/context-objects.ts";
import { checkModel, entityModel, extraFields, familyOf, semantic, warranty } from "./records/types.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { objectCatalog } from "../../kernel/modules/context-reads.ts";

export const text = (n: number) => z.string().trim().min(1).max(n).regex(/^[^\u0000-\u001f\u007f]+$/);
export const id = z.string().regex(/^[\w-]{1,100}$/);
const path = z.string().regex(/^[a-z][\w-]{0,40}\.[a-z][\w-]{0,60}$/);
const scalar = z.union([text(180), z.number(), z.boolean()]);
const column = z.strictObject({ field: path, label: text(40).optional() });
const condition = z.strictObject({
  field: path, op: z.enum(["eq", "in", "contains", "from", "through", "withinDays", "missing", "known"]),
  value: z.union([scalar, z.array(scalar).min(1).max(20)]).optional(),
});
export const definition = z.strictObject({
  name: text(72), question: text(360),
  root: z.enum(["items", "definitions", "pages", "records"]), model: entityModel.optional(), link: id.optional(), columns: z.array(column).min(1).max(16),
  where: z.array(condition).max(8).optional(),
  stage: text(90).optional(), column: text(150).optional(),
});
export type Definition = z.infer<typeof definition>;
export type Condition = z.infer<typeof condition>;
export const scope = z.enum(["personal", "space"]);
export type Audience = z.infer<typeof scope>;
export const spaceArg = z.string().min(1).max(180);
export const change = z.strictObject({
  space: spaceArg, scope,
  topic: id.optional(), base: id.optional(),
  draft: definition.optional(), template: id.optional(), restore: id.optional(),
  pause: z.literal(true).optional(),
});
export const sealed = change.extend({ seal: z.string().regex(/^[0-9a-f]{64}$/) });
export type Change = z.infer<typeof change>;
export type Sealed = z.infer<typeof sealed>;
export const query = z.strictObject({
  space: spaceArg, topic: id, base: id.optional(), refs: z.array(text(350).regex(/^(?:(?:item|src|record):[\w-]{1,140}|page:[^/\s]+\/[^#]+)$/)).min(1).max(20).optional(),
  limit: z.int().min(1).max(20).optional(), cursor: text(300).optional(),
  effectiveAt: z.iso.datetime({ offset: true }).optional(), knownAt: z.iso.datetime({ offset: true }).optional(),
});
export type Query = z.infer<typeof query>;
export const digest = (v: unknown) => sha256(stableJson(v));
export const consumer = { consumer: "topics.view" };

const fields = (...list: string[]) => list.map(field => ({ field }));
export const examples: Record<string, Definition> = {
  delivery: {
    name: "交付与验收", question: "谁在做，交付的是哪一版，谁确认了验收？", root: "items",
    columns: fields("items.title", "items.status", "items.owner", "flows.stage", "flows.assignee",
      "flows.deliverable", "flows.reviewer", "flows.acceptance"),
  },
  commitments: {
    name: "我的复查清单", question: "对方承诺何时完成，什么时候再核实？", root: "items",
    columns: fields("items.title", "items.due", "items.promiser", "items.promise", "items.review", "items.promiseState"),
    where: [{ field: "items.promise", op: "known" }],
  },
  warranty: {
    name: "设备保修", question: "这台设备的保修到哪天，最近一次维修还有没有办完？", root: "records",
    model: warranty, link: "repair", columns: fields("records.serial", "records.model", "records.since", "records.through",
      "records.replacement", "records.repair", "items.status"),
  },
  guide: {
    name: "知识页对照", question: "哪些说明能回答这个问题，分别适用于什么情况？", root: "pages",
    columns: fields("pages.title", "pages.question", "pages.usage", "pages.scope", "pages.warning"),
  },
  dictionary: {
    name: "口径核对", question: "这个字段用在哪里，要怎样筛选，有什么容易用错的地方？", root: "definitions",
    columns: fields("definitions.table", "definitions.column", "definitions.meaning", "definitions.usage",
      "definitions.question", "definitions.filter", "definitions.warning", "definitions.pending"),
  },
};

export function fieldList(level: Audience) {
  return objectCatalog(consumer).filter(o => o.kind !== "topics").flatMap(o => o.fields
    .filter(f => !f.personal || level === "personal")
    .map(f => ({ ...f, kind: o.kind, field: o.kind + "." + f.id, tool: o.tool })));
}

function checkCondition(c: Condition, f: ObjectField) {
  const fail = () => { throw new HttpError(400, `请核对 ${c.field} 的比较方式、类型和取值`); };
  const v = c.value;
  if (c.op === "missing" || c.op === "known") return v === undefined ? undefined : fail();
  if (c.op === "withinDays")
    return f.type === "date" && f.compare?.includes("range") && typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 3660 ? undefined : fail();
  const op = c.op === "in" ? "eq" : c.op === "from" || c.op === "through" ? "range" : c.op;
  if (!f.compare?.includes(op) || Array.isArray(v) !== (c.op === "in")) fail();
  for (const value of Array.isArray(v) ? v : [v]) {
    if (f.type === "date" ? typeof value !== "string" || !(z.iso.date().safeParse(value).success || z.iso.datetime({ offset: true }).safeParse(value).success)
      : f.type === "reference" || f.type === "text" ? typeof value !== "string" : typeof value !== f.type) fail();
  }
}

/** Stable semantic ids, never the column label, choose the provider and comparison. */
export function compile(d: Definition, level: Audience) {
  const schema = fieldList(level);
  if ((d.root === "records") !== !!d.model || d.link && !d.model?.fields.some(f => f.id === d.link && f.type === "item" && !f.many))
    throw new HttpError(400, "补充记录需要字段定义。关联事项要选单值的事项引用");
  if (d.model) {
    checkModel(d.model);
    if (!contextActive("sources") || !objectCatalog(consumer).some(c => c.kind === "topics")) throw new HttpError(409, "补充记录暂不可用");
    schema.push(...extraFields(d.model));
  }
  const available = schema.filter(f => f.kind === d.root || d.root === "items" && f.kind === "flows" ||
    d.root === "records" && d.link && f.kind === "items");
  const used = new Set(d.columns.map(c => c.field));
  if (used.size !== d.columns.length) throw new HttpError(400, "同一个字段只选一次");
  const labels = new Set<string>();
  for (const c of d.where ?? []) used.add(c.field);
  const selected = [...used].map(field => {
    const f = available.find(x => x.field === field);
    if (!f) throw new HttpError(409, `${field} 当前不可用，请核对来源、范围和开关`);
    const label = d.columns.find(x => x.field === field)?.label ?? f.label;
    if (labels.has(label)) throw new HttpError(400, "请给含义不同的列取不同名称");
    labels.add(label);
    return { ...f, label, meaning: f.label };
  });
  if (!selected.some(f => f.kind === d.root)) throw new HttpError(400, "至少选一个主对象的字段");
  if (d.stage && !selected.some(f => f.kind === "flows") || d.column && d.root !== "definitions")
    throw new HttpError(400, "只有流程能指定阶段，只有口径能指定字段名");
  for (const c of d.where ?? []) checkCondition(c, selected.find(f => f.field === c.field)!);
  return selected;
}

export function meaningOf(d: Definition) {
  const rules = (d.where ?? []).map(c => stableJson(Array.isArray(c.value) ? { ...c, value: [...new Set(c.value.map(stableJson))].sort() } : c));
  const records = d.model && [familyOf(d.model), d.model.fields.map(semantic).sort(), d.link];
  return digest([d.root, d.stage, d.column, d.columns.map(c => c.field).sort(), [...new Set(rules)].sort(), records]);
}

export function templates(level: Audience) {
  return Object.entries(examples).flatMap(([id, draft]) => {
    if (id === "warranty" && level !== "personal") return [];
    try { compile(draft, level); return [{ id, draft }]; }
    catch (e) { if (e instanceof HttpError && e.status === 409) return []; throw e; }
  });
}
