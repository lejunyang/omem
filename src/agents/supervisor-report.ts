import type { SupervisorReport as Report } from "./supervisor-schema.ts";
import type { App } from "../core/app.ts";
import { all, one, run, withinTx } from "../core/db.ts";
import { deliveryPlan, notify } from "../core/notify.ts";
import { HttpError, now, truncate, webLink } from "../core/util.ts";
import { cancelAsk, createAsk, registerAskHandler } from "./asks.ts";
import { confirmLongTaskBrief, changeLongTask, followAiLabel, getLongTask, saveLongTaskReport, type LongTask } from "./long-tasks.ts";
import { addRunEvent, getRun } from "./runs.ts";
import { patchSupervisorState, scheduleSupervisorTimer, supervisorFacts, supervisorHours, supervisorUsage, supervisorState } from "./supervisor.ts";
import { longTaskForRun } from "./supervisor-code.ts";
import { getThread } from "./threads.ts";
import type { UiField } from "./ui-blocks.ts";

const labels: Record<Report["status"], string> = { "on-track": "按计划推进", drifting: "正在纠偏", stuck: "遇到阻塞", "needs-owner": "等你决定", done: "已完成" };

/** Plans of this task's delegations waiting on the owner's card: the follow-up cannot confirm them, so the card says so. */
export function plansForOwner(app: App, task: LongTask) {
  return all<{ id: string; title: string; root: string }>(app.db, `select d.id, d.title, json_extract(a.context,'$.rootId') root
    from asks a join designs d on d.id=json_extract(a.context,'$.designId')
    where a.status='pending' and a.user_id=? and json_extract(a.context,'$.handler')='design-confirm' order by a.created_at`, task.userId)
    .filter(p => longTaskForRun(app, p.root)?.id === task.id);
}

/**
 * Changes of this task that passed review and wait for the owner to confirm the push (the “交办完成” card). Pushing is
 * the owner's call: the follow-up checks them and asks once for all; the owner's “confirm” answers each card.
 */
export function deliveriesForOwner(app: App, task: LongTask) {
  return all<{ id: string; run_id: string; question: string }>(app.db, `select id, run_id, question from asks
    where status='pending' and user_id=? and json_extract(context,'$.handler')='review-done' order by created_at`, task.userId)
    .filter(a => longTaskForRun(app, a.run_id)?.id === task.id)
    .map(a => ({ id: a.id, runId: a.run_id, title: (/交办完成：([^*\n]+)/.exec(a.question)?.[1] ?? a.question.split("\n")[0]).trim() }));
}

