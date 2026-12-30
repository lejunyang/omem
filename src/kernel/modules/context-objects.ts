import type { App } from "../../core/app.ts";

/** Public field ids are independent of storage column names and display labels. */
export type ObjectField = {
  id: string;
  label: string;
  type: "text" | "number" | "date" | "reference" | "boolean";
  many?: boolean;
  /** Restricted to one authorized person in a private view, even when the object itself is shared. */
  personal?: boolean;
  unit?: string;
  /** A typed edge. The target is read again with the same audience. */
  target?: string;
  compare?: readonly ("eq" | "range" | "contains")[];
  change: "read" | "source" | "propose" | "confirm";
};
export type ObjectDeclaration = {
  tool: string;
  ref: string;
  fields: readonly ObjectField[];
  /** Identifiers in addition to an exact reference. */
  byName?: boolean;
  key?: string;
  history: boolean;
  changes: "revision" | "none";
};

export type ObjectAudience = {
  app: App;
  /** Everyone who will see the answer. The provider must check the intersection. */
  readers: readonly string[];
  spaces: readonly string[] | null;
};
export type ObjectQuery = {
  kind: string;
  where: { ref: string; name?: never } | { name: string; ref?: never };
  fields?: readonly string[];
  /** An exact key within a document or a flow, such as a column name or a stage id. */
  key?: string;
  revision?: string;
  /** Business time and knowledge cutoff are different constraints. */
  effectiveAt?: string;
  knownAt?: string;
};
export type FieldValue = {
  field: string;
  key?: string;
  value?: string | number | boolean;
  state: "recorded" | "reported" | "conflict" | "empty" | "unknown";
  /** A reference to the original passage or record, never an extracted copy. */
  evidence: string;
  asOf?: string;
  until?: string;
  confirmedBy?: string;
};
export type ObjectRecord = {
  ref: string;
  spaceId: string;
  revision: string;
  updatedAt: string;
  values: FieldValue[];
  missing?: string[];
  partial?: boolean;
};
export type ObjectResult = {
  status: "found" | "candidates" | "unavailable" | "off" | "unknown-history" | "changed" | "unsupported";
  records: ObjectRecord[];
  partial?: boolean;
};
export type ObjectInput = ObjectAudience & { query: ObjectQuery; fields: readonly string[] };
export type ObjectReader = {
  read: (input: ObjectInput) => Promise<ObjectResult>;
  history?: (input: ObjectInput) => Promise<ObjectResult>;
};
export const missingObject = (status: Exclude<ObjectResult["status"], "found" | "candidates"> = "unavailable"): ObjectResult =>
  ({ status, records: [] });

export function validateObject(kind: string, spec: ObjectDeclaration, tools: readonly string[], has: (target: string) => boolean) {
  const fail = (message: string) => { throw new Error(`context 种类 ${kind} 的对象声明${message}`); };
  if (!tools.includes(spec.tool)) fail(`引用了未声明的读工具 ${spec.tool}`);
  if (!spec.ref || !spec.fields.length) fail("缺少引用或字段");
  const ids = new Set<string>();
  for (const f of spec.fields) {
    if (!/^[a-z][\w-]*$/.test(f.id) || !f.label.trim()) fail(`字段无效 ${f.id}`);
    if (ids.has(f.id)) fail(`重复字段 ${f.id}`);
    ids.add(f.id);
    if (f.target && (f.type !== "reference" || !has(f.target))) fail(`字段 ${f.id} 关系目标无效 ${f.target}`);
    if (f.compare?.includes("range") && f.type !== "date" && f.type !== "number") fail(`字段 ${f.id} 不支持区间`);
    if (f.compare?.includes("contains") && f.type !== "text") fail(`字段 ${f.id} 不支持文本匹配`);
  }
}
