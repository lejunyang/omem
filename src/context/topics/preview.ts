import { dbTurn } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { check, type View } from "./access.ts";
import { semantic } from "./records/types.ts";
import { page, prepare } from "./read.ts";
import { digest, fieldList, meaningOf, templates, type Audience, type Change, type Definition, type Sealed } from "./schema.ts";
import { history, version, visible, type Plan } from "./store.ts";

export function catalog(ctx: View, topic?: string) {
  return dbTurn(async () => {
    const home = await check(ctx);
    const levels: Audience[] = [];
    if (ctx.private && ctx.readers.length === 1) levels.push("personal");
    if (home.level === "space") levels.push("space");
    const groups = levels.map(scope => ({ scope, fields: fieldList(scope), templates: templates(scope) }));
    return { groups, topics: await visible(ctx), ...(topic && { history: await history(ctx, topic) }) };
  });
}

function paths(d?: Definition) {
  return [...new Set([...(d?.columns ?? []), ...(d?.where ?? [])].map(c => {
    const extra = c.field.startsWith("records.") && d?.model?.fields.find(f => f.id === c.field.slice(8));
    const key = extra ? semantic(extra).slice(0, 12) : c.field.startsWith("flows.") ? d?.stage : c.field.startsWith("definitions.") ? d?.column : null;
    return c.field + (key ? "#" + key : "");
  }))];
}

/** Source versions are part of the receipt. Neither the receipt nor the proposal stores the samples. */
export function previewTopic(ctx: View, input: Change) {
  return dbTurn(async () => {
    const { scope, space, topic, base, restore, pause, template } = input;
    if (ctx.space !== space) throw new HttpError(403, "专题空间不一致");
    await check(ctx, scope);
    if ([restore, pause, template, input.draft].filter(Boolean).length !== 1 || (restore || pause || base) && !topic || topic && !base)
      throw new HttpError(400, "选一项操作。修改、停用或恢复已有专题时带上编号和当前修订");
    const list = (await visible(ctx)).filter(t => t.scope === scope);
    const prev = topic ? list.find(t => t.id === topic) : undefined;
    if (topic && (!prev || prev.revision !== base)) throw new HttpError(409, "找不到原修订，请重新选专题");
    if (pause && !prev?.enabled) throw new HttpError(409, "专题已停用");
    const d = input.draft ?? (restore && topic ? await version(ctx, topic, restore)
      : template ? templates(scope).find(t => t.id === template)?.draft : prev?.draft);
    if (!d) throw new HttpError(409, "当前范围不能套用这个模板，请先查看可选字段和模板");
    const meaning = meaningOf(d);
    const existing = list.filter(t => t.id !== topic &&
      (meaningOf(t.draft) === meaning || t.draft.name.normalize("NFKC").toLowerCase() === d.name.normalize("NFKC").toLowerCase()));
    const old = paths(prev?.draft), next = paths(d);
    const lost = old.filter(f => !next.includes(f)), added = next.filter(f => !old.includes(f));
    const p = pause ? null : prepare(ctx, d, scope);
    const sample = p && await page(p, { limit: 3, preview: true });
    const same = prev?.enabled && digest(prev.draft) === digest(d);
    const blocker = pause ? null : same ? "当前修订已经是这份定义"
      : existing.some(t => meaningOf(t.draft) === meaning) ? "相同字段和范围已经存在，请沿用、修改或恢复原专题"
        : existing.length ? "同名专题的字段或条件有差异，请先比较，再改名或更新原专题" : null;
    const enabled = !pause;
    const seal = digest([space, ctx.viewer, scope, topic, base, restore, d, enabled, p?.fields, sample?.rows, blocker, existing.map(t => t.revision)]);
    const plan: Plan = { space, scope, topic, base, draft: d, enabled, seal, restored: restore, lost, added };
    return {
      plan, before: prev, existing, blocker, fields: p?.fields, sample,
      affected: sample?.rows.map(row => ({ ref: row.ref, changedEvidence: added.filter(f => row.missing.includes(f.split("#")[0])) })),
      effects: { authority: scope === "personal" ? "本人" : "空间管理者", reads: p ? [...p.picks.keys()] : [],
        facts: 0, modelCalls: 0, actions: 0, maintenance: false, recipients: [] },
      note: "这是只读试算。保存后按用户当前的权限查询，尚未开启维护、发消息或修改原记录。",
    };
  });
}

export async function verify(ctx: View, input: Sealed) {
  await check(ctx, input.scope, true);
  const preview = await previewTopic(ctx, input);
  if (preview.blocker || preview.plan.seal !== input.seal)
    throw new HttpError(409, preview.blocker ?? "定义、来源修订或可见范围已变化，请重看预览");
  return preview.plan;
}

export const toInput = (p: Plan): Sealed => ({
  space: p.space, scope: p.scope, topic: p.topic, base: p.base, seal: p.seal,
  ...(!p.enabled ? { pause: true } : p.restored ? { restore: p.restored } : { draft: p.draft }),
});
