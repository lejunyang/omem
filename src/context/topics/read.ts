import { dbTurn } from "../../core/db.ts";
import { findUser } from "../../core/users.ts";
import { seqEvery } from "../../core/seq.ts";
import { HttpError, now } from "../../core/util.ts";
import type { FieldValue, ObjectQuery, ObjectResult } from "../../kernel/modules/context-objects.ts";
import { readObjects } from "../../kernel/modules/context-reads.ts";
import { itemAccess, itemScope } from "../items/access.ts";
import { findItem, listItems } from "../items/store.ts";
import { readableDefinitions } from "../metrics/definitions.ts";
import { check, checkProvider, type View } from "./access.ts";
import { compile, consumer, digest, type Audience, type Definition, type Query } from "./schema.ts";
import { familyOf, semantic, valueType } from "./records/types.ts";
import { recordRefs } from "./records/reader.ts";
import { current } from "./store.ts";
import { satisfies } from "./where.ts";

export type Bounds = Partial<Pick<Query, "knownAt" | "effectiveAt" | "refs">>;
export type Row = {
  ref: string; matches: boolean; partial: boolean;
  origins: { kind: string; status: ObjectResult["status"]; revision?: string; updatedAt?: string }[];
  values: FieldValue[]; missing: string[];
};
type Source = { refs: string[]; partial: boolean };

/** Apply the scope before choosing samples. Team previews never depend on private records. */
export async function candidates(ctx: View, d: Definition, level: Audience, refs?: string[]): Promise<Source> {
  const { app, space, readers } = ctx;
  const personal = level === "personal";
  const max = 500;
  const requested = refs && [...new Set(refs)];
  if (d.model) {
    const ids = await recordRefs(ctx, familyOf(d.model), personal, requested);
    return { refs: ids.slice(0, max), partial: ids.length > max };
  }
  if (d.root === "pages") {
    const { readablePageRefs } = await import("../wiki/outline/inspection.ts");
    const ids = await readablePageRefs({ app, readers, spaces: [space] }, space);
    return { refs: requested ? requested.filter(r => ids.includes(r)) : ids.slice(0, max), partial: !requested && ids.length > max };
  }
  if (d.root === "definitions") {
    const entries = (await readableDefinitions(app, [space], readers)).filter(x => personal || !x.restricted);
    const ids = entries.map(x => "src:" + x.id);
    return { refs: requested ? requested.filter(r => ids.includes(r)) : ids.slice(0, max), partial: !requested && ids.length > max };
  }
  if (requested) {
    const ids: string[] = [];
    for (const r of requested) {
      if (!r.startsWith("item:")) continue;
      const item = await findItem(app, r.slice(5));
      if (item?.spaceId === space && (personal || !item.visibility) && await seqEvery(readers, id => itemAccess(app, id, item, "read"))) ids.push(r);
    }
    return { refs: ids, partial: false };
  }
  const first = await itemScope(app, readers[0], [space]);
  const also = readers[1] ? await itemScope(app, readers[1], [space]) : undefined;
  const rows = await listItems(app, { ...first, also, spaceId: space, openClasses: true, limit: max + 1 });
  return { refs: rows.slice(0, max).filter(i => personal || !i.visibility).map(i => "item:" + i.id), partial: rows.length > max };
}

export type Prepared = ReturnType<typeof prepare>;
export function prepare(ctx: View, d: Definition, level: Audience) {
  checkProvider(ctx, d.root);
  const fields = compile(d, level);
  const picks = new Map<string, string[]>([[d.root, []]]);
  for (const f of fields) {
    if (!picks.has(f.kind)) picks.set(f.kind, []);
    picks.get(f.kind)!.push(f.id);
  }
  if (d.model && (picks.has("items") || d.model.fields.some(f => f.type === "item" && picks.get("records")?.includes(f.id))))
    checkProvider(ctx, "items");
  return { ctx, d, level, picks, fields };
}

