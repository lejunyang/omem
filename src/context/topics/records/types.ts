import { z } from "zod";
import { HttpError, sha256, stableJson } from "../../../core/util.ts";
import type { ObjectField } from "../../../kernel/modules/context-shape.ts";

const token = z.string().regex(/^[a-z][a-zA-Z0-9_-]{0,39}$/);
const phrase = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/);
export const spec = z.strictObject({
  id: token, label: phrase(40), meaning: phrase(160),
  type: z.enum(["text", "enum", "number", "date", "instant", "boolean", "item", "person"]),
  many: z.boolean().optional(), unit: phrase(32).optional(),
  choices: z.array(phrase(64)).min(2).max(30).optional(),
  role: phrase(60).optional(),
});
export const entityModel = z.strictObject({
  id: token, label: phrase(60), identity: token, fields: z.array(spec).min(1).max(16),
});
export type Spec = z.infer<typeof spec>;
export type Model = z.infer<typeof entityModel>;

export function checkModel(m: Model) {
  const names = new Set(m.fields.map(f => f.id));
  const key = m.fields.find(f => f.id === m.identity);
  if (!key || key.many || key.type !== "text" || names.size !== m.fields.length)
    throw new HttpError(400, "需要一个单值文本标识，每个字段编号都要唯一");
  for (const f of m.fields) {
    if (f.unit && f.type !== "number" || (f.type === "person") !== !!f.role ||
      !!f.choices !== (f.type === "enum") || f.choices && new Set(f.choices).size !== f.choices.length)
      throw new HttpError(400, "仅数值可填单位。人选要指定职责，枚举要给出不重复的取值");
  }
  return key;
}

const stamp = (v: unknown) => sha256(stableJson(v));
export const semantic = ({ label: _, ...f }: Spec) => stamp({ ...f, many: !!f.many, choices: f.choices?.slice().sort() });
export const familyOf = (m: Model) => stamp([m.id, semantic(checkModel(m))]);
export const identityOf = (v: string) => stamp(v.normalize("NFKC").trim());
export const valueType = (t: Spec["type"]): ObjectField["type"] =>
  t === "enum" ? "text" : t === "instant" ? "date" : t === "item" || t === "person" ? "reference" : t;

export function extraFields(m: Model) {
  checkModel(m);
  return m.fields.map(f => {
    const type = valueType(f.type);
    const compare: ObjectField["compare"] = type === "date" || type === "number" ? ["eq", "range"]
      : type === "text" ? ["eq", "contains"] : ["eq"];
    return { field: "records." + f.id, id: f.id, kind: "records", label: f.label, type, tool: "read_source",
      change: "confirm" as const, compare, unit: f.unit, many: f.many, semantic: semantic(f), definition: f.meaning };
  });
}

/** Only the question and the schema belong in a template. Never a person's item, receipt or contact. */
export const warranty: Model = {
  id: "equipment", label: "个人设备", identity: "serial",
  fields: [
    { id: "serial", label: "设备标识", meaning: "最初凭据中能单独确定一件物品的序列号或物品编号", type: "text" },
    { id: "model", label: "型号", meaning: "凭据列出的型号，不能用作唯一编号", type: "text" },
    { id: "since", label: "保修开始", meaning: "凭据写明的保修首日", type: "date" },
    { id: "through", label: "保修到期", meaning: "凭据写明的最后一个保修日", type: "date" },
    { id: "replacement", label: "换机后编号", meaning: "换机凭据明确列出的现用编号", type: "text" },
    { id: "repair", label: "维修事项", meaning: "这台设备正在处理的维修事项", type: "item" },
  ],
};
