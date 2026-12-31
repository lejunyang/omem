import type { App } from "../../../core/app.ts";
import { dbTurn } from "../../../core/db.ts";
import { HttpError, localStamp, now } from "../../../core/util.ts";
import { decisionMakers, type Decision } from "../../../kernel/identity/decisions.ts";
import { readProposal } from "../../../kernel/proposals/repository.ts";
import { listVisibleProposals, readProposalDetail, submitProposal } from "../../../kernel/proposals/service.ts";
import type { Level, Proposal, ProposalKind } from "../../../kernel/proposals/types.ts";
import { check, signedIn, type View } from "../access.ts";
import { confirmedChange, previewFacts, review, type Plan, type Signed } from "./change.ts";
import { mark } from "./evidence.ts";
import { apply, undo } from "./store.ts";

const kind = "topic-record";
const record = (p: Proposal) => p.change as Plan;
const refFor = (user: string, raw: Signed) => ({ kind, id: "tf" + mark([user, raw]).slice(0, 28) });
function origin(p: Proposal) {
  const { scope, space } = record(p), by = p.origin.userId;
  if (!by || p.from.level !== scope || p.from.spaceId !== space || p.to?.level !== scope || p.to.spaceId !== space ||
      p.from.level === "personal" && p.from.userId !== by || p.to.level === "personal" && p.to.userId !== by)
    throw new HttpError(403, "提议范围已变化");
  return by;
}
function authority(p: Proposal): Decision {
  const by = origin(p), plan = record(p);
  return plan.scope === "personal" ? { action: "resource.decide", ownerId: by } : { action: "space.manage", spaceId: plan.space };
}

async function confirm(ctx: View, input: Signed) {
  const { plan } = await previewFacts(ctx, input);
  if (input.seal !== plan.seal) throw new HttpError(409, "主体、取值或依据有变，请重看预览");
  return plan;
}
export function proposeFacts(ctx: View, raw: Signed, runId: string | null) {
  return dbTurn(async () => {
    const input = confirmedChange.parse(raw);
    if (ctx.space !== input.space || !ctx.private || ctx.readers.length !== 1) throw new HttpError(403, "请在自己的会话里提出");
    await check(ctx, undefined, true);
    const prior = await readProposal(ctx.app.db, refFor(ctx.viewer, input));
    if (prior && origin(prior) === ctx.viewer) return { ...prior.ref, state: prior.state, version: prior.version, resultRefs: prior.resultRefs };
    await confirm(ctx, input);
    const p = await submitProposal(ctx.app, { userId: ctx.viewer, runId }, { kind, input });
    return { ...p.ref, state: p.state, version: p.version, resultRefs: p.resultRefs };
  });
}

async function verify(app: App, p: Proposal, viewer: string) {
  const plan = record(p), by = origin(p);
  await review(signedIn(app, plan.space, by), plan);
  if (viewer !== by) await review(signedIn(app, plan.space, viewer), plan);
}

/** Proposal rows only contain source pointers. The diff is reconstructed for an authorized human at read time. */
export const recordProposal: ProposalKind = {
  id: kind, label: "专题补充记录", store: "proposals", schema: confirmedChange, quiet: true,
  async create(app, raw, caller) {
    const input = confirmedChange.parse(raw);
    const plan = await confirm(signedIn(app, input.space, caller.userId), input);
    const level: Level = plan.scope === "personal" ? { level: "personal", userId: caller.userId, spaceId: plan.space }
      : { level: "space", spaceId: plan.space };
    const ref = refFor(caller.userId, input);
    if (await readProposal(app.db, ref)) throw new HttpError(409, "同一份记录已提出，请查看原提议");
    return {
      ref, from: level, to: level, title: plan.record ? "核实补充记录的变动和依据" : "核实新主体的编号和依据",
      change: plan, origin: { type: caller.runId ? "agent" : "human", ...caller }, evidence: { refs: [] },
      state: "pending", nativeState: "pending", version: "", decision: null, decided: null, resultRefs: [],
      expiresAt: null, undoUntil: null, createdAt: now(),
    };
  },
  list: (app, q, caller) => listVisibleProposals(app, caller, { ...q, kind }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind, id }),
  visibleTo: (_app, _viewer, rows) => rows.map(() => false),
  decision: (_app, p) => authority(p),
  validate: (app, p, caller) => verify(app, p, caller.userId),
  async preview(app, p, caller) {
    const plan = record(p);
    if (!caller || caller.runId || p.state !== "pending" || plan.scope === "personal" && caller.userId !== origin(p))
      return [{ label: "依据", before: null, after: "待决定时本人可在提议页核对原文，生效后按权限查询专题。" }];
    try {
      const { proposed, identity, unlinked } = await review(signedIn(app, plan.space, caller.userId), plan);
      const time = (iso: string) => localStamp(iso, app.config.timezone) + " " + app.config.timezone;
      return [
        { label: "主体编号", before: null, after: String(identity) },
        { label: "有效时间", before: null, after: time(plan.from) + (plan.until ? " 到 " + time(plan.until) + "（不含）" : " 起") },
        ...unlinked.map(ref => ({ label: "需要核对归属", before: null, after: ref + " 未附同一编号的原文，请对照凭据，不能只按名称认领。" })),
        ...proposed.map(v => ({
          label: v.field.label + (v.conflict ? "（两条依据待核实）" : ""),
          before: v.old.map(x => (v.replaces.includes(x.fact) ? "替换 " : "保留 ") + x.value + " · " + x.evidence).join("\n") || null,
          after: v.value === undefined ? "撤下所选依据" : String(v.value) + (v.field.unit ?? "") + " · " + v.evidence,
        })),
      ];
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      return [{ label: "依据", before: null, after: "凭据或记录当前无法核实，不能采用。请重新预览。" }];
    }
  },
  async commit(app, p, caller, action) {
    if (action !== "adopt" && action !== "undo") return;
    if (!(await decisionMakers(app, authority(p))).includes(caller.userId)) throw new HttpError(403, "无权确认补充记录");
    const plan = record(p), ctx = signedIn(app, plan.space, caller.userId);
    if (action === "undo") {
      await undo(ctx, plan, p.ref.id, p.resultRefs[0]);
      return { resultRefs: [], undoUntil: null };
    }
    if (caller.userId !== origin(p)) await review(signedIn(app, plan.space, origin(p)), plan);
    const ref = await apply(ctx, plan, p.ref.id);
    return { resultRefs: [ref], undoUntil: new Date(Date.now() + 7 * 86400_000).toISOString() };
  },
  summary() { return { text: "只核对原件、编号与有效时间。不会建事项、派人或发消息。", link: null }; },
};
