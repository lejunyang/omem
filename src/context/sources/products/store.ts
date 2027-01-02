import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { HttpError, json, now, sameJson } from "../../../core/util.ts";
import { isCatalogPath, isDefinitionPath } from "../../metrics/definitions.ts";
import { indexItems } from "../../search/rows/store.ts";
import type { Source } from "../store.ts";
import { manifestSchema, mergeProduct, type Manifest, type ProductInput } from "./manifest.ts";
import { verifyLinks } from "./links.ts";

type Row = { first_run: string | null; first_at: string | null; last_run: string | null; last_at: string; manifest: string | null };
export type Product = Omit<Row, "manifest"> & { manifest: Manifest | null };

/** Sidecar data belongs to this incarnation, even when a previous file at the same path had the same content. */
export async function productOf(app: App, source: Source): Promise<Product | undefined> {
  const row = await one<Row>(app.db, `select first_run,first_at,last_run,last_at,manifest from work_products
    where source_id=? and source_hash=? and writes=?`, source.id, source.hash, Number(source.meta.writes ?? 0));
  if (!row) return;
  return { ...row, manifest: decode(row.manifest, source.spaceId) };
}

function decode(value: string | null, space: string) {
  const body = json<{ space?: string; data?: unknown } | null>(value, null);
  const m = manifestSchema.safeParse(body?.space === space ? body.data : undefined);
  return m.success ? m.data : null;
}

/** 各份产出眼下这一版写明要回答的问题和范围，没有写的是空的。里面的文件和运行引用不给。 */
export async function productTerms(app: App, ids: readonly string[]) {
  const rows = await all<{ id: string; space_id: string; updated_at: string; meta: string; writes: number; manifest: string }>(app.db,
    `select s.id,s.space_id,s.updated_at,s.meta,p.writes,p.manifest from work_products p join sources s on s.id=p.source_id and s.hash=p.source_hash
     where p.manifest is not null and s.kind='work' and s.deleted_at is null and s.id in (select value from json_each(?))`, JSON.stringify(ids));
  return rows.map(r => {
    const m = (json<{ writes?: number }>(r.meta, {}).writes ?? 0) === r.writes ? decode(r.manifest, r.space_id) : null;
    return { id: r.id, spaceId: r.space_id, at: r.updated_at, asks: m ? [m.question, m.scope] : [] };
  });
}

export async function prepareProduct(app: App, o: { space: string; uri: string; before?: Source; value?: ProductInput;
  readers?: readonly string[]; evidenceSpaces?: readonly string[] | null; process: boolean; base?: string | null }) {
  const current = o.before && await productOf(app, o.before);
  const original = current?.manifest ?? null;
  if (!o.value) {
    if (original && o.process) throw new HttpError(409, "带批次的成果不能改作过程记录，明细请另存后引用");
    return { current, manifest: original, changed: false };
  }
  if (o.before && !o.base) throw new HttpError(409, "更新批次请先读当前报告，把工作文件修订传给 base");
  if (o.process || isDefinitionPath(o.uri) || isCatalogPath(o.uri))
    throw new HttpError(400, "批次清单只写在成果文件上。口径条目、目录和过程记录由成果引用");
  const manifest = mergeProduct(original, o.value, !o.before);
  await verifyLinks({ app, readers: o.readers ?? [], spaces: [o.space], evidenceSpaces: o.evidenceSpaces }, o.before?.id, manifest, o.value);
  return { current, manifest, changed: !sameJson(original, manifest) };
}

/** In the source write transaction. Never guess the first run of an older file from its most recent edit. */
export async function saveProduct(app: App, s: Source, prior: Awaited<ReturnType<typeof prepareProduct>>,
  created: boolean, runId: string | null) {
  const at = now();
  const first = created ? runId : prior.current?.first_run ?? null;
  const firstAt = created ? at : prior.current?.first_at ?? null;
  await run(app.db, "delete from work_products where source_id=?", s.id);
  await run(app.db, `insert into work_products(source_id,source_hash,writes,first_run,first_at,last_run,last_at,manifest)
    values(?,?,?,?,?,?,?,?)`, s.id, s.hash, Number(s.meta.writes ?? 0), first, firstAt, runId, at,
    prior.manifest ? JSON.stringify({ space: s.spaceId, data: prior.manifest }) : null);
  await indexItems(app, "sources", [s.id]);
}