export type Cache = Map<string, ObjectResult>;
/** Caller scopes the cache to one reader set in one database turn. No raw result crosses turns. */
export async function inspect(p: Prepared, ref: string, bounds: Bounds, at: number, cache?: Cache): Promise<Row | undefined> {
  const { ctx, level, d, picks } = p;
  const origins: Row["origins"] = [], values: FieldValue[] = [];
  let partial = false;
  let linked: string | undefined;
  for (const [kind, fields] of picks) {
    if (kind === "items" && d.model && !linked) {
      origins.push({ kind, status: "unavailable" });
      partial = true;
      continue;
    }
    const model = kind === "records" ? d.model : undefined;
    const specs = model?.fields.filter(f => fields.includes(f.id) || f.id === d.link);
    const q: ObjectQuery = { kind: model ? "topics" : kind,
      fields: specs ? [...new Set(specs.map(f => valueType(f.type)))] : fields,
      where: { ref: kind === "items" && linked ? linked : ref },
      key: model ? familyOf(model) : kind === "flows" ? d.stage : kind === "definitions" ? d.column : undefined,
      effectiveAt: bounds.effectiveAt, knownAt: bounds.knownAt };
    const k = cache && digest([ctx.space, ctx.readers, level, { ...q, fields: q.fields?.slice().sort() }]);
    let result = k ? cache!.get(k) : undefined;
    if (!result) {
      [result] = await readObjects({ app: ctx.app, readers: ctx.readers, spaces: [ctx.space], via: consumer, personal: level === "personal" }, [q]);
      if (k) cache!.set(k, result);
    }
    const entry = result.status === "found" && result.records.length === 1 ? result.records[0] : undefined;
    if (kind === d.root && !entry) return;
    origins.push({ kind, status: result.status, revision: entry?.revision, updatedAt: entry?.updatedAt });
    if (entry) for (const v of entry.values) {
      if (!specs) { values.push({ ...v, field: kind + "." + v.field }); continue; }
      const [meaning, fact] = v.key?.split(":") ?? [];
      const spec = specs.find(f => semantic(f) === meaning);
      if (!spec) continue;
      if (spec.id === d.link && v.state === "recorded" && typeof v.value === "string") linked = v.value;
      if (fields.includes(spec.id)) values.push({ ...v, field: "records." + spec.id, key: fact });
    }
    if (!entry || result.partial || entry.partial) partial = true;
  }
  const missing = p.fields.filter(f => !values.some(v => v.field === f.field && v.value !== undefined)).map(f => f.field);
  return { ref, matches: satisfies(d, values, at, ctx.app.config.timezone), partial: partial || !!missing.length, origins, values, missing };
}

export async function page(p: Prepared, opts: Bounds & { limit: number; cursor?: string; preview?: boolean; revision?: string }) {
  const { ctx, d, level } = p;
  if (!d.model && (opts.knownAt || opts.effectiveAt))
    throw new HttpError(409, "这些来源不能还原指定时间的历史，请查看原记录的版本");
  const { refs, partial } = await candidates(ctx, d, level, opts.refs);
  const basis = digest([ctx.space, ctx.readers, level, d, opts.revision, opts.knownAt, opts.effectiveAt, refs]);
  const [saved, n] = opts.cursor?.split(".") ?? [basis, "0"];
  const start = Number(n), rows: Row[] = [];
  if (basis !== saved || !Number.isSafeInteger(start) || start < 0 || start > refs.length)
    throw new HttpError(409, "记录或范围已变，请从头查询");
  let i = start;
  const at = now();
  for (; i < refs.length && rows.length < opts.limit && i - start < 60; i++) {
    const row = await inspect(p, refs[i], opts, Date.parse(at));
    if (row && (opts.preview || row.matches)) rows.push(row);
  }
  const next = i < refs.length ? basis + "." + i : undefined;
  const people: Record<string, string> = Object.create(null);
  for (const v of rows.flatMap(r => r.values)) {
    const person = typeof v.value === "string" && (["items.owner", "items.promiser", "flows.reviewer", "flows.assignee"].includes(v.field)
      ? v.value : v.field.startsWith("records.") && d.model?.fields.some(f => "records." + f.id === v.field && f.type === "person") && v.value.startsWith("member:") ? v.value.slice(7) : undefined);
    for (const id of [person, v.confirmedBy]) if (id && !people[id]) {
      const user = await findUser(ctx.app, id);
      if (user) people[id] = user.name;
    }
  }
  return { at, rows, people, matched: rows.filter(r => r.matches).length, next, partial: partial || !!next || rows.some(r => r.partial),
    ...(partial && { note: "这里只检查第一批记录。可以用原工具找到具体编号后按 refs 查。" }) };
}

export function readTopic(ctx: View, q: Query) {
  return dbTurn(async () => {
    if (ctx.space !== q.space) throw new HttpError(403, "专题空间不一致");
    const head = await current(ctx, q.topic);
    await check(ctx, head.scope);
    if (!head.enabled || q.base && head.revision !== q.base) throw new HttpError(409, "专题已停用或换版，请重新打开");
    const p = prepare(ctx, head.draft, head.scope);
    const result = await page(p, { ...q, revision: head.revision, limit: q.limit ?? 8 });
    return { head, fields: p.fields, ...result };
  });
}
