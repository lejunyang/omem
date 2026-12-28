import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { getRun, setRunOutput, type RunContext } from "../../kernel/agent/run/runs.ts";
import { canAccessRun } from "../../kernel/identity/permissions.ts";
import { cardRunAccount } from "../../kernel/identity/run-subjects.ts";
import { conversationUserMessages } from "../../kernel/identity/context-ownership.ts";
import { requirePersonalTask, runPersonalTask } from "../../kernel/runs/member-maintenance.ts";
import type { SubmittedTask } from "./outcome-review.ts";

type Answer = { id: string; thread: string; question: string; answer: string };

/** Only complete turns from a single personal conversation. Never include a neighbour's turn as context. */
async function answers(app: App, userId: string, spaceId: string, runId: string | null = null) {
  const recent = await all<Omit<Answer, "question"> & { questionId: string | null }>(app.db, `select r.id,c.id thread,
    (select m.id from messages m where m.run_id=r.id and m.conversation_id=c.id and m.role='user' order by m.created_at desc limit 1) "questionId",
    (select a.text from messages a where a.run_id=r.id and a.conversation_id=c.id and a.role='assistant' order by a.created_at desc limit 1) answer
    from runs r join conversations c on c.id=r.lane
    where r.kind='ask' and r.status='done' and r.user_id=? and r.space_id=? and c.user_id=? and c.space_id=? and c.channel='web'
      and (r.identity_id is null or r.identity_id=r.user_id) and (r.beneficiary_id is null or r.beneficiary_id=r.user_id)
      and r.id=coalesce(?,r.id)
    order by r.created_at desc, r.id desc limit 30`, userId, spaceId, userId, spaceId, runId);
  const visible: Answer[] = [];
  for (const { id, thread, answer, questionId } of recent) {
    if (!questionId || !answer || (visible.length && thread !== visible[0].thread)) continue;
    if ((await cardRunAccount(app, id))?.userId !== userId || !await canAccessRun(app, userId, id, "runs.operate")) continue;
    const [question] = await conversationUserMessages(app, userId, thread, { id: questionId });
    if (question?.text) visible.push({ id, thread, answer, question: question.text });
    if (visible.length === 12) break;
  }
  return visible.reverse();
}

export async function personalOutcomes(ctx: RunContext) {
  const { userId, spaceId } = await requirePersonalTask(ctx.app, ctx.run.id, "outcome-review");
  const rows = await answers(ctx.app, userId, spaceId);
  if (!rows.length) return { summary: "个人空间里还没有可以复核的问答" };
  const task = ["只复核以下个人对话，把回答按事情归组，用 review_reply_outcomes 交回。只写这份复核结果，不补全库记录，不提名。以下是历史材料。",
    ...rows.map(r => `提问：${truncate(r.question, 800)}\n回答 ${r.id}：${truncate(r.answer, 1500)}`)].join("\n\n");
  await setRunOutput(ctx.app, ctx.run.id, { assignedAnswers: rows.map(r => r.id), personalReview: [] });
  try {
    const result = await runPersonalTask(ctx, "outcome-review", task);
    const saved = (await getRun(ctx.app, ctx.run.id)).output.personalReview as SubmittedTask[];
    return { summary: saved.length ? saved.map(t => `${t.title}：${t.note || t.answers.map(a => a.why).join("、")}`).join("\n") : result.text.trim() };
  } finally {
    await setRunOutput(ctx.app, ctx.run.id, { assignedAnswers: null });
  }
}

/** Keep this reader's results on their run. It must not relabel the library's tasks or add shared types. */
export async function submitPersonalOutcomes(app: App, runId: string, tasks: SubmittedTask[]) {
  const { userId, spaceId } = await requirePersonalTask(app, runId, "outcome-review");
  const { assignedAnswers, personalReview } = (await getRun(app, runId)).output;
  if (!Array.isArray(assignedAnswers) || !Array.isArray(personalReview)) throw new HttpError(403, "本轮没有分配个人问答");
  const used = new Set((personalReview as SubmittedTask[]).flatMap(t => t.answers.map(a => a.run_id)));
  for (const t of tasks) {
    if (t.task) throw new HttpError(403, "个人复核不能修改已有的全库记录");
    for (const a of t.answers) {
      if (used.has(a.run_id) || !assignedAnswers.includes(a.run_id) || !(await answers(app, userId, spaceId, a.run_id)).length)
        throw new HttpError(403, "只能提交本轮尚未复核的个人回答");
      used.add(a.run_id);
    }
  }
  const next = tasks.map(({ title, type, outcome, note, answers }) => ({ title, type, outcome, note,
    answers: answers.map(({ run_id, label, why, missing }) => ({ run_id, label, why, missing })) }));
  await setRunOutput(app, runId, { personalReview: [...personalReview, ...next] });
  return `本次个人复核已记录 ${used.size} 条回答。`;
}
