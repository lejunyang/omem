import { requireLongTasks } from "./state.ts";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { allProfiles, supervisorAiSchema } from "../../core/config.ts";
import { one, run, withinTx } from "../../core/db.ts";
import { getSpace } from "../../core/spaces.ts";
import { canWrite } from "../../core/users.ts";
import { HttpError, newId, now, truncate } from "../../core/util.ts";
import { itemAccess } from "../../context/items/access.ts";
import { addItemEvent, upsertItem } from "../../context/items/store.ts";
import { groupPick, policyScope } from "../../kernel/agent/prompt/ai-policy.ts";
import { validateExecution } from "../../kernel/agent/execution.ts";
import { aiLine } from "../../kernel/agent/ai/model-names.ts";
import { setRunOutput } from "../../kernel/agent/run/runs.ts";
import { cancelAsk, listAsks, restoreWorkerQuestions } from "../../kernel/asks/asks.ts";
import type { SupervisorReport } from "./supervisor-schema.ts";
import { patchSupervisorState, scheduleSupervisorTimer, supervisorState, wakeSupervisor } from "./supervisor.ts";
import { createThread, getThread } from "../../kernel/agent/session/threads.ts";

const verbatim = z.string().max(32000).refine(s => !!s.trim(), "内容不能为空");
const lines = z.array(z.string().min(1).max(2000)).max(100);
const briefSchema = z.strictObject({
  doneWhen: lines, outOfScope: lines, scope: lines, constraints: lines, mustAsk: lines,
});
const budgetSchema = z.strictObject({
  dailyWakes: z.number().int().positive(), codeRounds: z.number().int().positive(), hours: z.number().positive(),
});
/**
 * When the owner gets a new message about the task (supervisor-report.ts tellOwner); everything else edits the
 * task's card in place. `corrections` and `summaryHours` are accepted from older callers and no longer used:
 * a correction or a new stage updates the card, and there is no fixed-interval summary.
 */
const notificationsSchema = z.strictObject({
  milestones: z.boolean().describe("开始跟进和做完时发一条"), owner: z.boolean().describe("卡住或有事要本人定时发一条"),
  corrections: z.boolean().optional().describe("已不使用：纠偏只更新进度卡"), summaryHours: z.number().nonnegative().optional().describe("已不使用：没有定时摘要"),
});
const budgetPatch = budgetSchema.partial().refine(b => Object.keys(b).length > 0, "请填写预算");
const initialBrief = {
  doneWhen: [], outOfScope: [], scope: [], constraints: [],
  mustAsk: ["推送或合并到主分支", "发布", "修改目标或涉及范围外的工作", "超出预算", "不可逆的操作", "产品和业务取舍"],
};
export const startLongTaskSchema = z.strictObject({
  spaceId: z.string().min(1), goal: verbatim, ai: supervisorAiSchema.optional(), threadId: z.string().min(1).optional(),
  budget: budgetPatch.optional(), notifications: notificationsSchema.partial().optional(),
});
export const longTaskCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("detach") }),
  z.strictObject({ action: z.literal("brief"), brief: briefSchema.partial() }),
  z.strictObject({ action: z.literal("pause") }), z.strictObject({ action: z.literal("resume") }),
  z.strictObject({ action: z.literal("end") }), z.strictObject({ action: z.literal("ai"), ai: supervisorAiSchema }),
  z.strictObject({ action: z.literal("budget"), budget: budgetPatch }),
  z.strictObject({ action: z.literal("supplement"), text: verbatim }),
  z.strictObject({ action: z.literal("wake") }),
]);
export type LongTaskCommand = z.infer<typeof longTaskCommandSchema>;
type SupervisorAi = z.infer<typeof supervisorAiSchema>;
type Brief = z.infer<typeof briefSchema>;
type Budget = z.infer<typeof budgetSchema>;
type SupervisorNote = {
  at: string; runId: string; stage: string; plan: string[]; decisions: { what: string; why: string }[];
  actions: string[]; setAside: string[]; overruled: string[];
};
export type FollowKind = "study" | "code" | "agentWork";
export type LongTask = {
  sourceKind: FollowKind | null; sourceId: string | null; sourceGeneration: number;
  id: string; spaceId: string; userId: string; threadId: string; itemId: string;
  goal: string; ai: SupervisorAi; status: "draft" | "active" | "paused" | "ended" | "done";
  brief: Brief; confirmedAt: string | null; supplements: { at: string; text: string }[];
  budget: Budget; notifications: z.infer<typeof notificationsSchema>; notes: SupervisorNote[];
  createdAt: string; updatedAt: string;
};

