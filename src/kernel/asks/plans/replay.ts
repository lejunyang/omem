import type { App } from "../../../core/app.ts";
import { iterate, one } from "../../../core/db.ts";
import { canAccessRun, runAudience } from "../../identity/permissions.ts";
import { runUser } from "../../identity/run-subjects.ts";
import { decideMany, type DecisionQuestion, type DecisionResult } from "../decision.ts";
import { planResult, planRequest, type DecisionPlan } from "../decision-plan.ts";
import { DECISION_SCENES } from "../decision-scenes.ts";
import { batchChats, planSource } from "./layers.ts";

type Adopted = {
  id: string; group_id: string | null; scene: string; choice: string; probabilities: string; by: string;
  label: string | null; ref: string;
};
type SceneVote = Adopted & { question: string; sources: string; taken: string; user_id: string | null; input: string };
type EventVote = Adopted & { input: string; data: string };
type Group = {
  row: SceneVote | EventVote; read: boolean; missed: boolean; choice?: string;
  answers: Record<string, DecisionResult & { question?: DecisionQuestion }>;
};

/** 同一次运行重试会产生多组判断。旧结论和抽查按组找，材料快照只在补问时取。 */
export async function replayDecisionPlan(app: App, task: string, base: DecisionPlan,
  { days = 7, userId, chatId, enable, chatPlans }: {
    days?: number; userId: string; chatId?: string; enable?: string[]; chatPlans?: Map<string, DecisionPlan>;
  }) {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const viewer = await runAudience(app, userId);
  // 知情判断的 ref 指通知，事项跟进指事项，其余指运行。旧单题一行一组，分级只取同组的采用票。
  const notification = base.scene?.name === "notify-known", item = base.scene?.name === "follow";
  const rows = notification ? iterate<SceneVote>(app.db, `select d.id,d.group_id,d.scene,d.choice,d.probabilities,d."by",d.label,d.ref,
      d.question,d.sources,d.taken,n.user_id,n.context input
    from decisions d join notifications n on n.id=d.ref
    where (d.task=? or (d.scene=? and d.task is null)) and d.adopted=1 and d.at>=? and n.user_id=?
    order by d.at desc,d.group_id desc,d.id desc`, task, task, since, userId)
    : item ? iterate<SceneVote>(app.db, `select d.id,d.group_id,d.scene,d.choice,d.probabilities,d."by",d.label,d.ref,
      d.question,d.sources,d.taken,i.user_id,'{}' input
    from decisions d join items i on i.id=d.ref
    where (d.task=? or (d.scene=? and d.task is null)) and d.adopted=1 and d.at>=? and i.user_id=?
    order by d.at desc,d.group_id desc,d.id desc`, task, task, since, userId)
    : base.scene ? iterate<SceneVote>(app.db, `select d.id,d.group_id,d.scene,d.choice,d.probabilities,d."by",d.label,d.ref,
      d.question,d.sources,d.taken,r.user_id,r.input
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
  for await (const row of rows) {
    const event = "data" in row ? JSON.parse(row.data) : null;
    if (event && event.group_id !== row.group_id) continue;
    const key = row.group_id ?? row.id;
    let group = groups.get(key);
    if (!group) {
      if ("user_id" in row && row.user_id === null && await runUser(app, row.ref) !== userId) continue;
      if (viewer && !item && !await canAccessRun(app, userId, notification ? JSON.parse(row.input).runId : row.ref, "runs.view", viewer)) continue;
      group = { row, read: event?.conclusion === "照常读" || !!event?.audit, missed: false, answers: Object.create(null) };
      groups.set(key, group);
    }
    if ("taken" in row && row.scene === base.scene?.name) {
      group.read = row.taken === "yes";
      group.choice = row.taken;
    }
    const question = "question" in row ? JSON.parse(row.question) : undefined;
    const id = question ? question.id ?? base.scene!.questionId : row.scene;
    group.answers[id] = { question, choice: row.choice, probabilities: JSON.parse(row.probabilities), confidence: null, by: row.by };
    if (row.label === "needed") group.missed = true;
  }

  const transitions: { from: string; to: string; count: number }[] = [];
  const summary = { recomputed: 0, unavailable: 0, more: 0, less: 0, needed: 0, missed: 0, missedGroups: [] as string[] };
  let samples = 0;
  for (const [groupId, { row, answers, read, missed, choice }] of groups) {
    let plan = base;
    if (chatId || chatPlans?.size) {
      const chats = base.scene?.name === "triage" ? [JSON.parse(row.input).chatId]
        : "sources" in row ? await planSource(task).chatIds!(app, JSON.parse(row.sources)) : await batchChats(app, task, row.input, row.ref);
      if (chatId && (chats.length !== 1 || chats[0] !== chatId)) continue;
      if (chats.length === 1) plan = chatPlans?.get(chats[0]) ?? base;
    }
    if (plan.combine.mode === "choice" && !plan.combine.order.includes(choice!)) {
      summary.unavailable++;
      continue;
    }
    const missing = plan.questions.filter(q => {
      // 附带问的不影响结论，选项又是当时那批才有的，不重问。
      if (q.type === "choice" && q.aside) return false;
      if (!Object.hasOwn(answers, q.id)) return true;
      if (task !== plan.scene?.name) return false;
      const old = answers[q.id].question!;
      return old.instructions !== q.instructions || (q.type === "choice"
        ? old.type !== "choice" || Object.keys(q.options).some(k => q.options[k] !== old.options[k])
        : old.type !== "yesno" || old.yes !== q.yes || old.no !== q.no);
    });
    // 恢复的题缺旧答时整组计入 unavailable。改了问法或选项说明时，用当时的材料重问。
    if (missing.length) {
      if (samples >= 30 || missing.some(q => enable?.includes(q.id) && !answers[q.id])) {
        summary.unavailable++;
        continue;
      }
      samples++;
      const { material } = (await one<{ material: string }>(app.db, "select material from decisions where id=?", row.id))!;
      const { questions, stop, threshold, scenes, main } = planRequest({ ...plan, questions: missing });
      // 分级投票留在这次回放里，不把补问写成新的判断记录。
      const extra = await decideMany(app, JSON.parse(material), questions, {
        task: `${task}-replay`, stop, threshold, scenes, main, planVotes: [],
      }).catch(() => null);
      if (missing.some(q => !extra?.[q.id]?.choice)) {
        summary.unavailable++;
        continue;
      }
      Object.assign(answers, extra);
    }
    const result = planResult(plan, answers);
    if (!result) {
      summary.unavailable++;
      continue;
    }
    summary.recomputed++;
    if (plan.combine.mode === "choice") {
      const to = result.taken[plan.scene!.questionId];
      // 事后看该提醒的（忽略后本人自己回了，或者标了“这条该提醒我”），这样改还会不会漏掉。
      if (missed) {
        summary.needed++;
        if (to === DECISION_SCENES[plan.scene!.name].risky) summary.missed++;
      }
      if (choice !== to) {
        const entry = transitions.find(t => t.from === choice && t.to === to);
        if (entry) entry.count++;
        else transitions.push({ from: choice!, to, count: 1 });
      }
      continue;
    }
    if (!read && result.match) summary.more++;
    if (read && !result.match) {
      summary.less++;
      if (missed) {
        summary.missed++;
        if (summary.missedGroups.length < 10) summary.missedGroups.push(groupId);
      }
    }
  }
  return base.combine.mode === "choice"
    ? { recomputed: summary.recomputed, unavailable: summary.unavailable, transitions, needed: summary.needed, missed: summary.missed }
    : { recomputed: summary.recomputed, unavailable: summary.unavailable, more: summary.more, less: summary.less, missed: summary.missed, missedGroups: summary.missedGroups };
}
