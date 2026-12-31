import { z } from "zod";
import { all, dbTurn, one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { backupOnly, relayOnly } from "../../../kernel/base/node-mode.ts";
import { check, type View } from "../access.ts";
import { candidates, page, prepare } from "../read.ts";
import { digest, id, query, spaceArg } from "../schema.ts";
import { current, type Head } from "../store.ts";

export const watchSettings = z.strictObject({
  fields: z.array(z.string().regex(/^[a-z]+\.[\w-]{1,60}$/)).min(1).max(16),
  refs: query.shape.refs,
  review: z.strictObject({
    field: z.string().min(1).max(80),
    days: z.int().min(0).max(3660), onlyOpenItem: z.boolean(),
  }).optional(),
});
export const watchQuery = z.strictObject({ space: spaceArg, topic: id });
export const watchChange = watchQuery.extend({ revision: id, base: id.optional(), settings: watchSettings.nullable() });
export const watchSigned = watchChange.extend({ seal: z.string().regex(/^[0-9a-f]{64}$/) });
export type Policy = z.infer<typeof watchSettings>;
export type Input = z.infer<typeof watchChange>;
export type Signed = z.infer<typeof watchSigned>;
export type Watch = {
  id: string; topic_id: string; user_id: string; topic_revision: string; version: string;
  settings: string; enabled: number; started_at: string; updated_at: string;
  scanned_at: string | null; cursor_ref: string | null; next_scan: string | null; issue: string | null; proposal_id: string;
};
export type Point = {
  id: string; watch_id: string; object_ref: string; initial: number;
  seen: string | null; seen_at: string | null; done: string | null; done_at: string | null;
  digest: string | null; changes: string | null; notice: string | null; notice_at: string | null; due_key: string | null; due_at: string | null;
  issue: string | null; attempts: number; retry_at: string | null;
};

export async function watchOf(ctx: View, topic: string) {
  if (!ctx.private || ctx.readers.length !== 1) throw new HttpError(403, "订阅只在自己的会话中可见");
  const head = await current(ctx, topic);
  const watch = await one<Watch>(ctx.app.db, "select * from topic_watches where user_id=? and topic_id=?", ctx.viewer, topic);
  return { head, watch };
}

export const points = (ctx: View, watchId: string) =>
  all<Point>(ctx.app.db, "select * from topic_checks where watch_id=? order by object_ref", watchId);

export function plan(ctx: View, head: Head, policy: Policy) {
  if (!head.enabled || backupOnly(ctx.app) || relayOnly(ctx.app)) throw new HttpError(409, "当前设备或专题未启用，暂不能维护");
  const { draft } = head, { review, fields } = policy;
  const p = prepare(ctx, draft, head.scope);
  const selected = new Set(fields);
  if (selected.size !== fields.length || fields.some(f => !draft.columns.some(c => c.field === f)))
    throw new HttpError(400, "只能订阅当前专题内的字段，每个字段选一次");
  if (review) {
    const target = p.fields.find(x => x.field === review.field);
    if (!selected.has(review.field) || target?.type !== "date")
      throw new HttpError(400, "请从订阅字段中选择一个要到期复查的日期");
    if (review.onlyOpenItem && (draft.root !== "items" && !draft.link || !draft.columns.some(c => c.field === "items.status")))
      throw new HttpError(400, "只复查未结束的事项，需要在专题里显示事项状态");
  }
  const read = new Set([...selected, ...(draft.where ?? []).map(r => r.field),
    draft.model ? "records." + draft.model.identity : draft.root + ".title"]);
  if (review?.onlyOpenItem) read.add("items.status");
  const needed = p.fields.filter(f => read.has(f.field));
  if (!needed.some(f => f.kind === draft.root)) needed.push(p.fields.find(f => f.kind === draft.root)!);
  p.fields = needed;
  for (const [kind, values] of p.picks) {
    const keep = values.filter(id => needed.some(f => f.kind === kind && f.id === id));
    if (keep.length) p.picks.set(kind, keep);
    else p.picks.delete(kind);
  }
  return p;
}

export function previewWatch(ctx: View, input: Input) {
  return dbTurn(async () => {
    const { space, topic, revision, settings, base } = input;
    if (space !== ctx.space) throw new HttpError(403, "专题空间不一致");
    const { head, watch } = await watchOf(ctx, topic);
    if (head.revision !== revision || watch?.version !== base) throw new HttpError(409, "专题或订阅有新版本，请重新查看");
    if (!settings && !watch?.enabled) throw new HttpError(409, "还没有开启维护");
    await check(ctx, head.scope, !!settings);
    const p = settings && plan(ctx, head, settings);
    const refs = settings && await candidates(ctx, head.draft, head.scope, settings.refs);
    if (refs && settings?.refs && settings.refs.length !== refs.refs.length) throw new HttpError(409, "指定的部分记录不可见或有重复，请核实范围");
    if (refs?.partial) throw new HttpError(409, "可选范围超过 500 条，请先用 refs 指定需要跟踪的记录");
    const sample = p && refs?.refs.length ? await page(p, { preview: true, limit: 3, refs: refs.refs.slice(0, 3) }) : null;
    const seal = digest([ctx.viewer, space, topic, revision, base, settings, refs?.refs.slice().sort(), sample?.rows]);
    return {
      seal, name: head.draft.name, count: refs?.refs.length ?? 0, sample,
      dueLabel: p?.fields.find(f => f.field === settings?.review?.field)?.label,
      fields: p?.fields.filter(f => settings?.fields.includes(f.field)).map(f => f.label) ?? [],
      costs: { models: 0, messages: 0, businessWrites: 0 },
      note: settings ? "先以可见存量为起点。之后只在本机核对变化和约定时间，结果只对本人可见，不调用模型或外发。" : "停止本人在本机的核对。原专题、事项和其他人的选择不变。",
    };
  });
}
export async function verify(ctx: View, input: Signed) {
  const result = await previewWatch(ctx, input);
  if (input.seal !== result.seal) throw new HttpError(409, "专题范围、来源或订阅有变，请重新试算");
  return result;
}