const columns = `source_kind sourceKind, source_id sourceId, source_generation sourceGeneration, id, space_id spaceId, user_id userId, thread_id threadId, item_id itemId, goal, ai, status,
  brief, confirmed_at confirmedAt, supplements, budget, notifications, notes, created_at createdAt, updated_at updatedAt`;
type JsonColumn = "ai" | "brief" | "supplements" | "budget" | "notifications" | "notes";
type Row = Omit<LongTask, JsonColumn> & Record<JsonColumn, string>;
function taskFrom(row: Row): LongTask {
  return { ...row, ai: JSON.parse(row.ai), brief: JSON.parse(row.brief), supplements: JSON.parse(row.supplements),
    budget: JSON.parse(row.budget), notifications: JSON.parse(row.notifications), notes: JSON.parse(row.notes) };
}

export async function getLongTask(app: App, id: string): Promise<LongTask> {
  const row = await one<Row>(app.db, `select ${columns} from long_tasks where id=?`, id);
  if (!row) throw new HttpError(404, "没有这个长任务");
  return taskFrom(row);
}
export async function longTaskInThread(app: App, threadId: string): Promise<LongTask | null> {
  const row = await one<Row>(app.db, `select ${columns} from long_tasks where thread_id=?`, threadId);
  return row ? taskFrom(row) : null;
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new HttpError(400, result.error.issues.map(i => i.path.join(".") + " " + i.message).join("；"));
  return result.data;
}

/**
 * What the owner calls the task, for titles: the followed study's or delegation's own title, else the goal's
 * first line. A bracketed aside at the end and whatever follows the first clause go when it is long; the goal
 * itself can be a brief of a thousand characters and is never cut to make a name.
 */
