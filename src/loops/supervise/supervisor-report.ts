import { seqFilter } from "../../core/seq.ts";
import { longTasksActive, requireLongTasks } from "./state.ts";
import type { SupervisorReport as Report } from "./supervisor-schema.ts";
import { returnChildReport } from "./wakes.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx, dbAfter } from "../../core/db.ts";
import { deliveryPlan, notify, type NotifyTone } from "../../kernel/asks/notify.ts";
import { HttpError, now, webLink, sameJson, zonedParts } from "../../core/util.ts";
import { cancelAsk, createAsk, getAsk, registerAskHandler, type Ask } from "../../kernel/asks/asks.ts";
import { requireAnswerer } from "../../kernel/asks/recipients.ts";
import { confirmLongTaskBrief, changeLongTask, followAiLabel, getLongTask, longTaskName, saveLongTaskReport, type LongTask } from "./long-tasks.ts";
import { addRunEvent, getRun } from "../../kernel/agent/run/runs.ts";
import { patchSupervisorState, scheduleSupervisorTimer, supervisorFacts, supervisorHours, supervisorUsage, supervisorState, waitingTaskQuestions, wakesToday } from "./supervisor.ts";
import { longTaskForRun } from "./supervisor-code.ts";
import { getThread } from "../../kernel/agent/session/threads.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import { supervisorCardInput } from "./long-task-card.ts";
import type { UiField } from "../../kernel/asks/ui-blocks.ts";

const labels: Record<Report["status"], string> = { "on-track": "按计划推进", drifting: "正在纠偏", stuck: "遇到阻塞", "needs-owner": "等你决定", done: "已完成" };

/** Keep the existing refusal text while the host policy decides who may answer. */
async function supervisorAnswerer(app: App, _ask: Ask, context: Record<string, unknown>, by: string) {
  try { await requireAnswerer(app, context, by); }
  catch (error) {
    if (error instanceof HttpError && error.status === 403) throw new HttpError(403, "只有这次使用飞书身份的成员能批准");
    throw error;
  }
}

/** Plans of this task's delegations waiting on the owner's card: the follow-up cannot confirm them, so the card says so. */
export async function plansForOwner(app: App, task: LongTask) {
  return seqFilter(await all<{ id: string; title: string; root: string }>(app.db, `select d.id, d.title, json_extract(a.context,'$.rootId') root
    from asks a join designs d on d.id=json_extract(a.context,'$.designId')
    where a.status='pending' and a.user_id=? and json_extract(a.context,'$.handler')='design-confirm' order by a.created_at`, task.userId), async p => (await longTaskForRun(app, p.root))?.id === task.id);
}

/**
 * Changes of this task that passed review and wait for the owner to confirm the push (the “交办完成” card). Pushing is
 * the owner's call: the follow-up checks them and asks once for all; the owner's “confirm” answers each card.
 */
export async function deliveriesForOwner(app: App, task: LongTask) {
  return (await seqFilter(await all<{ id: string; run_id: string; question: string }>(app.db, `select id, run_id, question from asks
    where status='pending' and user_id=? and json_extract(context,'$.handler')='review-done' order by created_at`, task.userId), async a => (await longTaskForRun(app, a.run_id))?.id === task.id))
    .map(a => ({ id: a.id, runId: a.run_id, title: (/交办完成：([^*\n]+)/.exec(a.question)?.[1] ?? a.question.split("\n")[0]).trim() }));
}

/**
 * The round's full record, for the item's timeline, the web and `/跟进`: the brief, the numbers and everything
 * the report said. What the owner is sent is `ownerNotice`, which leaves out what does not change.
 */
