import type { App } from "../../../core/app.ts";
import { iterate, one } from "../../../core/db.ts";
import { canAccessRun, runAudience } from "../../identity/permissions.ts";
import { runUser } from "../../identity/run-subjects.ts";
import { decideMany, type DecisionResult } from "../decision.ts";
import { combineAnswers, planRequest, type DecisionPlan } from "../decision-plan.ts";
import { batchChats, planSource } from "./layers.ts";

type Adopted = {
  id: string; group_id: string | null; scene: string; choice: string; probabilities: string; by: string;
  label: string | null; ref: string;
};
type SceneVote = Adopted & { question: string; sources: string; taken: string; user_id: string | null };
type EventVote = Adopted & { input: string; data: string };
type Group = {
  row: SceneVote | EventVote; read: boolean; missed: boolean; answers: Record<string, DecisionResult>;
};

/** 同一次运行重试会产生多组判断。旧结论和抽查按组找，材料快照只在补问时取。 */
export async function replayDecisionPlan(app: App, task: string, base: DecisionPlan,
  { days = 7, userId, chatId, enable, chatPlans }: {
    days?: number; userId: string; chatId?: string; enable?: string[]; chatPlans?: Map<string, DecisionPlan>;
  }) {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const viewer = runAudience(app, userId);
  // 巡检原来没有带组号的运行事件。单模型一行一组，分级只取同组的采用票。
  const rows = base.scene ? iterate<SceneVote>(app.db, `select d.id,d.group_id,d.scene,d.choice,d.probabilities,d."by",d.label,d.ref,
      d.question,d.sources,d.taken,r.user_id
    from decisions d join runs r on r.id=d.ref
    where (d.task=? or (d.scene=? and (d.task is null or d.task=?))) and d.adopted=1 and d.at>=?
      and (r.user_id=? or r.user_id is null)
    order by d.at desc,d.group_id desc,d.id desc`, task, base.scene.name, base.scene.name, since, userId)
    : iterate<EventVote>(app.db, `select d.id,d.group_id,d.scene,d.choice,d.probabilities,d."by",d.label,d.ref,r.input,e.data
    from decisions d join runs r on r.id=d.ref
    join run_events e on e.run_id=r.id and e.type='status' and e.data like '%"group_id"%'
    where d.task=? and d.adopted=1 and d.at>=? and r.user_id=?
    order by d.at desc,d.group_id desc`, task, since, userId);
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const event = "data" in row ? JSON.parse(row.data) : null;
    if (event && event.group_id !== row.group_id) continue;
    const key = row.group_id ?? row.id;
    let group = groups.get(key);
    if (!group) {
      if ("user_id" in row && row.user_id === null && runUser(app, row.ref) !== userId) continue;
      if (viewer && !canAccessRun(app, userId, row.ref, "runs.view", viewer)) continue;
      group = { row, read: event?.conclusion === "照常读" || !!event?.audit, missed: false, answers: Object.create(null) };
      groups.set(key, group);
    }
    if ("taken" in row && row.scene === base.scene?.name) group.read = row.taken === "yes";
    const question = "question" in row ? JSON.parse(row.question).id ?? base.scene!.questionId : row.scene;
    group.answers[question] = { choice: row.choice, probabilities: JSON.parse(row.probabilities), confidence: null, by: row.by };
    if (row.label === "needed") group.missed = true;
  }

  const summary = { recomputed: 0, unavailable: 0, more: 0, less: 0, missed: 0, missedGroups: [] as string[] };
  let samples = 0;
  for (const [groupId, { row, answers, read, missed }] of groups) {
    let plan = base;
    if (chatId || chatPlans?.size) {
      const chats = "sources" in row ? planSource(task).chatIds(app, JSON.parse(row.sources)) : batchChats(app, task, row.input, row.ref);
      if (chatId && (chats.length !== 1 || chats[0] !== chatId)) continue;
      if (chats.length === 1) plan = chatPlans?.get(chats[0]) ?? base;
    }
    const missing = plan.questions.filter(q => !Object.hasOwn(answers, q.id));
    // 恢复的题只用当时留下的答案，缺答的整组计入 unavailable。
    if (missing.length && !missing.some(q => enable?.includes(q.id)) && samples < 30) {
      samples++;
      const { material } = one<{ material: string }>(app.db, "select material from decisions where id=?", row.id)!;
      const { questions, stop, threshold, scenes } = planRequest({ ...plan, questions: missing });
      // 分级投票留在这次回放里，不把补问写成新的判断记录。
      const extra = await decideMany(app, JSON.parse(material), questions, {
        task: `${task}-replay`, stop, threshold, scenes, planVotes: [],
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
