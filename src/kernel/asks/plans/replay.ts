import type { App } from "../../../core/app.ts";
import { iterate, one } from "../../../core/db.ts";
import { canAccessRun, runAudience } from "../../identity/permissions.ts";
import { decideMany, type DecisionResult } from "../decision.ts";
import { combineAnswers, planRequest, type DecisionPlan } from "../decision-plan.ts";
import { batchChats } from "./layers.ts";

type Adopted = {
  id: string; group_id: string; scene: string; choice: string; probabilities: string; by: string;
  label: string | null; ref: string; input: string; data: string;
};
type Group = {
  id: string; input: string; read: boolean; missed: boolean; answers: Record<string, DecisionResult>;
};

/** 同一次运行重试会产生多组判断。旧结论和抽查按组找，材料快照只在补问时取。 */
export async function replayDecisionPlan(app: App, task: string, base: DecisionPlan,
  { days = 7, userId, chatId, enable, chatPlans }: {
    days?: number; userId: string; chatId?: string; enable?: string[]; chatPlans?: Map<string, DecisionPlan>;
  }) {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const viewer = runAudience(app, userId);
  const rows = iterate<Adopted>(app.db, `select d.id,d.group_id,d.scene,d.choice,d.probabilities,d."by",d.label,d.ref,r.input,e.data
    from decisions d join runs r on r.id=d.ref
    join run_events e on e.run_id=r.id and e.type='status' and e.data like '%"group_id"%'
    where d.task=? and d.adopted=1 and d.at>=? and r.user_id=?
    order by d.at desc,d.group_id desc`, task, since, userId);
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const { group_id, conclusion, audit } = JSON.parse(row.data);
    if (group_id !== row.group_id) continue;
    let group = groups.get(group_id);
    if (!group) {
      if (viewer && !canAccessRun(app, userId, row.ref, "runs.view", viewer)) continue;
      group = { id: row.id, input: row.input, read: conclusion === "照常读" || audit, missed: false, answers: Object.create(null) };
      groups.set(group_id, group);
    }
    group.answers[row.scene] = { choice: row.choice, probabilities: JSON.parse(row.probabilities), confidence: null, by: row.by };
    if (row.label === "needed") group.missed = true;
  }

  const summary = { recomputed: 0, unavailable: 0, more: 0, less: 0, missed: 0, missedGroups: [] as string[] };
  let samples = 0;
  for (const [groupId, { id, input, answers, read, missed }] of groups) {
    let plan = base;
    if (chatId || chatPlans?.size) {
      const chats = batchChats(app, task, input);
      if (chatId && (chats.length !== 1 || chats[0] !== chatId)) continue;
      if (chats.length === 1) plan = chatPlans?.get(chats[0]) ?? base;
    }
    const missing = plan.questions.filter(q => !Object.hasOwn(answers, q.id));
    // 恢复的题只用当时留下的答案，缺答的整组计入 unavailable。
    if (missing.length && !missing.some(q => enable?.includes(q.id)) && samples < 30) {
      samples++;
      const { material } = one<{ material: string }>(app.db, "select material from decisions where id=?", id)!;
      const { questions, stop, threshold } = planRequest({ ...plan, questions: missing });
      // 分级投票留在这次回放里，不把补问写成新的判断记录。
      const extra = await decideMany(app, JSON.parse(material), questions, {
        task: `${task}-replay`, stop, threshold, planVotes: [],
      }).catch(() => null);
      Object.assign(answers, extra);
    }
    const result = combineAnswers(plan, answers);
    if (!result) {
      summary.unavailable++;
      continue;
    }
    summary.recomputed++;
    if (!read && result.match) summary.more++;
    if (read && !result.match) {
      summary.less++;
      if (missed) {
        summary.missed++;
        if (summary.missedGroups.length < 10) summary.missedGroups.push(groupId);
      }
    }
  }
  return summary;
}