export async function longTaskName(app: App, task: Pick<LongTask, "sourceKind" | "sourceId" | "goal">) {
  const title = !task.sourceId ? null : task.sourceKind === "study"
    ? (await one<{ title: string }>(app.db, "select title from items where id=?", task.sourceId))?.title
    : (await one<{ title: string }>(app.db, "select title from runs where id=?", task.sourceId))?.title;
  const MAX = 24;
  const line = (title?.trim() || task.goal).split("\n").map(l => l.replace(/^[\s#>*-]+/, "").replace(/[*`]/g, "").trim()).find(Boolean) ?? "";
  let name = line.replace(/…$/, "");
  if (name.length > MAX) name = name.replace(/\s*[（(][^（）()]*[）)]?$/, "").trim() || name;
  if (name.length > MAX) name = name.split(/[，。；,;]/)[0].trim() || name;
  return truncate(name, MAX);
}

/** The follow-up AI as cards, notices and `/跟进` show it: the model by name (kernel/agent/ai/model-names.ts). */
export async function followAiLabel(ai: SupervisorAi) {
  return aiLine(ai);
}

async function supervisorAi(app: App, userId: string, ai?: SupervisorAi): Promise<SupervisorAi> {
  const pick = ai ?? app.config.longTasks.supervisor ?? await groupPick(app, "strong", userId, policyScope(app, "supervise"), true);
  if (!pick) throw new HttpError(400, "请指定跟进的 AI，或配置“长任务跟进用的 AI”或强模型档位");
  const profile = allProfiles(app.config).find(p => p.id === pick.profile);
  // Keep the chosen model even when the backend is temporarily down. The supervisor queues that exact choice.
  const e = (await validateExecution(app, { profile: pick.profile, model: pick.model ?? profile?.model,
    effort: pick.effort ?? profile?.effort, source: "user", reason: "负责跟进的助手" }, userId, true, policyScope(app, "supervise")))!;
  return { profile: e.profile, model: e.model, effort: e.effort };
}

export async function startLongTask(app: App, input: z.input<typeof startLongTaskSchema> & { userId: string }, source?: { kind: FollowKind; id: string; generation?: number }): Promise<LongTask> {
  requireLongTasks();
  const { userId, ...args } = input;
  const { spaceId, threadId, goal, ...settings } = parse(startLongTaskSchema, args);
  await requireTaskWrite(app, { userId, spaceId });
  await getSpace(app, spaceId);
  const parent = threadId ? await getThread(app, threadId) : null;
  if (parent && ((!source && parent.spaceId !== spaceId) || parent.userId !== userId)) throw new HttpError(403, "发起会话不属于当前用户和空间");
  const ai = await supervisorAi(app, userId, settings.ai);
  const budget = { dailyWakes: 40, codeRounds: app.config.agents.autoAdvance.codeRoundsMax, hours: 8, ...settings.budget };
  const notifications = { milestones: true, owner: true, ...settings.notifications };
  const title = truncate(goal.trim(), 100);
  return withinTx(app.db, async () => {
    const item = await upsertItem(app, undefined, { kind: "watch", title, detail: goal, spaceId, userId }, "user");
    const lark = parent && parent.channel.startsWith("lark");
    const thread = await createThread(app, { spaceId, userId, title, parentId: parent?.id,
      channel: parent?.channel ?? "web", key: lark ? parent.key?.split("#")[0] : null,
      settings: { itemId: item.id, links: parent ? [parent.id] : [], ...(lark && { isolatedTopic: true,
        lastMessageId: parent.settings.lastMessageId, group: parent.settings.group, lark: parent.settings.lark }) } });
    const id = newId("lt"), at = now();
    await run(app.db, `insert into long_tasks(id,space_id,user_id,thread_id,item_id,goal,ai,brief,budget,notifications,created_at,updated_at,status,source_kind,source_id,source_generation)
      values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, spaceId, userId, thread.id, item.id, goal, JSON.stringify(ai),
      JSON.stringify(initialBrief), JSON.stringify(budget), JSON.stringify(notifications), at, at, source ? "active" : "draft", source?.kind ?? null, source?.id ?? null, source?.generation ?? 1);
    await wakeSupervisor(app, id, source ? `已接管现有工作 ${source.kind} ${source.id}。请为它起草首版任务书，写入报告的 brief，直接生效。现有工作照常推进，避免重复派活。` : "长任务已创建，请起草任务书", { immediate: true });
    return getLongTask(app, id);
  });
}

async function requireTaskWrite(app: App, task: Pick<LongTask, "spaceId" | "userId">) {
  if (!await canWrite(app, task.userId, task.spaceId) || !await itemAccess(app, task.userId, task, "write"))
    throw new HttpError(403, "需要长任务所在空间的编辑权限");
}

async function closeFollowNotice(app: App, task: LongTask) {
  if (!task.sourceKind) return;
  const row = await one<{ thread: string }>(app.db, `update messages set meta=json_remove(meta,'$.autoFollowId')
    where id=(select json_extract(state,'$.notice') from long_tasks where id=?) returning conversation_id as thread`, task.id);
  if (row) await app.emit({ type: "conversation", conversationId: row.thread });
}

export function requireOpenLongTask(task: LongTask) {
  if (task.status === "ended" || task.status === "done") throw new HttpError(409, "这件长任务已结束");
}

/** Caller has authenticated the owner of this task (HTTP, command or confirmation card). Budget fields are new totals. */
export async function changeLongTask(app: App, id: string, command: LongTaskCommand): Promise<LongTask> {
  const task = await saveLongTaskChange(app, id, command);
  if (command.action === "detach" || command.action === "end") await restoreWorkerQuestions(app, task.id);
  if (command.action !== "supplement") {
    const { refreshSupervisorCard } = await import("./supervisor-report.ts");
    await refreshSupervisorCard(app, id);
  }
  return task;
}

async function saveLongTaskChange(app: App, id: string, command: LongTaskCommand): Promise<LongTask> {
  const c = parse(longTaskCommandSchema, command);
  return withinTx(app.db, async () => {
    const task = await getLongTask(app, id);
    await requireTaskWrite(app, task);
    if (c.action !== "end" && c.action !== "pause" && c.action !== "detach") requireLongTasks();
    if (c.action === "detach" && task.sourceKind && task.status === "ended") return task;
    requireOpenLongTask(task);
    const at = now();
    let note: string;
    switch (c.action) {
      case "brief":
        return confirmLongTaskBrief(app, id, c.brief);
      case "detach": {
        if (!task.sourceKind) throw new HttpError(409, "请在自动跟进的任务上使用此操作");
        note = "本人选择不用跟进，工作按原来的方式继续";
        await run(app.db, "update long_tasks set status='ended',updated_at=? where id=?", at, id);
        await upsertItem(app, task.itemId, { status: "cancelled", note }, "user");
        break;
      }
      case "pause":
      case "resume":
      case "end": {
        const status = c.action === "end" ? "ended" : c.action === "pause" ? "paused" : task.confirmedAt || task.sourceKind ? "active" : "draft";
        // “再试一次” on a follow-up whose AI could not run: nothing about the task changes, a round starts again.
        if (c.action === "resume" && status === task.status && (await supervisorState(app, id)).stalled) {
          await wakeSupervisor(app, id, "本人让跟进再试一次", { immediate: true, owner: true });
          return getLongTask(app, id);
        }
        if (status === task.status) return task;
        if (c.action === "resume" && task.status !== "paused") throw new HttpError(409, "只有暂停的长任务可以继续");
        note = { end: "本人结束了长任务", pause: "本人暂停了长任务", resume: "本人继续了长任务" }[c.action];
        await run(app.db, "update long_tasks set status=?,updated_at=? where id=?", status, at, id);
        await upsertItem(app, task.itemId, { status: c.action === "end" ? "cancelled" : c.action === "pause" ? "snoozed" : "open", note }, "user");
        // The timed check ended with the pause (checkSupervisorTimer): the task looks for new facts again from here.
        if (status === "active") await scheduleSupervisorTimer(app, task, "check", new Date(Date.now() + app.config.longTasks.checkMinutes * 60_000).toISOString());
        break;
      }
      case "wake":
        // “现在跟进一轮”: nothing about the task changes; the round runs whatever the day's count says.
        if (task.status !== "active") throw new HttpError(409, task.status === "paused" ? "这件长任务暂停着，先点继续" : "任务书确认以后才能跟进");
        note = "本人让跟进现在再跟进一轮";
        break;
      case "supplement":
        note = c.text;
        await run(app.db, "update long_tasks set supplements=json_insert(supplements,'$[#]',json_object('at',?,'text',?)),updated_at=? where id=?", at, c.text, at, id);
        break;
      case "budget": {
        const budget = { ...task.budget, ...c.budget };
        note = `本人调整了预算：${budget.hours} 小时、${budget.codeRounds} 轮、每天唤醒 ${budget.dailyWakes} 次`;
        await run(app.db, "update long_tasks set budget=?,updated_at=? where id=?", JSON.stringify(budget), at, id);
        break;
      }
      case "ai": {
        const ai = await supervisorAi(app, task.userId, c.ai);
        note = "本人更换跟进的 AI：" + await followAiLabel(ai);
        await run(app.db, "update long_tasks set ai=?,updated_at=? where id=?", JSON.stringify(ai), at, id);
        break;
      }
    }
    if (c.action === "supplement" || c.action === "budget" || c.action === "ai")
      await addItemEvent(app, task.itemId, c.action, note, "user");
    if (c.action === "detach" || c.action === "end") {
      await closeFollowNotice(app, task);
      // Only the transition to ended hands back the study. A repeat click can arrive after a new follow-up took over.
      if (task.sourceKind === "study" && task.sourceId) {
        const { resumeStudyWithoutFollow } = await import("../studies/auto-follow.ts");
        await resumeStudyWithoutFollow(app, task.sourceId);
      }
    }
    await wakeSupervisor(app, id, note, { immediate: true, owner: true });
    return getLongTask(app, id);
  });
}

/** Apply only the fields accepted on the owner's confirmation card. Drafts stay inert until there is a completion criterion. */
export async function confirmLongTaskBrief(app: App, id: string, changes: Partial<Brief>, budget?: Budget): Promise<LongTask> {
  requireLongTasks();
  const patch = parse(briefSchema.partial(), changes);
  return withinTx(app.db, async () => {
    const task = await getLongTask(app, id);
    requireOpenLongTask(task);
    await requireTaskWrite(app, task);
    const brief = { ...task.brief, ...patch };
    if (!brief.doneWhen.some(s => s.trim())) throw new HttpError(400, "请填写至少一条完成条件");
    if (budget && (budget.hours !== task.budget.hours || budget.codeRounds !== task.budget.codeRounds || budget.dailyWakes !== task.budget.dailyWakes))
      await saveLongTaskChange(app, id, { action: "budget", budget });
    const at = now();
    await run(app.db, "update long_tasks set brief=?, confirmed_at=?, status=case when status='draft' then 'active' else status end, updated_at=? where id=?",
      JSON.stringify(brief), at, at, id);
    const { briefAsk } = await supervisorState(app, id);
    if (briefAsk) {
      await cancelAsk(app, briefAsk, "本人已确认任务书");
      await patchSupervisorState(app, id, { briefAsk: null });
    }
    const note = "本人确认了任务书";
    await addItemEvent(app, task.itemId, "brief", note, "user");
    await wakeSupervisor(app, id, note, { immediate: true, owner: true });
    return getLongTask(app, id);
  });
}

/** Called after validating the supervisor's run and report, inside the same transaction as the card proposal. */
export async function saveLongTaskReport(app: App, id: string, runId: string, report: SupervisorReport, progressText: string) {
  await withinTx(app.db, async () => {
    const task = await getLongTask(app, id);
    requireOpenLongTask(task);
    await requireTaskWrite(app, task);
    if (task.status === "paused" || (report.status === "done" && task.status !== "active"))
      throw new HttpError(409, "当前长任务状态不能提交这份报告");
    if (await one(app.db, "select 1 from runs where id=? and json_type(output,'$.supervisorReport') is not null", runId))
      throw new HttpError(409, "本轮已经交过报告");
    const note: SupervisorNote = { at: now(), runId, stage: report.stage, plan: report.progress.next, decisions: report.decisions,
      actions: report.actions, setAside: report.setAside ?? [], overruled: report.overruled ?? [] };
    await setRunOutput(app, runId, { supervisorReport: report, progressText });
    await run(app.db, `update long_tasks set notes=json_insert(notes,'$[#]',json(?)), updated_at=?,
      status=case when ?='done' then 'done' else status end where id=?`, JSON.stringify(note), note.at, report.status, id);
    await addItemEvent(app, task.itemId, "supervise", progressText, "supervisor", [`run:${runId}`], runId);
    if (report.status === "done") {
      await closeFollowNotice(app, task);
      for (const ask of await listAsks(app, { conversationId: task.threadId, status: "pending", limit: Number.MAX_SAFE_INTEGER }))
        if (ask.handler === "supervisor-ai") await cancelAsk(app, ask.id, "长任务已完成");
      await upsertItem(app, task.itemId, { status: "done" }, "agent", runId);
    }
  });
}
