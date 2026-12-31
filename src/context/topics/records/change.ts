import { z } from "zod";
import { one } from "../../../core/db.ts";
import { HttpError, now, zoneMidnight } from "../../../core/util.ts";
import { check, checkProvider, type View } from "../access.ts";
import { id, spaceArg, type Audience } from "../schema.ts";
import { current } from "../store.ts";
import { excerpt, locate, mark, reread, sourceOf, type Proof, type Value } from "./evidence.ts";
import { asOf, subject } from "./reader.ts";
import { familyOf, identityOf, semantic, type Model, type Spec } from "./types.ts";

const time = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
export const factChange = z.strictObject({
  space: spaceArg, topic: id, revision: id,
  record: z.string().regex(/^record:[\w-]{1,100}$/).optional(), base: id.optional(),
  from: time, until: time.optional(),
  changes: z.array(z.strictObject({ field: id, source: excerpt.optional(), replaces: z.array(id).min(1).max(24).optional() })).min(1).max(16),
});
export const confirmedChange = factChange.extend({ seal: z.string().regex(/^[a-f0-9]{64}$/) });
export type FactChange = z.infer<typeof factChange>;
export type Signed = z.infer<typeof confirmedChange>;
export type Entry = { field: string; proof?: Proof; hash?: string; replaces: string[] };
export type Plan = Omit<FactChange, "changes"> & {
  scope: Audience; family: string; changes: Entry[]; seal: string;
};
const normalized = (t: string, zone: string) => (t.length === 10 ? zoneMidnight(t, zone) : new Date(t)).toISOString();
const bad = (reason: string): never => { throw new HttpError(400, reason); };

async function target(ctx: View, input: Pick<FactChange, "space" | "topic" | "revision">) {
  if (input.space !== ctx.space) throw new HttpError(403, "目标空间不一致");
  const head = await current(ctx, input.topic);
  await check(ctx, head.scope, true);
  checkProvider(ctx, "records");
  if (!head.enabled || !head.draft.model || head.revision !== input.revision)
    throw new HttpError(409, "请选择当前启用且支持补充记录的专题");
  return { model: head.draft.model, scope: head.scope };
}

function field(model: Model, id: string) {
  return model.fields.find(f => f.id === id) ?? bad("请按专题的补充字段填写，已有字段仍由原工具修改");
}

export async function previewFacts(ctx: View, input: FactChange) {
  const { scope, model } = await target(ctx, input);
  const changes: Entry[] = [];
  for (const c of input.changes) {
    const f = field(model, c.field);
    const found = c.source && await locate(ctx, f, c.source, scope === "personal");
    changes.push({ field: f.id, proof: found?.proof, hash: found && mark(found.value), replaces: c.replaces ?? [] });
  }
  const p: Plan = { scope, space: ctx.space, topic: input.topic, revision: input.revision, family: familyOf(model), record: input.record, base: input.base,
    from: normalized(input.from, ctx.app.config.timezone), until: input.until && normalized(input.until, ctx.app.config.timezone), changes, seal: "" };
  const result = await review(ctx, p);
  p.seal = result.seal;
  return { ...result, plan: p };
}

