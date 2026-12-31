import { z } from "zod";
import { one } from "../../../core/db.ts";
import { seqEvery } from "../../../core/seq.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError, sha256, stableJson } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { readableSourceIdsFor, spacesWithCapabilityFor } from "../../../kernel/identity/visibility/readers.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { readObjects } from "../../../kernel/modules/context-reads.ts";
import { findItem } from "../../items/store.ts";
import { suppressed } from "../../search/objects/catalog.ts";
import { notesOf } from "../../sources/intake/attention.ts";
import { expired } from "../../sources/products/links.ts";
import { getSource, sourceText } from "../../sources/store.ts";
import type { View } from "../access.ts";
import type { Spec } from "./types.ts";

const exact = /^src:([\w-]+)#L([1-9]\d{0,7})(?:-L?([1-9]\d{0,7}))?$/;
export const excerpt = z.strictObject({
  ref: z.string().max(170).regex(exact), quote: z.string().min(1).max(320).regex(/^[^\u0000-\u001f\u007f]+$/),
  target: z.string().regex(/^(item|member):[\w-]{1,140}$/).optional(),
});
export type Excerpt = z.infer<typeof excerpt>;
export type Proof = { ref: string; start: number; length: number; revision: string; target?: string };
export type Value = string | number | boolean;
export const sourceOf = (ref: string) => exact.exec(ref)?.[1];
export const mark = (x: unknown) => sha256(stableJson(x));

/** A fact retains a selection, never a second copy of a receipt, serial number or date. */
async function passage(ctx: View, ref: string, personal: boolean) {
  const match = exact.exec(ref), { app, readers, space } = ctx;
  if (!match || !contextActive("sources") || !readers.length) return;
  const [, id, n, end] = match;
  const lo = Number(n), hi = Number(end || n);
  if (lo > hi || hi - lo >= 12) return;
  const allowed = await spacesWithCapabilityFor(app, readers, "sources.view");
  if (allowed && !allowed.includes(space)) return;
  if (!(await readableSourceIdsFor(app, readers, [id], space)).has(id)) return;
  const source = await getSource(app, id);
  if (source.id !== id || source.spaceId !== space || source.deletedAt || source.attention === "ignore" ||
      source.level?.level === "ignore" || closedClassOf("sources", source) ||
      ["conversation", "code"].includes(source.kind) || !personal && source.visibility && source.visibility !== "space" ||
      source.kind === "work" && await expired(app, source)) return;
  if (await one(app.db, "select 1 from erasure_items where kind='source' and ref=? and state in ('rewrite','masked')", id)) return;
  if (suppressed({ meta: JSON.stringify(source.meta) }, (await notesOf(app, [id])).get(id))(lo, hi)) return;
  const lines = (await sourceText(app, id)).split("\n");
  if (hi > lines.length) return;
  const text = lines.slice(lo - 1, hi).join("\n");
  return { text, revision: mark([space, id, source.hash, source.updatedAt, source.capturedAt, text]) };
}

async function targetValue(ctx: View, kind: Spec["type"], quote: string, personal: boolean, target?: string) {
  if (kind === "item") {
    if (!target?.startsWith("item:") || ctx.tools && !ctx.tools.has("read_item")) return;
    if (!personal && (await findItem(ctx.app, target.slice(5)))?.visibility === "private") return;
    const [item] = await readObjects({ app: ctx.app, readers: ctx.readers, spaces: [ctx.space], via: { consumer: "topics.view" } },
      [{ kind: "items", where: { ref: target }, fields: ["title"] }]);
    if (item.status !== "found") return;
    const name = item.records[0].values[0]?.value;
    if (quote === name || quote === target || quote === target.slice(5)) return target;
  } else if (kind === "person") {
    if (!target?.startsWith("member:")) return;
    const user = await findUser(ctx.app, target.slice(7));
    if (!activeUser(user) || user.role === "observer" || !await can(ctx.app, user.id, "space.read", ctx.space)) return;
    if (!await seqEvery(ctx.readers, reader => can(ctx.app, reader, "space.read", ctx.space))) return;
    if (quote === target || quote === user.id || quote === user.name) return target;
  }
  return;
}

async function parse(ctx: View, t: Spec["type"], word: string, personal: boolean, target?: string): Promise<Value | undefined> {
  if (!word || word !== word.trim()) return;
  if (t === "item" || t === "person") return targetValue(ctx, t, word, personal, target);
  if (target) return;
  if (t === "number") return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(word) && Number.isFinite(+word) ? +word : undefined;
  if (t === "boolean") return ["是", "true"].includes(word) ? true : ["否", "false"].includes(word) ? false : undefined;
  if (t === "date") return z.iso.date().safeParse(word).success ? word : undefined;
  if (t === "instant") return z.iso.datetime({ offset: true }).safeParse(word).success ? word : undefined;
  return word;
}

export async function locate(ctx: View, f: Spec, input: Excerpt, personal: boolean) {
  const { ref, quote, target } = input;
  const p = await passage(ctx, ref, personal);
  if (!p) throw new HttpError(409, "凭据已变或这次看不到。请选同空间可核实的材料原文行段");
  const start = p.text.indexOf(quote);
  if (start < 0 || p.text.indexOf(quote, start + 1) >= 0) throw new HttpError(400, "引用行段里需要恰好一处原值，请缩小范围");
  if (f.unit && !p.text.slice(start + quote.length).trimStart().startsWith(f.unit))
    throw new HttpError(400, "原文数值后没有对应的单位，请核对");
  const value = await parse(ctx, f.type, quote, personal, target);
  if (value === undefined || f.choices && !f.choices.includes(quote))
    throw new HttpError(400, `${f.label} 的原值不符合类型、可选项或引用目标`);
  const proof: Proof = { ref, start, length: quote.length, revision: p.revision, target };
  return { proof, value };
}

export async function reread(ctx: View, proof: Proof, type: Spec["type"], personal: boolean) {
  const p = await passage(ctx, proof.ref, personal);
  if (!p || p.revision !== proof.revision) return;
  const quote = p.text.slice(proof.start, proof.start + proof.length);
  if (quote.length !== proof.length) return;
  return parse(ctx, type, quote, personal, proof.target);
}
