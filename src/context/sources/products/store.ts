import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { HttpError, json, now, sameJson } from "../../../core/util.ts";
import { isCatalogPath, isDefinitionPath } from "../../metrics/definitions.ts";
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

/** Match only the current, readable incarnation. Never copy file or run references into search terms. */
export async function productTerms(app: App, space: string, readable: ReadonlyMap<string, number>) {
  const results = new Map<string, Pick<Manifest, "question" | "scope">>();
  if (readable.size) {
    const rows = await all<{ source_id: string; writes: number; manifest: string }>(app.db,
      `select p.source_id,p.writes,p.manifest from work_products p join sources s on s.id=p.source_id and s.hash=p.source_hash
       where p.manifest is not null and s.space_id=? and s.kind='work' and s.deleted_at is null`, space);
    for (const row of rows) {
      if (readable.get(row.source_id) !== row.writes) continue;
      const m = decode(row.manifest, space);
      if (m) results.set(row.source_id, { question: m.question, scope: m.scope });
    }
  }
  return results;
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
}
