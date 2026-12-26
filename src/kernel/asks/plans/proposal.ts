import { all, one } from "../../../core/db.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import { spaceHome } from "../../identity/context-ownership.ts";
import { listVisibleProposals, readProposalDetail } from "../../proposals/service.ts";
import type { Proposal, ProposalKind } from "../../proposals/types.ts";
import { batchChats, planSource, preparePlanChange, revertPlanLayer, undoWindow, writePlanLayer, type PlanChange } from "./layers.ts";
import { proposePlan } from "./manage.ts";
import { replayDecisionPlan } from "./replay.ts";

const kind = "decision-plan";
type Change = PlanChange & { replay: Awaited<ReturnType<typeof replayDecisionPlan>> };

function summary(p: Proposal) {
  const { reason, replay: r } = p.change as Change;
  if (r.transitions) {
    const changes = r.transitions.map(t => `${t.from} → ${t.to} ${t.count} 组`).join("，");
    return `${reason}\n最近 7 天重算 ${r.recomputed} 组，${changes || "去向没变"}。${r.needed ? `事后看该提醒的 ${r.needed} 组里，这样改还有 ${r.missed} 组不提醒。` : ""}另有 ${r.unavailable} 组没法重算。`;
  }
  return `${reason}\n最近 7 天重算 ${r.recomputed} 组，多读 ${r.more} 组，少读 ${r.less} 组，其中抽查漏看 ${r.missed} 组。另有 ${r.unavailable} 组没法重算。`;
}

export const decisionPlanProposalKind: ProposalKind = {
  id: kind, label: "判断方案", store: "proposals", schema: proposePlan,
  async create(app, input, caller) {
    const { task, scope, chat, reason, ...patch } = input as typeof proposePlan._output;
    const { proposer, label, handling } = planSource(task);
    if (!proposer) throw new HttpError(403, `「${label}」只能由本人改`);
    const row = await one<{ id: string; space_id: string; input: string }>(app.db,
      "select id,space_id,input from runs where id=? and kind=? and user_id=?", caller.runId, handling ? "agent" : proposer, caller.userId);
    const currentChat = row && handling?.chat(row.input);
    if (!row || (handling && !currentChat)) throw new HttpError(403, `只有执行「${label}」的运行可以提议改它`);
    if (scope === "chat" && (!chat || (handling ? chat !== currentChat : !(await batchChats(app, task, row.input, row.id)).includes(chat))))
      throw new HttpError(403, "只能提议改这批正在读的会话");
    const change = { task, scope, scope_id: scope === "chat" ? chat! : "", patch, reason };
    const { plan, chatPlans } = await preparePlanChange(app, change, null);
    const replay = await replayDecisionPlan(app, task, plan, {
      userId: caller.userId, chatId: change.scope_id || undefined, enable: patch.enable, chatPlans,
    });
    const home = await spaceHome(app, row.space_id);
    return {
      ref: { kind, id: newId("p") }, to: { level: "library" },
      from: home?.level === "personal" ? { ...home, spaceId: row.space_id } : { level: "space", spaceId: row.space_id },
      title: `改「${label}」的判断（${change.scope_id || "全局"}）`, change: { ...change, replay },
      origin: { type: "agent", ...caller }, evidence: { refs: [] }, state: "pending", nativeState: "pending",
      version: "", decision: null, decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: now(),
    };
  },
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind, id }),
  // 方案按当前用户和会话读取，含抽查组号的提议只给提出者和决定者。
  visibleTo: (_app, _userId, entries) => entries.map(() => false),
  // 通路从确定决定权到插入提议同步执行。并发回放完成后，在这里占用最后的名额。
  async decision(app, p) {
    if (p.state === "draft") {
      const { task } = p.change as Change;
      const pending = await all<{ change: string }>(app.db, "select change from proposals where kind=? and state='pending'", kind);
      if (pending.filter(row => JSON.parse(row.change).task === task).length >= 3)
        throw new HttpError(409, "这个任务已有 3 条待决定的判断方案提议，请先处理一条");
    }
    return { action: "settings.manage" };
  },
  // 创建时在回放前校验补丁，采纳时在写入事务中与当前版本合并。
  async validate() {},
  async preview(_app, p) {
    const { patch, replay } = p.change as Change;
    return [
      { label: "修改内容", before: null, after: JSON.stringify(patch, null, 2) },
      { label: "回放", before: null, after: [summary(p), ...(replay.missedGroups ?? [])].join("\n") },
    ];
  },
  async commit(app, p, caller, action, note) {
    const change = p.change as Change;
    if (action === "adopt") {
      const { next } = await preparePlanChange(app, change, null);
      const id = await writePlanLayer(app, { ...next, reason: change.reason }, "proposal", caller.userId);
      return { resultRefs: [id], undoUntil: new Date(Date.now() + undoWindow).toISOString() };
    }
    if (action === "undo") {
      await revertPlanLayer(app, change, caller.userId, note, p.resultRefs[0]);
      return { resultRefs: p.resultRefs, undoUntil: null };
    }
  },
  summary: p => ({ text: summary(p), link: null }),
};
