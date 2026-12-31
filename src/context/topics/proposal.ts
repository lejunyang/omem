import type { App } from "../../core/app.ts";
import { dbTurn, one } from "../../core/db.ts";
import { HttpError, now } from "../../core/util.ts";
import { decisionMakers, type Decision } from "../../kernel/identity/decisions.ts";
import { readProposal } from "../../kernel/proposals/repository.ts";
import { listVisibleProposals, readProposalDetail, submitProposal } from "../../kernel/proposals/service.ts";
import type { Level, Proposal, ProposalKind } from "../../kernel/proposals/types.ts";
import { check, signedIn, type View } from "./access.ts";
import { previewTopic, toInput, verify } from "./preview.ts";
import { inspect, prepare } from "./read.ts";
import { digest, sealed, type Sealed } from "./schema.ts";
import { current, publish, version, type Plan } from "./store.ts";

const KIND = "topic-definition";
const planOf = (p: Proposal) => p.change as Plan;
const refFor = (input: Sealed, user: string) => ({ kind: KIND, id: "td" + digest([user, input]).slice(0, 28) });
function origin(p: Proposal) {
  const { scope, space } = planOf(p), by = p.origin.userId;
  if (!by || p.from.level !== scope || p.from.spaceId !== space || p.to?.level !== scope || p.to.spaceId !== space ||
      p.from.level === "personal" && p.from.userId !== by || p.to.level === "personal" && p.to.userId !== by)
    throw new HttpError(403, "提议范围已变化");
  return by;
}
function authority(p: Proposal): Decision {
  const by = origin(p), plan = planOf(p);
  return plan.scope === "personal" ? { action: "resource.decide", ownerId: by } : { action: "space.manage", spaceId: plan.space };
}

/** Re-read the proposer's evidence and ensure a different decider can independently see it too. */
async function verifyAgain(app: App, p: Proposal, user: string) {
  const plan = planOf(p), by = origin(p);
  const ctx = signedIn(app, plan.space, by);
  const found = await verify(ctx, toInput(plan));
  if (digest(found) !== digest(plan)) throw new HttpError(409, "提议已变，请重新预览");
  if (by === user) return;
  const other = signedIn(app, plan.space, user);
  await check(other, plan.scope, true);
  if (!plan.enabled) return;
  const samples = (await previewTopic(ctx, toInput(plan))).sample;
  const prepared = prepare(other, plan.draft, plan.scope);
  for (const row of samples?.rows ?? []) {
    const reread = await inspect(prepared, row.ref, {}, Date.parse(samples!.at));
    if (!reread || digest(row) !== digest(reread)) throw new HttpError(409, "你们能复核的依据不同，请在共同范围重新预览");
  }
}

const outcome = (p: Proposal) => ({ ...p.ref, state: p.state, version: p.version, resultRefs: p.resultRefs });

export async function proposeTopic(ctx: View, input: Sealed, runId: string | null) {
  const { app, viewer } = ctx;
  if (ctx.space !== input.space || ctx.readers.length !== 1) throw new HttpError(403, "请在自己的范围提议");
  await check(ctx, input.scope, true);
  return dbTurn(async () => {
    const cleaned = sealed.parse(input);
    const prior = await readProposal(app.db, refFor(cleaned, viewer));
    if (prior && origin(prior) === viewer) return outcome(prior);
    await verify(ctx, cleaned);
    return outcome(await submitProposal(app, { userId: viewer, runId }, { kind: KIND, input: cleaned }));
  });
}

/** Undo makes a checked revision, never a rewind of the original business records. */
async function undo(view: View, p: Proposal) {
  const plan = planOf(p);
  const [topic, revision] = p.resultRefs[0]?.slice(6).split("@") ?? [];
  if (!topic || !revision) throw new HttpError(409, "原修订不存在");
  const head = await current(view, topic);
  if (head.revision !== revision || head.enabled !== plan.enabled) throw new HttpError(409, "专题已变化，请从修订记录选择恢复");
  const before = plan.base && await one<{ enabled: number }>(view.app.db,
    "select enabled from topic_revisions where topic_id=? and id=?", topic, plan.base);
  const preview = await previewTopic(view, { space: view.space, topic, base: revision, scope: plan.scope,
    ...(before && before.enabled ? { restore: plan.base } : { pause: true }) });
  if (preview.blocker) throw new HttpError(409, preview.blocker);
  const back = preview.plan;
  if (plan.base && before && !before.enabled) back.draft = await version(view, topic, plan.base);
  await publish(view, back, p.ref.id);
}