/** Check every pointer, its declared field, interval, identity and proposed correction against the current record. */
export async function review(ctx: View, p: Plan) {
  const { model, scope } = await target(ctx, p);
  const personal = scope === "personal";
  if (p.scope !== scope || familyOf(model) !== p.family) throw new HttpError(409, "专题的适用范围或主体含义已变");
  if (!!p.record !== !!p.base || p.until && p.until <= p.from) bad("已有记录请带上修订，有效期的结束要晚于开始");
  const s = p.record ? await subject(ctx, p.record.slice(7), p.family, personal) : undefined;
  const latest = s && await asOf(ctx, s);
  if (s && (!latest || latest.record.revision !== p.base)) throw new HttpError(409, "原记录、依据或可见范围已变，请重看");
  const prior = s && await asOf(ctx, s, { effectiveAt: p.from });
  const proposed: { field: Spec; value?: Value; old: { value: Value; evidence: string; fact: string }[];
    replaces: string[]; evidence?: string; conflict: boolean }[] = [];
  const seen = new Set<string>(), replaced = new Set<string>(), distinct = new Set<string>();
  let identityHash = s?.identity_hash;
  for (const c of p.changes) {
    const f = field(model, c.field);
    if (!c.proof && !c.replaces.length || !f.many && seen.has(c.field)) bad("要提供原值或明确撤下的记录，单值字段一次只能填一条");
    const fingerprint = mark([f.id, c.proof, c.replaces.slice().sort()]);
    if (distinct.has(fingerprint)) bad("同一条依据不要重复添加");
    distinct.add(fingerprint);
    seen.add(c.field);
    const value = c.proof && await reread(ctx, c.proof, f.type, personal);
    if (c.proof && (value === undefined || mark(value) !== c.hash || f.choices && !f.choices.includes(String(value))))
      throw new HttpError(409, "原始凭据、权限或引用对象已变化，请重新预览");
    const old = (prior?.visible ?? []).filter(v => v.f.semantic === semantic(f)).map(v =>
      ({ value: v.value, evidence: v.evidence, fact: v.f.id }));
    for (const id of c.replaces) {
      if (!old.some(o => o.fact === id) || replaced.has(id)) throw new HttpError(409, "只能替换同一主体、字段和生效时间里仍有效的依据");
      replaced.add(id);
    }
    if (f.id === model.identity) {
      if (typeof value !== "string" || p.until || c.replaces.length) return bad("主体标识需有长期凭据，不可改成另一件物品");
      const key = identityOf(value);
      if (identityHash && key !== identityHash) throw new HttpError(409, "主体编号不一致，请另建或改选对应的记录");
      identityHash = key;
    }
    if (c.proof && prior?.visible.some(v => v.f.semantic === semantic(f) && v.f.value_hash === c.hash &&
        v.evidence === c.proof!.ref && v.f.from_at === p.from && (v.f.until_at ?? undefined) === p.until && !c.replaces.length))
      throw new HttpError(409, "这份凭据已在记录中");
    const conflict = !f.many && value !== undefined && old.some(o => !c.replaces.includes(o.fact) && o.value !== value);
    proposed.push({ field: f, value, old, replaces: c.replaces, evidence: c.proof?.ref, conflict });
  }
  if (!identityHash) throw new HttpError(400, "创建前请核对唯一编号。同名或同型号不能证明是同一件");
  if (!s && await one(ctx.app.db, "select id from topic_subjects where space_id=? and personal_by=? and family=? and identity_hash=?",
      ctx.space, personal ? ctx.viewer : "", p.family, identityHash)) throw new HttpError(409, "无法新建这个编号，请先按当前权限核对已有记录");
  const linked = new Set([...(latest?.visible ?? []).map(v => v.f.source_id),
    ...p.changes.filter(c => c.field === model.identity && c.proof).map(c => sourceOf(c.proof!.ref))]);
  const unlinked = [...new Set(p.changes.flatMap(c => c.proof && !linked.has(sourceOf(c.proof.ref)) ? [c.proof.ref] : []))];
  const seal = mark([{ ...p, seal: "" }, identityHash, s?.revision, proposed, unlinked]);
  if (p.seal && p.seal !== seal) throw new HttpError(409, "记录、依据或权限已变化，请重新预览");
  return { seal, identityHash, identityKey: semantic(field(model, model.identity)), subjectVersion: s?.revision,
    identity: latest?.visible.find(v => v.f.semantic === s?.identity_key)?.value ?? proposed.find(v => v.field.id === model.identity)?.value,
    proposed, unlinked, asOf: now(), writesOriginal: false, createsItem: false };
}
