import { dbTurn } from "../../core/db.ts";
import { seqMap } from "../../core/seq.ts";
import { HttpError } from "../../core/util.ts";
import { consumerActive, contextActive } from "./context-state.ts";
import { contextConsumer, contextDeclaration, contextDeclarations, objectReader } from "./context-registry.ts";
import { missingObject, type FieldValue, type ObjectAudience, type ObjectField, type ObjectQuery, type ObjectResult } from "./context-objects.ts";

type Caller = { tool: string } | { consumer: string };
export type ObjectScope = ObjectAudience & { via: Caller; personal?: boolean };

function allowed(via: Caller, kind: string) {
  const object = contextDeclaration(kind)?.declaration.object;
  if (!object || !contextActive(kind) || !objectReader(kind)) return false;
  if ("tool" in via) return object.tool === via.tool;
  return consumerActive(via.consumer) && contextConsumer(via.consumer)?.consumer.reads.some(r => r.kind === kind);
}

export function objectCatalog(via: Caller) {
  return contextDeclarations().flatMap(({ declaration: d }) => {
    if (!allowed(via, d.id) || !d.object) return [];
    const fields = d.object.fields.filter(f => !f.target || allowed(via, f.target));
    return [{ kind: d.id, label: d.label, ...d.object, fields }];
  });
}

function validValue(v: FieldValue, f: ObjectField) {
  if (!v.evidence || (v.state === "empty" || v.state === "unknown" ? v.value !== undefined : v.value === undefined)) return false;
  if (v.value === undefined) return true;
  if (f.type === "number") return Number.isFinite(v.value);
  if (f.type === "boolean") return typeof v.value === "boolean";
  if (typeof v.value !== "string" || !v.value.trim()) return false;
  if (f.target && !v.value.startsWith(contextDeclaration(f.target)!.declaration.object!.ref + ":")) return false;
  return f.type !== "date" || Number.isFinite(Date.parse(v.value));
}

/** Providers intersect live permissions before matching, ranking and counting. Only declared values may leave here. */
async function resolve(scope: ObjectScope, query: ObjectQuery): Promise<ObjectResult> {
  const { via, readers, spaces } = scope, { kind } = query;
  if (!readers.length || readers.some(id => !id) || spaces?.length === 0) return missingObject();
  const spec = contextDeclaration(kind)?.declaration.object;
  const reader = objectReader(kind);
  if (!spec || !reader || !allowed(via, kind)) return missingObject("off");
  if (query.where.name !== undefined && !spec.byName || query.key !== undefined && !spec.key) return missingObject("unsupported");
  const historical = query.knownAt !== undefined || query.effectiveAt !== undefined;
  const read = historical ? reader.history : reader.read;
  if (!read) return missingObject("unknown-history");
  const publicFields = spec.fields.filter(f => !f.personal || scope.personal && readers.length === 1);
  const requested = new Set(query.fields ?? publicFields.map(f => f.id));
  const available = publicFields.filter(f => requested.has(f.id) && (!f.target || allowed(via, f.target)));
  const fields = available.map(f => f.id);
  if (!fields.length) return missingObject("unsupported");
  const result = await read({ app: scope.app, readers, spaces, fields, query, personal: !!scope.personal && readers.length === 1 });
  if (result.status !== "found" && result.status !== "candidates") return missingObject(result.status);
  if (!result.records.length) return missingObject();
  if (query.revision && (result.status !== "found" || result.records.some(r => r.revision !== query.revision)))
    return missingObject("changed");
  const records = result.records.map(r => {
    if (!r.ref.startsWith(spec.ref + ":") || !r.revision || !r.updatedAt || (spaces && !spaces.includes(r.spaceId)) ||
        query.where.ref && r.ref !== query.where.ref)
      throw new Error(`context 种类 ${kind} 返回了未请求的对象或缺少修订`);
    const counts = new Set<string>();
    const values = r.values.filter(v => fields.includes(v.field)).map(v => {
      const f = available.find(f => f.id === v.field)!;
      if (!validValue(v, f) || !f.many && counts.has(f.id)) throw new Error(`context 种类 ${kind} 字段 ${f.id} 返回值不符合声明`);
      counts.add(v.field);
      const { field, value, state, key, evidence, asOf, until, confirmedBy, recordedAt } = v;
      return { field, value, state, key, evidence, asOf, until, confirmedBy, recordedAt };
    });
    const missing = [...requested].filter(id => !counts.has(id));
    const partial = !!r.partial || !!missing.length || values.some(v => v.state === "unknown" || v.state === "conflict");
    return { ref: r.ref, spaceId: r.spaceId, revision: r.revision, updatedAt: r.updatedAt, values,
      ...(missing.length && { missing }), ...(partial && { partial }) };
  });
  return { status: result.status, records, ...(result.partial || records.some(r => r.partial) ? { partial: true } : {}) };
}

/** One consistent database turn. A missing source or disabled optional kind does not hide the other results. */
export function readObjects(scope: ObjectScope, queries: readonly ObjectQuery[]) {
  if (!queries.length || queries.length > 30) throw new HttpError(400, "一次查 1 到 30 个对象");
  return dbTurn(() => seqMap(queries, query => resolve(scope, query)));
}