export function supervisorProgressText(app: App, task: LongTask, report: Report, facts = supervisorFacts(app, task), usage = supervisorUsage(app, task)) {
  const hours = supervisorHours(app, task);
  const section = (name: string, entries: string[]) => entries.length ? `**${name}**\n${entries.map(text => "- " + text).join("\n")}` : "";
  const status = task.status === "paused" ? "已暂停" : task.status === "ended" ? "已结束" : labels[report.status];
  const brief = task.sourceKind ? [
    section("完成条件", task.brief.doneWhen), section("不做的事", task.brief.outOfScope), section("范围", task.brief.scope),
    section("约束", task.brief.constraints), section("必须问本人的事", task.brief.mustAsk),
  ] : [];
  return [task.goal, ...brief, `${report.stage} · ${status}`,
    `修改项 ${facts.done}/${facts.total} · 工作轮次 ${facts.rounds}/${task.budget.codeRounds} · 工作用时 ${hours.toFixed(1)}/${task.budget.hours} 小时`,
    usage.length ? "已上报用量：" + usage.map(row => row.kind + " " + row.tokens + " tokens").join(" · ") : "用量待后端上报",
    section("已完成", report.progress.done), section("在做", report.progress.doing), section("下一步", report.progress.next),
    section("目标核对", report.goalCheck), section("跟进的判断与依据", report.decisions.map(d => d.what + "：" + d.why)),
    section("纠偏", report.actions), section("要你定", report.askOwner.map(q => q.question + "（倾向：" + q.prefer + "）")),
    section("等你确认的方案", plansForOwner(app, task).map(p => `[${p.title}](${webLink(app, `#/design/${p.id}`)})：确认后才开始编码，跟进不能替你确认`)),
    section("等你确认推送的交付", deliveriesForOwner(app, task).map(d => `[${d.title}](${webLink(app, `#/code/${d.runId}?tab=change`)})：评审已通过，确认后推到 origin`)),
  ].filter(Boolean).join("\n\n");
}

async function updateCard(app: App, task: LongTask, body: string) {
  const thread = getThread(app, task.threadId);
  if (!thread.channel.startsWith("lark") || !thread.key?.includes("#") || !thread.settings.lastMessageId) return;
  const { botOfChannel, withBot } = await import("../core/bot-context.ts");
  const { buildCard, sendLark, updateLarkCard, recordInteraction } = await import("../channels/lark-send.ts");
  const controls = ["ended", "done"].includes(task.status) ? [] : [{ buttons: [
    { text: task.status === "paused" ? "继续" : "暂停", value: task.status === "paused" ? "继续" : "暂停" },
    { text: "加 3 小时", value: "加 3 小时" }, { text: "换跟进的 AI", value: "change-ai" }, { text: "结束", value: "结束", confirm: "确认结束这件长任务？" },
  ] }, ...(task.sourceKind ? [{ buttons: [
    { text: "修改任务书", value: "edit-brief" }, { text: "不用跟进", value: "detach" },
  ] }] : [])];
  const card = buildCard({ title: "长任务进度", subtitle: `由 ${followAiLabel(task.ai)} 跟进`, color: "wathet", blocks: [{ markdown: body }, ...controls] });
  await withBot(botOfChannel(thread.channel), async () => {
    const saved = supervisorState(app, task.id).cardId;
    if (saved) return updateLarkCard(saved, card);
    const sent = await sendLark({ replyTo: thread.settings.lastMessageId!, inThread: true, purpose: "progress", conversationId: thread.id }, { card });
    recordInteraction(app, { messageId: sent.messageId, chatId: thread.key?.split("#")[0] ?? null, conversationId: thread.id, runId: null,
      purpose: "supervisor", allowed: [], payload: { longTaskId: task.id } });
    patchSupervisorState(app, task.id, { cardId: sent.messageId });
  });
}

// Reports and owner controls can arrive while Feishu is still sending or patching this card.
const cardUpdates = new Map<string, Promise<void>>();
async function queueCardUpdate(app: App, task: LongTask, text: string, runId: string) {
  const previous = cardUpdates.get(task.id) ?? Promise.resolve();
  const next = previous.then(() => updateCard(app, task, text))
    .catch(error => { addRunEvent(app, runId, "warning", { message: `更新长任务飞书进度卡失败：${String(error)}` }); });
  cardUpdates.set(task.id, next);
  try { await next; }
  finally { if (cardUpdates.get(task.id) === next) cardUpdates.delete(task.id); }
}

export async function refreshSupervisorCard(app: App, id: string) {
  const { lastReport } = supervisorState(app, id);
  if (!lastReport) return;
  const task = getLongTask(app, id);
  const report = getRun(app, lastReport).output.supervisorReport as Report;
  if (report) await queueCardUpdate(app, task, supervisorProgressText(app, task, report), lastReport);
}

export function flushSupervisorPush(app: App, task: LongTask) {
  const state = supervisorState(app, task.id);
  if (!state.pendingPush) return;
  const plan = deliveryPlan(app, { outlet: "lark" });
  if (plan.when === "later" && plan.at) return scheduleSupervisorTimer(app, task, "push", plan.at);
  const highlights = state.pendingHighlights?.length ? "\n\n**免打扰期间的进展**\n" + state.pendingHighlights.map(entry => "- " + entry).join("\n") : "";
  notify(app, { graceDone: true, userId: task.userId, entity: "item", entityId: task.itemId, title: "长任务跟进", body: state.pendingPush + highlights, link: `#/items/${task.itemId}` });
  patchSupervisorState(app, task.id, { lastPush: now(), pendingPush: null, pendingHighlights: null });
}

export function sendSupervisorSummary(app: App, task: LongTask) {
  const state = supervisorState(app, task.id);
  const hours = task.notifications.summaryHours;
  if (!hours || !state.lastReport || task.status !== "active") return;
  const report = getRun(app, state.lastReport).output.supervisorReport as Report;
  patchSupervisorState(app, task.id, { pendingPush: supervisorProgressText(app, task, report) });
  flushSupervisorPush(app, task);
  scheduleSupervisorTimer(app, task, "summary", new Date(Date.now() + hours * 3600_000).toISOString());
}

function offerOwnerQuestions(app: App, task: LongTask, runId: string, qs: Report["askOwner"]) {
  const waiting = new Map(deliveriesForOwner(app, task).map(d => [d.id, d]));
  const label = (q: Report["askOwner"][number]) => q.deliveries?.length
    ? `${q.question}\n\n${q.deliveries.map(id => `- ${waiting.get(id)?.title ?? id}`).join("\n")}\n\n选「${q.options[0]}」就逐个确认推送到 origin。` : q.question;
  createAsk(app, { runId, userId: task.userId, conversationId: task.threadId,
    question: `「${truncate(task.goal, 80)}」有 ${qs.length} 个问题要你定。`,
    allowText: false, ui: { submitLabel: "确认选择", fields: qs.map((q, i) => ({ id: `q${i}`, type: "choice", label: label(q),
      options: q.options, default: q.prefer, required: true, help: `跟进的判断：建议选「${q.prefer}」。${q.why}` })) },
    context: { handler: "supervisor-questions", longTaskId: task.id, questions: qs, larkApprover: task.userId },
  });
}

/** The owner chose to push: answer each delivery's own card as they would (“确认并推送”). */
async function confirmDeliveries(app: App, task: LongTask, ids: string[], by: string) {
  const { getAsk, answerAsk } = await import("./asks.ts");
  const done: string[] = [], skipped: string[] = [];
  for (const id of ids) {
    let title = id;
    try {
      const card = getAsk(app, id);
      title = (/交办完成：([^*\n]+)/.exec(card.question)?.[1] ?? id).trim();
      if (card.status !== "pending" || card.handler !== "review-done" || longTaskForRun(app, card.runId)?.id !== task.id) { skipped.push(`${title}（已经处理过）`); continue; }
      const confirm = card.options.findIndex(o => o.label.startsWith("确认"));
      if (confirm < 0) { skipped.push(`${title}（卡片上没有确认）`); continue; }
      await answerAsk(app, id, { by, choice: confirm });
      done.push(title);
    } catch (error) {
      skipped.push(`${title}（${(error as Error).message}）`);
    }
  }
  return [done.length ? `已确认推送：${done.join("；")}` : "", skipped.length ? `没有推送：${skipped.join("；")}` : ""].filter(Boolean).join("\n");
}

registerAskHandler("supervisor-questions", async (app, ask, context) => {
  const task = getLongTask(app, String(context.longTaskId));
  if (["ended","done"].includes(task.status)) throw new HttpError(409, "这件长任务已结束");
  const qs = context.questions as Report["askOwner"];
  const { answerWorkerQuestion } = await import("./supervisor-code.ts");
  const choices: string[] = [];
  for (const [i,q] of qs.entries()) {
    const picked = ask.value?.[`q${i}`];
    if (typeof picked !== "string" || !q.options.includes(picked)) throw new HttpError(400, "请在卡片上逐项选择");
    let moved = false;
    try {
      if (q.questionId) await answerWorkerQuestion(app, task.id, q.questionId, picked, ask.answeredBy!);
    } catch (error) {
      // The work moved on after the card went out: the owner's choice still reaches the follow-up, as their words.
      if (!(error instanceof HttpError) || ![404, 409].includes(error.status)) throw error;
      moved = true;
    }
    choices.push(q.question + "：" + picked + (moved ? "（回答时这一项已经处理过，请按这个选择接着做）" : ""));
    if (q.deliveries?.length && picked === q.options[0]) choices.push(await confirmDeliveries(app, task, q.deliveries, ask.answeredBy!));
  }
  await changeLongTask(app, task.id, { action: "supplement", text: choices.join("\n") });
});

export async function submitSupervisorReport(app: App, runId: string, report: Report) {
  const round = getRun(app, runId);
  if (round.kind !== "supervise" || round.status !== "running") throw new HttpError(403, "只有正在推进这一轮的助手能交报告");
  const task = getLongTask(app, String(round.input.longTaskId));
  if (round.output.supervisorReport) throw new HttpError(409, "本轮已经交过报告");
  if (["paused","ended","done"].includes(task.status)) throw new HttpError(409, "本人已暂停或结束长任务");
  if (task.status === "draft" && !report.brief) throw new HttpError(400, "起草轮请在 brief 中交任务书，待本人确认");
  if (task.status === "draft" && report.askOwner.length)
    throw new HttpError(400, "起草轮由宿主发一张任务书确认卡。把需要本人调整的条目写入 brief，askOwner 留空。");
  const autoDraft = !!task.sourceKind && !task.confirmedAt;
  if (autoDraft && !report.brief?.doneWhen.length) throw new HttpError(400, "自动跟进首轮请提交有完成条件的任务书");
  if (!autoDraft && task.status !== "draft" && report.brief?.constraints) throw new HttpError(400, "约束仅由本人修改");
  const { answerWorkerQuestion, checkSupervisorBasis } = await import("./supervisor-code.ts");
  for (const a of report.answers ?? []) {
    checkSupervisorBasis(app, runId, runId, a.basis);
    await answerWorkerQuestion(app, task.id, a.questionId, a.answer, undefined, a.basis);
  }
  // A task question goes to the owner only while it still waits on the follow-up: one it already settled
  // (retried, set aside) would take the owner's answer nowhere.
  for (const q of report.askOwner) {
    const ref = q.questionId && /^task:(\d+):(.+)$/.exec(q.questionId);
    const row = ref ? one<{ state: string; origin: string; seq: number }>(app.db, "select state,origin,seq from code_tasks where id=?", Number(ref[1])) : null;
    if (ref && row && (row.state !== "assistant" || JSON.parse(row.origin).questionId !== ref[2]))
      throw new HttpError(400, `askOwner 里的 ${q.questionId}（T${row.seq}）已经处理过，本人回答不了。要本人决定的另一件事（比如给交办追加轮次）不带 questionId 问。`);
  }
  const waiting = new Set(deliveriesForOwner(app, task).map(d => d.id));
  for (const id of report.askOwner.flatMap(q => q.deliveries ?? []))
    if (!waiting.has(id)) throw new HttpError(400, `deliveries 里的 ${id} 不是本任务等本人确认推送的交付，按“等本人确认推送的交付”一节填`);
  const prior = supervisorState(app, task.id);
  const text = withinTx(app.db, () => {
    if (autoDraft && report.brief) {
      const changed = run(app.db, `update long_tasks set brief=json_patch(brief,?), confirmed_at=?,updated_at=?
        where id=? and confirmed_at is null and status='active'`, JSON.stringify(report.brief), now(), now(), task.id);
      if (!changed.changes) throw new HttpError(409, "任务书已变化，请按当前任务书汇报");
    }
    const text = supervisorProgressText(app, getLongTask(app, task.id), report);
    if (report.status === "done") {
      const facts = supervisorFacts(app, task);
      const pending = one(app.db, "select 1 from asks where conversation_id=? and status='pending' and json_extract(context,'$.handler') in ('supervisor-questions','supervisor-brief') limit 1", task.threadId);
      if (report.askOwner.length || report.brief || facts.active || facts.openItems || facts.pendingQuestions || pending)
        throw new HttpError(409, "仍有运行、修改项、任务书提案或问题待处理");
    }
    saveLongTaskReport(app, task.id, runId, report, text);
    patchSupervisorState(app, task.id, { lastReport: runId, stage: report.stage, reportedAt: now() });
    if (report.brief && !autoDraft) proposeBrief(app, task, runId, report.brief);
    if (report.askOwner.length) offerOwnerQuestions(app, task, runId, report.askOwner);
    return text;
  });
  const next = getLongTask(app, task.id);
  await queueCardUpdate(app, next, text, runId);
  const prefs = task.notifications;
  if (prefs.summaryHours && next.status === "active") scheduleSupervisorTimer(app, next, "summary", new Date(Date.now() + prefs.summaryHours * 3600_000).toISOString());
  if ((prefs.milestones && (prior.stage !== report.stage || report.status === "done")) ||
    (prefs.owner && report.askOwner.length) || (prefs.corrections && report.actions.length)) {
    const highlights = deliveryPlan(app, { outlet: "lark" }).when === "later" ?
      [...new Set([...(supervisorState(app, task.id).pendingHighlights ?? []), `${report.stage} · ${labels[report.status]}`,
        ...report.actions, ...report.askOwner.map(q => q.question)])] : undefined;
    patchSupervisorState(app, task.id, { pendingPush: text, pendingHighlights: highlights });
    flushSupervisorPush(app, task);
  }
  if (next.status === "active") scheduleSupervisorTimer(app, next, "check", new Date(Date.now() + app.config.longTasks.checkMinutes * 60_000).toISOString());
  return text;
}

type Proposal = Partial<LongTask["brief"]>;
const briefLabels = { doneWhen: "怎么算完成", outOfScope: "不做的", scope: "范围（每行一个目录或文件）", constraints: "约束", mustAsk: "必须问本人的事" } as const;

export function editAutoBrief(app: App, task: LongTask) {
  if (!task.sourceKind || !task.confirmedAt || ["done", "ended"].includes(task.status))
    throw new HttpError(409, "当前没有可编辑的自动跟进任务书");
  proposeBrief(app, task, null, task.brief);
}

function proposeBrief(app: App, task: LongTask, runId: string | null, proposed: Proposal) {
  const entries = Object.entries(proposed) as [keyof Proposal, string[]][];
  const prior = supervisorState(app, task.id).briefAsk;
  if (prior) cancelAsk(app, prior, "助手已提交新版任务书");
  const fields: UiField[] = entries.map(([key, values]) => ({
    type: "textarea", id: key, label: briefLabels[key], default: values.join("\n"), required: key === "doneWhen",
  }));
  if (!task.confirmedAt) {
    fields.push({ type: "textarea", id: "mustAsk", label: "必须问本人的事", default: task.brief.mustAsk.join("\n"), required: true });
    if (!proposed.constraints) fields.push({ type: "textarea", id: "constraints", label: "约束", default: task.brief.constraints.join("\n"), required: false });
    fields.push({ type: "number", id: "hours", label: "总时长（小时）", required: true, min: 0.01, default: task.budget.hours },
      { type: "number", id: "codeRounds", label: "工作轮数", required: true, min: 1, default: task.budget.codeRounds },
      { type: "number", id: "dailyWakes", label: "每日跟进唤醒上限", required: true, min: 1, default: task.budget.dailyWakes });
  }
  const ask = createAsk(app, { runId, conversationId: task.threadId, userId: task.userId, allowText: false,
    question: `请确认「${task.goal}」的跟进任务书。可以直接修改下面各项。`,
    ui: { submitLabel: "确认任务书", fields },
    context: { handler: "supervisor-brief", longTaskId: task.id, larkApprover: task.userId, proposed },
  });
  patchSupervisorState(app, task.id, { briefAsk: ask.id });
}

registerAskHandler("supervisor-brief", async (app, ask, context) => {
  const task = getLongTask(app, String(context.longTaskId));
  if (supervisorState(app, task.id).briefAsk !== ask.id) throw new HttpError(409, "请使用最新任务书确认卡");
  const proposed = context.proposed as Proposal;
  const changes = Object.fromEntries(Object.keys(proposed).map(key =>
    [key, String(ask.value?.[key] ?? "").split("\n").map(s => s.trim()).filter(Boolean)]));
  withinTx(app.db, () => {
    let budget: LongTask["budget"] | undefined;
    if (!task.confirmedAt) {
      budget = { hours: Number(ask.value?.hours), codeRounds: Number(ask.value?.codeRounds), dailyWakes: Number(ask.value?.dailyWakes) };
      for (const key of ["constraints", "mustAsk"]) changes[key] = String(ask.value?.[key] ?? "").split("\n").map(s => s.trim()).filter(Boolean);
    }
    confirmLongTaskBrief(app, task.id, changes, budget);
    patchSupervisorState(app, task.id, { briefAsk: null });
  });
  await refreshSupervisorCard(app, task.id);
});


registerAskHandler("supervisor-ai", async (app, ask, context) => {
  const task = getLongTask(app, String(context.longTaskId));
  const values = ask.value ?? {};
  const profile = String(values.profile ?? "").trim();
  await changeLongTask(app, task.id, { action: "ai", ai: { profile,
    model: String(values.model ?? "").trim() || undefined, effort: String(values.effort ?? "").trim() || undefined } });
});
