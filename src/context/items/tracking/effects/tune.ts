import { seqSome } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { HttpError, sameJson } from "../../../../core/util.ts";
import { listVisibleProposals, readProposalDetail, submitHostProposal } from "../../../../kernel/proposals/service.ts";
import type { ProposalKind } from "../../../../kernel/proposals/types.ts";
import type { PushPatch, Switch } from "../push/schema.ts";
import type { Tier } from "../schema.ts";
import { saveTracking, trackingOf } from "../settings.ts";
import { effectId, proposerOf } from "./limits.ts";
import { namedItems } from "./rows.ts";

/**
 * 复盘看出来该改团队跟踪设置的（docs/v2/loops/team-tracking.md 第 14 节）：关掉或者少发一种没人理的推送，给一级加一句说明或者一条
 * 固定条件。存成提议给空间管理者，采纳就是照平常的设置改一次，7 天内能撤销。提醒的标准另有 `tracking-standard`（../signals/dispute.ts）。
 */
const KIND = "tracking-tune", UNDO_MS = 7 * 86_400_000;
/** 只写动到的几项。 */
export type Tune = { push?: Pick<PushPatch, Switch>; tiers?: Tier[] | null };
/** `what` 是改哪一处，同一处等着决定的只有一条；`items` 是凭哪几件看出来的。 */
type Change = { spaceId: string; what: string; before: Tune; after: Tune; why: string; said: { label: string; before: string; after: string }; items: string[] };

/** 现在这几项是什么样，和 `like` 写的是一样的几项。 */
async function asNow(app: App, spaceId: string, like: Tune): Promise<Tune> {
  const { push, tiers } = await trackingOf(app, spaceId), out: Tune = like.tiers === undefined ? {} : { tiers: tiers ?? null };
  if (like.push) out.push = Object.fromEntries(Object.entries(like.push).map(([kind, to]) => {
    const now = push[kind as Switch];
    return [kind, Object.fromEntries(Object.keys(to).map(k => [k, now[k as keyof typeof now]]))];
  }));
  return out;
}
/** 这一处以前提过的，新的在前；`what` 写成 `tier:` 是定级的都算。 */
export const tuned = async (app: App, spaceId: string, what: string) => (await all<{ state: string; decided_at: string | null; change: string }>(app.db, "select state,decided_at,change from proposals where kind=? order by created_at desc", KIND))
  .map(p => ({ ...p, change: JSON.parse(p.change) as Change })).filter(p => p.change.spaceId === spaceId && (p.change.what === what || what.endsWith(":") && p.change.what.startsWith(what)));
/** 现在这样提过一次了：没答、没采纳、撤销过，或者采纳以后有人改了回来，都不再提。 */
export const triedAsNow = async (app: App, spaceId: string, what: string, after: Tune) => seqSome(await tuned(app, spaceId, what), async p => sameJson(p.change.before, await asNow(app, spaceId, after)));

const decisionFor = (spaceId: string) => ({ action: "space.manage", spaceId }) as const;
export async function proposeTune(app: App, at: Date, title: string, change: Omit<Change, "before">) {
  const { spaceId, what, after, items } = change, level = { level: "space", spaceId } as const;
  await submitHostProposal(app, await proposerOf(app, decisionFor(spaceId)), {
    ref: { kind: KIND, id: effectId(at, spaceId, what, after, items) }, from: level, to: level, title, change: { ...change, before: await asNow(app, spaceId, after) } satisfies Change, evidence: { refs: [] },
  });
}

export const trackingTuneProposalKind: ProposalKind = {
  id: KIND, label: "团队跟踪设置", store: "proposals",
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: KIND, id }),
  // 里面写着是哪几件需求，只给决定的人。
  visibleTo: (_app, _userId, entries) => entries.map(() => false),
  decision: (_app, p) => decisionFor((p.change as Change).spaceId),
  async validate() {},
  async preview(app, p) {
    const { said, why, items } = p.change as Change;
    return [said, { label: "为什么", before: null, after: [why, items.length && `是这 ${items.length} 件：${await namedItems(app, items)}`].filter(Boolean).join("\n") }];
  },
  async commit(app, p, caller, action) {
    if (action !== "adopt" && action !== "undo") return;
    const { spaceId, before, after } = p.change as Change, undo = action === "undo", [from, to] = undo ? [after, before] : [before, after];
    if (!sameJson(await asNow(app, spaceId, from), from)) throw new HttpError(409, "这一处后来又改过，请到团队跟踪的设置里直接改");
    await saveTracking(app, spaceId, caller.userId, to);
    return { resultRefs: [], undoUntil: undo ? null : new Date(Date.now() + UNDO_MS).toISOString() };
  },
  summary(p) {
    const { why, said, spaceId } = p.change as Change;
    return { text: `${why}采纳后${said.label}：${said.after}。`, link: `#/tracking/${encodeURIComponent(spaceId)}?tab=effects` };
  },
};