export async function supervisorProgressText(app: App, task: LongTask, report: Report, factsGiven?: Awaited<ReturnType<typeof supervisorFacts>>, usageGiven?: Awaited<ReturnType<typeof supervisorUsage>>) {
  const facts = factsGiven === undefined ? await supervisorFacts(app, task) : factsGiven;
  const usage = usageGiven === undefined ? await supervisorUsage(app, task) : usageGiven;
  const hours = await supervisorHours(app, task);
  const section = (name: string, entries: string[]) => entries.length ? `**${name}**\n${entries.map(text => "- " + text).join("\n")}` : "";
  const status = task.status === "paused" ? "已暂停" : task.status === "ended" ? "已结束" : labels[report.status];
  const brief = task.sourceKind ? [
    section("完成条件", task.brief.doneWhen), section("不做的事", task.brief.outOfScope), section("范围", task.brief.scope),
    section("约束", task.brief.constraints), section("必须问本人的事", task.brief.mustAsk),
  ] : [];
  return [task.goal, ...brief, `${report.stage} · ${status}`,
    `修改项 ${facts.done}/${facts.total} · 工作轮次 ${facts.rounds}/${task.budget.codeRounds} · 工作用时 ${hours.toFixed(1)}/${task.budget.hours} 小时`,
    usage.length ? "已上报用量：" + usage.map(row => row.kind + " " + row.tokens + " tokens").join(" · ") : "",
    section("已完成", report.progress.done), section("在做", report.progress.doing), section("下一步", report.progress.next),
    section("目标核对", report.goalCheck), section("跟进的判断与依据", report.decisions.map(d => d.what + "：" + d.why)),
    section("纠偏", report.actions), section("要你定", report.askOwner.map(q => q.question + "（倾向：" + q.prefer + "）")),
    section("等你确认的方案", (await plansForOwner(app, task)).map(p => `[${p.title}](${webLink(app, `#/design/${p.id}`)})：确认后才开始编码，跟进不能替你确认`)),
    section("等你确认推送的交付", (await deliveriesForOwner(app, task)).map(d => `[${d.title}](${webLink(app, `#/code/${d.runId}?tab=change`)})：评审已通过，确认后推到 origin，没有 origin 的仓库合进本地分支`)),
  ].filter(Boolean).join("\n\n");
}

/** One entry of a card: its first sentences up to about `max` characters shown; a link is never cut in half. */
function clip(markdown: string, max = 90) {
  const text = markdown.replace(/\s*\n+\s*/g, " ").trim();
  const shown = (part: string) => part.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").length;
  if (shown(text) <= max) return text;
  let out = "", length = 0, stop = 0;
  for (const part of text.match(/\[[^\]]*\]\([^)]*\)|[\s\S]/g) ?? []) {
    const size = shown(part);
    if (length + size > max) break;
    out += part;
    length += size;
    if (/^[。；！？!?;]$/.test(part)) stop = out.length;
  }
  out = stop >= max / 3 ? out.slice(0, stop) : out.trimEnd() + "…";
  // A bold that the cut left open would run to the end of the card.
  return (out.match(/\*\*/g) ?? []).length % 2 ? out.replace(/\*\*(?![\s\S]*\*\*)/, "") : out;
}

/** The questions of this task still waiting on the owner's card (answered ones are gone). */
export async function questionsForOwner(app: App, task: LongTask) {
  return (await all<{ questions: string }>(app.db, `select json_extract(context,'$.questions') questions from asks
    where conversation_id=? and status='pending' and json_extract(context,'$.handler')='supervisor-questions' order by created_at`, task.threadId))
    .flatMap(row => JSON.parse(row.questions) as Report["askOwner"]);
}

/** What the owner's card shows of the last new things: this many, the rest as a count. */
const NEWS_SHOWN = 3, NEWS_KEPT = 30, WAITS_SHOWN = 4;

type OwnerNotice = { title: string; headline: string; body: string; tone?: NotifyTone;
  /** What the card says apart from the running numbers: a card that differs only in those is not sent again. */
  gist: string;
  /** Reasons for a new message, each given once: a newer card without a new reason edits the one already sent. */
  keys: string[] };

/**
 * What the owner is told about the task now, to fit a phone screen: where it stands, what waits on them, what was
 * finished since the last message and what is being done. The brief, the completion criteria and the rest of the
 * round's record stay on the web (supervisorProgressText).
 */
export async function ownerNotice(app: App, task: LongTask, reportGiven?: Report | null): Promise<OwnerNotice> {
  const report = reportGiven === undefined ? await lastReport(app, task.id) : reportGiven;
  const state = await supervisorState(app, task.id);
  const facts = await supervisorFacts(app, task), hours = await supervisorHours(app, task);
  const closed = task.status === "ended" || task.status === "done";
  const section = (name: string, entries: string[]) => entries.length ? `**${name}**\n${entries.map(text => "- " + text).join("\n")}` : "";
  // A question asked twice (cards from before repeats were held back) is one thing to decide.
  const questions = closed ? [] : (await questionsForOwner(app, task)).filter((q, i, list) => list.findIndex(other => other.question === q.question) === i);
  const plans = closed ? [] : await plansForOwner(app, task), deliveries = closed ? [] : await deliveriesForOwner(app, task);
  const waits = [
    // The question itself is its first paragraph; what follows it (the situation, the grounds) is on its own card.
    ...questions.map(q => `${clip(q.question.split("\n")[0], 60)}（倾向：${clip(q.prefer, 30)}）`),
    ...(!closed && state.briefAsk ? [task.confirmedAt ? "任务书的改动等你确认" : "任务书等你确认"] : []),
    ...plans.map(p => `[${p.title}](${webLink(app, `#/design/${p.id}`)})：方案等你确认，确认后才开始编码`),
    ...deliveries.map(d => `[${d.title}](${webLink(app, `#/code/${d.runId}?tab=change`)})：评审已通过，等你确认推送`),
  ];
  const stall = !closed && task.status !== "paused" ? state.stalled : undefined;
  const blocked = stall ? clip(stall.why, 80).replace(/[。.；;，,\s]+$/, "") : "";
  const stuck = task.status === "active" && report?.status === "stuck";
  // The day's rounds are used up: the host starts none by itself until midnight (the owner still can).
  const today = await wakesToday(app, task), spent = task.status === "active" && !stall && today.spent;
  // Waiting on the owner without a question of its own (a plan or a delivery has its card; or it only says so).
  // A report whose questions are all answered is about to be followed by the next round.
  const asking = task.status === "active" && report?.status === "needs-owner" && !report.askOwner.length;
  const headline = task.status === "done" ? "已完成" : task.status === "ended" ? "已结束" : task.status === "paused" ? "已暂停"
    : blocked ? "跟进停住了" : waits.length ? `等你定 ${waits.length} 件事` : stuck ? "卡住了" : asking ? "等你决定"
    : report?.status === "drifting" ? "正在纠偏" : "按计划推进";
  const over = (used: number, budget: number) => used >= budget ? "（已用完）" : "";
  const numbers = [
    facts.total ? `修改项 ${facts.done}/${facts.total}` : "",
    `工作轮次 ${facts.rounds}/${task.budget.codeRounds}${over(facts.rounds, task.budget.codeRounds)}`,
    `工作用时 ${hours.toFixed(1)}/${task.budget.hours} 小时${over(hours, task.budget.hours)}`,
  ].filter(Boolean).join(" · ");
  const news = (state.news ?? []).filter(entry => !state.newsFrom || entry.at > state.newsFrom);
  const recent = news.slice(-NEWS_SHOWN).map(entry => clip(entry.text));
  const text = async (numbers: string) => [
    task.status === "paused" ? "跟进停在这里，不再推进，也不再提醒。有空了点「继续」。"
      : task.status === "ended" ? (task.sourceKind ? "已经不跟进了，这件事按原来的方式继续，之前的报告都保留。" : "跟进已结束，之前的报告和工作都保留。")
      // What the host's own records explain (a spent quota, a backend turned off) it sees clear by itself.
      : stall ? `跟进的 AI（${await followAiLabel(task.ai)}）现在用不了：${blocked}。${stall.watch ? "它恢复以后会自己接着跟进；不想等" : "跟进先停在这里，不会自己再试；要继续"}就换一个跟进的 AI，或点「再试一次」。`
      : spent ? `今天的 ${today.limit} 轮跟进用完了，零点以后接着跟进。要它现在就看，点「现在跟进一轮」，或直接在这件任务的话题里说。` : "",
    [report ? `**${report.stage}**` : "", numbers].filter(Boolean).join("　"),
    section("等你", [...waits.slice(0, WAITS_SHOWN), ...(waits.length > WAITS_SHOWN ? [`另有 ${waits.length - WAITS_SHOWN} 件`] : [])]),
    questions.length ? "问题在另一张卡片上选。" : "",
    section(state.newsFrom ? "上次提醒后的进展" : "进展", [...recent, ...(news.length > recent.length ? [`另有 ${news.length - recent.length} 条，在网页里`] : [])]),
    task.status === "done" && report ? section("目标核对", report.goalCheck.slice(0, 4).map(text => clip(text))) : "",
    task.status === "active" && report ? section(stuck ? "卡在哪" : "在做", report.progress.doing.slice(0, 2).map(text => clip(text))) : "",
  ].filter(Boolean).join("\n\n");
  const title = `长任务「${await longTaskName(app, task)}」：${headline}`;
  const keys = [
    ...(task.status === "done" ? ["done"] : []),
    ...(blocked ? [`blocked:${blocked}`] : []),
    ...(stuck ? [`stuck:${report!.stage}`] : []),
    // What waits on the owner has a card of its own that asks (a question, a plan, a delivery, the brief): that
    // card is the message, this one only says so. Waiting on them with nothing asked anywhere is said here.
    ...(asking && !waits.length ? [`asking:${report!.stage}`] : []),
    // Said once a day: from here it only moves when the owner says so.
    ...(spent ? [`spent:${today.day}`] : []),
  ];
  return { title, headline, body: await text(numbers), gist: title + "\n" + await text(numbers.replace(/[\d.]+/g, "")), keys,
    ...(task.status === "done" ? { tone: "done" as const } : waits.length || blocked || stuck || asking || spent ? { tone: "warning" as const } : {}) };
}

async function lastReport(app: App, id: string) {
  const { lastReport } = await supervisorState(app, id);
  return lastReport ? ((await getRun(app, lastReport)).output.supervisorReport as Report | undefined) ?? null : null;
}

/**
 * Keep the owner's own card of the task (their private chat; a notification with `view: "long-task"`, whose
 * buttons pause, resume and end it). A new message goes out only for a reason not given before: a follow-up the
 * owner asked for started, the task is done, it is stuck, its AI cannot run, it waits on the owner with nothing
 * asked on a card of its own. Whatever else changed — a question included: its own card is the message — edits
 * the card already sent, without a ping; nothing changed sends nothing. A paused or ended task never sends a new
 * one. A follow-up that attached itself (`quietStart`) is first heard of in the day's list (`later`), and until
 * that has gone out as a card its newer states wait in its place.
 */
export async function tellOwner(app: App, id: string) {
  if (!longTasksActive()) return;
  try {
    const task = await getLongTask(app, id);
    const state = await supervisorState(app, id);
    const report = await lastReport(app, id);
    if (task.status === "draft" || (!report && !state.stalled)) return;
    let notice = await ownerNotice(app, task, report);
    // Reasons given today count as given: a stall that clears and comes back, a wait that flips, is one message a day.
    const day = zonedParts(Date.now(), app.config.timezone).date;
    const givenToday = state.told?.today?.day === day ? state.told.today.keys : [];
    const told = [...state.told?.keys ?? [], ...givenToday];
    const prefs = task.notifications;
    const first = !state.ownerCard;
    const reasons = notice.keys.filter(key => !told.includes(key)).filter(key => key === "done" ? prefs.milestones : prefs.owner);
    const today = (given: string[]) => ({ day, keys: [...new Set([...givenToday, ...given])] });
    const send = (opts: { replaces?: string; urgency?: "later"; push?: boolean } = {}) => notify(app, { graceDone: true, userId: task.userId, entity: "item", entityId: task.itemId, sourceRefs: [],
      title: notice.title, body: notice.body, link: `#/items/${task.itemId}`, view: "long-task", runId: state.lastReport ?? null,
      ...(notice.tone ? { tone: notice.tone } : {}), ...(opts.replaces ? { replaces: opts.replaces } : {}), ...(opts.urgency ? { urgency: opts.urgency } : {}) },
      { push: opts.push !== false });
    // The notification the card stands as now: sent as a card of its own, still waiting for the day's list
    // (`held`), gone out as a line of that list (`listed`), or none of these (never pushed).
    const earlier = first ? undefined : await one<{ card: string | null; held: number | null; listed: number }>(app.db,
      `select json_extract(context,'$.larkMessageId') card, json_extract(context,'$.held') held, coalesce(json_extract(context,'$.pushed.channel'),'')='bundle' listed
       from notifications where id=?`, state.ownerCard!);
    // Pausing and ending are the owner's own doing, and a pause means not hearing of the task until they resume it.
    const open = task.status !== "paused" && task.status !== "ended";
    if (open && (reasons.length || (first && prefs.milestones && !state.quietStart))) {
      const plan = await deliveryPlan(app, { outlet: "lark" });
      if (plan.when === "later" && plan.at) await scheduleSupervisorTimer(app, task, "push", plan.at);
      else {
        // The new card lists what was finished since the message before it.
        await patchSupervisorState(app, id, { newsFrom: state.lastPush ?? null, lastPush: now() });
        notice = await ownerNotice(app, task, report);
        // One that never became a card is taken over by this message, so the list does not bring its old state later.
        await patchSupervisorState(app, id, { ownerCard: (await send(earlier && !earlier.card && (earlier.held || earlier.listed) ? { replaces: state.ownerCard } : {})).id, told: { gist: notice.gist, keys: notice.keys, today: today(reasons) } });
        return;
      }
    }
    // A reason still waiting for quiet hours to end stays ungiven, so the morning's message is sent.
    const keys = notice.keys.filter(key => !reasons.includes(key));
    if (first) {
      if (open && prefs.milestones && state.quietStart && !reasons.length)
        await patchSupervisorState(app, id, { ownerCard: (await send({ urgency: "later" })).id, told: { gist: notice.gist, keys, today: today([]) }, lastPush: now() });
      return;
    }
    if (state.told?.gist === notice.gist) return;
    try {
      // The card is edited where it is. Before there is one: what still waits for the day's list waits on with
      // the newer state; what went out as a line of that list, or was never sent, is only kept up in the web list
      // — the next reason sends a card.
      const sent = await send({ replaces: state.ownerCard, ...(earlier?.card ? {} : earlier?.held ? { urgency: "later" as const } : { push: false }) });
      await patchSupervisorState(app, id, { ownerCard: sent.id, told: { gist: notice.gist, keys, today: today([]) } });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      // The notification behind the card is gone: the next reason sends a new one.
      await patchSupervisorState(app, id, { ownerCard: null, told: null });
    }
  } catch (error) {
    console.warn(`[omem] 长任务 ${id} 的进度卡没有更新：${(error as Error).message}`);
  }
}

async function updateCard(app: App, task: LongTask, record: string) {
  const thread = await getThread(app, task.threadId);
  if (!thread.channel.startsWith("lark") || !thread.key?.includes("#") || !thread.settings.lastMessageId) return;
  const handler = extensions("longTaskCards")[0];
  if (!handler) return;
  const input = await supervisorCardInput(app, task, record);
  const saved = await one<{ id: string }>(app.db, "select id from asks where conversation_id=? and status='pending' and json_extract(context,'$.handler')='supervisor' and json_extract(context,'$.longTaskId')=? order by created_at desc limit 1", task.threadId, task.id);
  let ask;
  if (saved) {
    await run(app.db, "update asks set ui=? where id=?", JSON.stringify(input.ui), saved.id);
    ask = await getAsk(app, saved.id);
  } else ask = await createAsk(app, input);
  await handler.progress(app, task, ask);
}

// Reports and owner controls can arrive while Feishu is still sending or patching this card.
const cardUpdates = new Map<string, Promise<void>>();
async function queueCardUpdate(app: App, task: LongTask, text: string, runId: string) {
  const previous = cardUpdates.get(task.id) ?? Promise.resolve();
  const next = previous.then(() => dbAfter(() => updateCard(app, task, text)))
    .catch(error => dbAfter(async () => { await addRunEvent(app, runId, "warning", { message: `更新长任务飞书进度卡失败：${String(error)}` }); }));
  cardUpdates.set(task.id, next);
  try { await next; }
  finally { if (cardUpdates.get(task.id) === next) cardUpdates.delete(task.id); }
}

/** The task changed outside a report (the owner's controls, a plan card sent or answered): both cards follow. */
export async function refreshSupervisorCard(app: App, id: string) {
  if (!longTasksActive()) return;
  await tellOwner(app, id);
  const { lastReport } = await supervisorState(app, id);
  if (!lastReport) return;
  const task = await getLongTask(app, id);
  const report = (await getRun(app, lastReport)).output.supervisorReport as Report;
  if (report) await queueCardUpdate(app, task, await supervisorProgressText(app, task, report), lastReport);
}

/** Quiet hours ended (the `push` timer): what waited for them goes out, if it still holds. */
export async function flushSupervisorPush(app: App, task: LongTask) {
  await tellOwner(app, task.id);
}

/** The same thing asked again: the task question it answers, or the same words, choices and deliveries. */
const sameQuestion = (a: Report["askOwner"][number], b: Report["askOwner"][number]) =>
  a.questionId && b.questionId ? a.questionId === b.questionId
    : a.question === b.question && sameJson([a.options, a.deliveries ?? []], [b.options, b.deliveries ?? []]);

async function offerOwnerQuestions(app: App, task: LongTask, runId: string, asked: Report["askOwner"]) {
  // A round that still waits on the owner repeats its question: the card already sent stands, no second one.
  const pending = await questionsForOwner(app, task);
  const qs = asked.filter(q => !pending.some(p => sameQuestion(p, q)));
  if (!qs.length) return;
  const waiting = new Map((await deliveriesForOwner(app, task)).map(d => [d.id, d]));
  const label = (q: Report["askOwner"][number]) => q.deliveries?.length
    ? `${q.question}\n\n${q.deliveries.map(id => `- ${waiting.get(id)?.title ?? id}`).join("\n")}\n\n选「${q.options[0]}」就逐个确认推送到 origin。` : q.question;
  await createAsk(app, { runId, userId: task.userId, decision: { action: "identity.use", ownerId: task.userId }, conversationId: task.threadId,
    question: `长任务「${await longTaskName(app, task)}」有 ${qs.length} 个问题要你定。`,
    allowText: false, ui: { submitLabel: "确认选择", fields: qs.map((q, i) => ({ id: `q${i}`, type: "choice", label: label(q),
      options: q.options, default: q.prefer, required: true, help: `跟进的判断：建议选「${q.prefer}」。${q.why}` })),
      // No time for it now: pausing is one press away, and the question stays to be answered later.
      actions: [{ text: "暂停这件长任务", action: `long-task:pause:${task.id}` }] },
    context: { handler: "supervisor-questions", longTaskId: task.id, questions: qs },
  });
}

/**
 * Question cards of a task that ask what a newer card of the same task asks again (sent before repeats were held
 * back): the newest of each question stays, a card with nothing else on it is closed. Run at start; doing it
 * again finds nothing. Returns how many were closed.
 */
export async function sweepRepeatedQuestions(app: App): Promise<number> {
  if (!longTasksActive()) return 0;
  const open = await all<{ id: string; task: string; questions: string }>(app.db, `select id, json_extract(context,'$.longTaskId') task, json_extract(context,'$.questions') questions
    from asks where status='pending' and json_extract(context,'$.handler')='supervisor-questions' order by created_at desc, id desc`);
  const kept = new Map<string, Report["askOwner"]>();
  const touched = new Set<string>();
  let closed = 0;
  for (const ask of open) {
    const questions = JSON.parse(ask.questions ?? "[]") as Report["askOwner"];
    const newer = kept.get(ask.task) ?? [];
    if (questions.length && questions.every(q => newer.some(k => sameQuestion(k, q)))) {
      await cancelAsk(app, ask.id, "同一个问题有更新的卡片，在那张上回答");
      touched.add(ask.task);
      closed++;
    } else kept.set(ask.task, [...newer, ...questions]);
  }
  // Each task's own card counts what waits on the owner: it follows.
  for (const id of touched) await tellOwner(app, id);
  return closed;
}

/** The owner chose to push: answer each delivery's own card as they would (“确认并推送”). */
async function confirmDeliveries(app: App, task: LongTask, ids: string[], by: string) {
  const { getAsk, answerAsk } = await import("../../kernel/asks/asks.ts");
  const done: string[] = [], skipped: string[] = [];
  for (const id of ids) {
    let title = id;
    try {
      const card = await getAsk(app, id);
      title = (/交办完成：([^*\n]+)/.exec(card.question)?.[1] ?? id).trim();
      if (card.status !== "pending" || card.handler !== "review-done" || (await longTaskForRun(app, card.runId))?.id !== task.id) { skipped.push(`${title}（已经处理过）`); continue; }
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
  const task = await getLongTask(app, String(context.longTaskId));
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
  // The answered questions leave the owner's card at once, not with the next round's report.
  await tellOwner(app, task.id);
}, supervisorAnswerer);

export async function submitSupervisorReport(app: App, runId: string, report: Report) {
  requireLongTasks();
  const round = await getRun(app, runId);
  if (round.kind !== "supervise" || round.status !== "running") throw new HttpError(403, "只有正在推进这一轮的助手能交报告");
  const task = await getLongTask(app, String(round.input.longTaskId));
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
    await checkSupervisorBasis(app, runId, runId, a.basis);
    await answerWorkerQuestion(app, task.id, a.questionId, a.answer, undefined, a.basis);
  }
  // A task question goes to the owner only while it still waits on the follow-up: one it already settled
  // (retried, set aside) would take the owner's answer nowhere.
  for (const q of report.askOwner) {
    const ref = q.questionId && /^task:(\d+):(.+)$/.exec(q.questionId);
    const row = ref ? await one<{ state: string; origin: string; seq: number }>(app.db, "select state,origin,seq from code_tasks where id=?", Number(ref[1])) : null;
    if (ref && row && (row.state !== "assistant" || JSON.parse(row.origin).questionId !== ref[2]))
      throw new HttpError(400, `askOwner 里的 ${q.questionId}（T${row.seq}）已经处理过，本人回答不了。要本人决定的另一件事（比如给交办追加轮次）不带 questionId 问。`);
  }
  // “Waiting on the owner” with nothing asked while a delegation's question waits on the follow-up: the owner
  // sees only askOwner (a round once wrote in its decisions that it had asked, and no card ever went out).
  if (report.status === "needs-owner" && !report.askOwner.length) {
    const carded = new Set((await questionsForOwner(app, task)).map(q => q.questionId));
    const settled = new Set((report.answers ?? []).map(a => a.questionId));
    const open = (await waitingTaskQuestions(app, task)).filter(q => !carded.has(q.questionId) && !settled.has(q.questionId));
    if (open.length)
      throw new HttpError(400, `状态写的是等本人决定（needs-owner），askOwner 却是空的：本人只看得到 askOwner 里的问题，写在 decisions、progress 或你自己会话里的问不到本人。还在等你的下游问题：${
        open.slice(0, 6).map(q => `T${q.seq}（${q.questionId}）「${q.title.slice(0, 40)}」`).join("、")}${open.length > 6 ? ` 等 ${open.length} 个` : ""}。要本人定的写进 askOwner 并带上它的 questionId，你能答的写进 answers。等的只是已经发出的方案卡、交付卡或问题卡时，状态不要写 needs-owner，在 progress 里写明在等哪一张。`);
  }
  const waiting = new Set((await deliveriesForOwner(app, task)).map(d => d.id));
  for (const id of report.askOwner.flatMap(q => q.deliveries ?? []))
    if (!waiting.has(id)) throw new HttpError(400, `deliveries 里的 ${id} 不是本任务等本人确认推送的交付，按“等本人确认推送的交付”一节填`);
  const prior = await supervisorState(app, task.id);
  const text = await withinTx(app.db, async () => {
    if (autoDraft && report.brief) {
      const changed = await run(app.db, `update long_tasks set brief=json_patch(brief,?), confirmed_at=?,updated_at=?
        where id=? and confirmed_at is null and status='active'`, JSON.stringify(report.brief), now(), now(), task.id);
      if (!changed.changes) throw new HttpError(409, "任务书已变化，请按当前任务书汇报");
    }
    const text = await supervisorProgressText(app, await getLongTask(app, task.id), report);
    if (report.status === "done") {
      const facts = await supervisorFacts(app, task);
      const pending = await one(app.db, "select 1 from asks where conversation_id=? and status='pending' and json_extract(context,'$.handler') in ('supervisor-questions','supervisor-brief') limit 1", task.threadId);
      if (report.askOwner.length || report.brief || facts.active || facts.openItems || facts.pendingQuestions || pending)
        throw new HttpError(409, "仍有运行、修改项、任务书提案或问题待处理");
    }
    await saveLongTaskReport(app, task.id, runId, report, text);
    if (report.status === "done" && task.sourceKind === "agentWork" && task.sourceId) {
      const source = await getRun(app, task.sourceId);
      const target = source.input.returnReportTo;
      if (typeof target === "string") await returnChildReport(app, { id: runId, parentId: source.id }, target, "调研", task.goal, text);
    }
    // What this round finished or corrected, for the owner's card (ownerNotice); the same entry is kept once.
    const news = [...(prior.news ?? [])];
    for (const entry of [...report.progress.done, ...report.actions.map(action => "纠偏：" + action)])
      if (!news.some(known => known.text === entry)) news.push({ at: now(), text: entry });
    await patchSupervisorState(app, task.id, { lastReport: runId, stage: report.stage, reportedAt: now(), news: news.slice(-NEWS_KEPT), stalled: null });
    if (report.brief && !autoDraft) await proposeBrief(app, task, runId, report.brief);
    if (report.askOwner.length) await offerOwnerQuestions(app, task, runId, report.askOwner);
    return text;
  });
  const next = await getLongTask(app, task.id);
  await tellOwner(app, task.id);
  await queueCardUpdate(app, next, text, runId);
  if (next.status === "active") await scheduleSupervisorTimer(app, next, "check", new Date(Date.now() + app.config.longTasks.checkMinutes * 60_000).toISOString());
  return text;
}

type Proposal = Partial<LongTask["brief"]>;
const briefLabels = { doneWhen: "怎么算完成", outOfScope: "不做的", scope: "范围（每行一个目录或文件）", constraints: "约束", mustAsk: "必须问本人的事" } as const;

export async function editAutoBrief(app: App, task: LongTask) {
  requireLongTasks();
  if (!task.sourceKind || !task.confirmedAt || ["done", "ended"].includes(task.status))
    throw new HttpError(409, "当前没有可编辑的自动跟进任务书");
  await proposeBrief(app, task, null, task.brief);
}

async function proposeBrief(app: App, task: LongTask, runId: string | null, proposed: Proposal) {
  const entries = Object.entries(proposed) as [keyof Proposal, string[]][];
  const prior = (await supervisorState(app, task.id)).briefAsk;
  if (prior) await cancelAsk(app, prior, "助手已提交新版任务书");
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
  const ask = await createAsk(app, { runId, conversationId: task.threadId, userId: task.userId, decision: { action: "identity.use", ownerId: task.userId }, allowText: false,
    question: `请确认长任务「${await longTaskName(app, task)}」的跟进任务书。可以直接修改下面各项。`,
    ui: { submitLabel: "确认任务书", fields },
    context: { handler: "supervisor-brief", longTaskId: task.id, proposed },
  });
  await patchSupervisorState(app, task.id, { briefAsk: ask.id });
}

registerAskHandler("supervisor-brief", async (app, ask, context) => {
  const task = await getLongTask(app, String(context.longTaskId));
  if ((await supervisorState(app, task.id)).briefAsk !== ask.id) throw new HttpError(409, "请使用最新任务书确认卡");
  const proposed = context.proposed as Proposal;
  const changes = Object.fromEntries(Object.keys(proposed).map(key =>
    [key, String(ask.value?.[key] ?? "").split("\n").map(s => s.trim()).filter(Boolean)]));
  await withinTx(app.db, async () => {
    let budget: LongTask["budget"] | undefined;
    if (!task.confirmedAt) {
      budget = { hours: Number(ask.value?.hours), codeRounds: Number(ask.value?.codeRounds), dailyWakes: Number(ask.value?.dailyWakes) };
      for (const key of ["constraints", "mustAsk"]) changes[key] = String(ask.value?.[key] ?? "").split("\n").map(s => s.trim()).filter(Boolean);
    }
    await confirmLongTaskBrief(app, task.id, changes, budget);
    await patchSupervisorState(app, task.id, { briefAsk: null });
  });
  await refreshSupervisorCard(app, task.id);
}, supervisorAnswerer);


/** Ask the owner, in the task's own conversation, which AI follows it from here (answered by supervisor-ai). */
export async function askFollowAi(app: App, task: LongTask) {
  requireLongTasks();
  await createAsk(app, { conversationId: task.threadId, runId: null, userId: task.userId, decision: { action: "identity.use", ownerId: task.userId }, question: "这件长任务接下来由哪个 AI 跟进？",
    context: { handler: "supervisor-ai", longTaskId: task.id }, allowText: false,
    ui: { submitLabel: "更换跟进的 AI", fields: [
      { type: "text", id: "profile", label: "后端", required: true, default: task.ai.profile },
      { type: "text", id: "model", label: "模型", required: false, default: task.ai.model },
      { type: "text", id: "effort", label: "思考强度", required: false, default: task.ai.effort },
    ] } });
}

registerAskHandler("supervisor-ai", async (app, ask, context) => {
  const task = await getLongTask(app, String(context.longTaskId));
  const values = ask.value ?? {};
  const profile = String(values.profile ?? "").trim();
  await changeLongTask(app, task.id, { action: "ai", ai: { profile,
    model: String(values.model ?? "").trim() || undefined, effort: String(values.effort ?? "").trim() || undefined } });
}, supervisorAnswerer);
