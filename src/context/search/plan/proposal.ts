import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { getSpace } from "../../../core/spaces.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { HttpError, newId, now, truncate } from "../../../core/util.ts";
import { spaceHome } from "../../../kernel/identity/context-ownership.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { listVisibleProposals, readProposalDetail } from "../../../kernel/proposals/service.ts";
import type { Level, Proposal, ProposalKind } from "../../../kernel/proposals/types.ts";
import { applyChange, changeLines, planDiff, type PlanChange } from "./change.ts";
import { placeOf, type PlanPlace, storedPlans } from "./layers.ts";
import { decidesPlan, planned, planPlace, planSave, revertSearchPlan, writeSearchPlan } from "./manage.ts";
import { triedAlready, trialSummary } from "./trial.ts";

export const SEARCH_PLAN_KIND = "search-plan";
/** 同一处最多几条等着定。 */
const WAITING = 3;
const UNDO_MS = 7 * 86_400_000;

type Change = { place: PlanPlace; change: PlanChange; reason: string; /** 提的人试过的结果，一句话。 */ tried: string };
const changeOf = (p: Proposal) => p.change as Change;
const said = (change: PlanChange) => changeLines(change).map(l => `${l.label}：${l.text}`);
const summary = (p: Proposal) => [changeOf(p).reason, ...said(changeOf(p).change), changeOf(p).tried].filter(Boolean).join("\n");

const levelOf = async (app: App, spaceId: string): Promise<Level> => {
  const home = await spaceHome(app, spaceId);
  return home?.level === "personal" ? { ...home, spaceId } : { level: "space", spaceId };
};

/** 想改检索方式、自己又定不了的，提给能定的人：全局归主人，空间归能管它的人。 */
export const searchPlanProposalKind: ProposalKind = {
  id: SEARCH_PLAN_KIND, label: "检索方式", store: "proposals", schema: planSave,
  async create(app, input, caller) {
    const { space, reason = "", ...change } = input as typeof planSave._output;
    const place = await planPlace({ app, userId: caller.userId, spaces: null }, space);
    const { patch } = await planned(app, place, change), tried = triedAlready(app, caller.userId, place, patch);
    const from = await levelOf(app, space ?? personalSpaceId(caller.userId));
    return {
      ref: { kind: SEARCH_PLAN_KIND, id: newId("p") }, from, to: space ? from : { level: "library" },
      title: truncate(`改${space ? `「${(await getSpace(app, space)).name}」` : "全局"}的检索方式：${said(change).join("；")}`, 100),
      change: { place, change, reason, tried: tried ? trialSummary(tried) : "没有先试过。" } satisfies Change,
      origin: { type: caller.runId ? "agent" : "human", ...caller }, evidence: { refs: [] }, state: "pending", nativeState: "pending",
      version: "", decision: null, decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: now(),
    };
  },
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: SEARCH_PLAN_KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: SEARCH_PLAN_KIND, id }),
  visibleTo: (_app, _userId, entries) => entries.map(() => false),
  async decision(app, p) {
    const { place } = changeOf(p);
    if (p.state === "draft") {
      const waiting = await all<{ change: string }>(app.db, "select change from proposals where kind=? and state='pending'", SEARCH_PLAN_KIND);
      if (waiting.filter(row => { const at = (JSON.parse(row.change) as Change).place; return at.scope === place.scope && at.scope_id === place.scope_id; }).length >= WAITING)
        throw new HttpError(409, `这一处已经有 ${WAITING} 条检索方式的提议等着定，先等处理完`);
    }
    return place.scope === "space" ? { action: "space.manage", spaceId: place.scope_id } : { action: "resource.decide", ownerId: (await hostAccount(app)).userId };
  },
  async validate(app, p) {
    await planned(app, changeOf(p).place, changeOf(p).change);
  },
  async preview(app, p, caller) {
    const { place, change, reason, tried } = changeOf(p);
    // 这一层原来写了什么只给能定的人看。
    const open = p.state === "pending" && caller && await decidesPlan({ app, userId: caller.userId }, place);
    const old = open ? (await storedPlans(app, place.scope_id))[place.scope]?.patch ?? {} : {};
    return [
      ...(open ? planDiff(old, applyChange(old, change)) : changeLines(change).map(l => ({ label: l.label, before: null, after: l.text }))).map(({ label, before, after }) => ({ label, before, after: after ?? "这一层不再单独说" })),
      ...(reason ? [{ label: "为什么", before: null, after: reason }] : []),
      { label: "试过的结果", before: null, after: tried },
    ];
  },
  async commit(app, p, caller, action, note) {
    const { place, change, reason } = changeOf(p);
    if (action === "adopt") {
      const id = await writeSearchPlan(app, place, change, reason, "proposal", caller.userId);
      return { resultRefs: [id], undoUntil: new Date(Date.now() + UNDO_MS).toISOString() };
    }
    if (action === "undo") {
      await revertSearchPlan(app, place, note, caller.userId, p.resultRefs[0]);
      return { resultRefs: p.resultRefs, undoUntil: null };
    }
  },
  summary: p => ({ text: summary(p), link: null }),
};