export const topicProposal: ProposalKind = {
  id: KIND, label: "专题定义", store: "proposals", schema: sealed, quiet: true,
  async create(app, raw, caller) {
    const input = sealed.parse(raw);
    const plan = await verify(signedIn(app, input.space, caller.userId), input);
    const level: Level = input.scope === "personal" ? { level: "personal", userId: caller.userId, spaceId: input.space }
      : { level: "space", spaceId: input.space };
    const ref = refFor(input, caller.userId);
    if (await readProposal(app.db, ref))
      throw new HttpError(409, "同一份专题已经提出，请查看原提议");
    return {
      ref,
      from: level, to: level, title: (plan.enabled ? "采用专题 · " : "停用专题 · ") + plan.draft.name,
      change: plan, origin: { type: caller.runId ? "agent" : "human", ...caller }, evidence: { refs: [] },
      state: "pending", nativeState: "pending", version: "", decision: null, decided: null, resultRefs: [],
      expiresAt: null, undoUntil: null, createdAt: now(),
    };
  },
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: KIND, id }),
  visibleTo: (_app, _user, proposals) => proposals.map(() => false),
  decision: (_app, p) => authority(p),
  async validate(app, p, caller) { await verifyAgain(app, p, caller.userId); },
  async preview(_app, p) {
    const plan = planOf(p), d = plan.draft;
    const labels = d.columns.map(c => c.label ? `${c.label}（${c.field}）` : c.field).join("、");
    const conditions = (d.where ?? []).map(c => [c.field, c.op, c.value].join(" ")).join("，");
    return [
      { label: "适用范围", before: null, after: (plan.scope === "personal" ? "仅本人" : "共享空间") + " · " + plan.space },
      { label: "要回答的问题", before: null, after: d.question },
      { label: "显示字段", before: null, after: labels },
      ...(d.model?.fields ?? []).map(f => ({
        label: f.label + (f.id === d.model?.identity ? "（唯一编号）" : ""), before: null,
        after: [f.meaning, f.type, f.many ? "多值" : "单值", f.unit, f.role, f.choices?.join("、")].filter(Boolean).join(" · "),
      })),
      { label: "条件", before: null, after: [d.stage, d.column, conditions].filter(Boolean).join(" · ") || "全部可见记录" },
      { label: "字段变化", before: plan.lost.length ? "不再使用 " + plan.lost.join("、") : null,
        after: plan.added.length ? "按原权限读取 " + plan.added.join("、") : "不新增字段" },
      { label: "生效后", before: plan.base ?? null, after: plan.enabled ? "按需查看。持续维护和外发均未开启" : "停用。原记录保留" },
    ];
  },
  async commit(app, p, caller, action) {
    if (action !== "adopt" && action !== "undo") return;
    if (!(await decisionMakers(app, authority(p))).includes(caller.userId)) throw new HttpError(403, "当前无权决定专题");
    const plan = planOf(p);
    const ctx = signedIn(app, plan.space, caller.userId);
    if (action === "undo") {
      await undo(ctx, p);
      return { resultRefs: [], undoUntil: null };
    }
    await verifyAgain(app, p, caller.userId);
    const result = await publish(ctx, plan, p.ref.id);
    return { resultRefs: ["topic:" + result.id + "@" + result.revision],
      undoUntil: new Date(Date.now() + 7 * 86400_000).toISOString() };
  },
  summary(p) { return { text: planOf(p).enabled ? "按原权限查看，维护与通知另行决定" : "停用专题并保留原记录", link: null }; },
};
