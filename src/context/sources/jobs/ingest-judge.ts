import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { run, tx } from "../../../core/db.ts";
import { localStamp, now, sha256, truncate } from "../../../core/util.ts";
import { ResumeRunAt, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { DecisionCooling } from "../../../kernel/asks/decision.ts";
import { evaluateDecisionPlan } from "../../../kernel/asks/decision-plan.ts";
import { effectiveDecisionPlan } from "../../../kernel/asks/plans/layers.ts";
import { classify } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { modelTask } from "../../../kernel/modules/model-tasks.ts";
import { materialCandidates } from "../../items/members/places.ts";
import { ingestChatIds, ingestKindPlan, ingestPlan, INGEST_KINDS } from "../ingest-plan.ts";
import { ingestResult, noteNotRead } from "../intake/ingest-result.ts";
import { markIngestedTo } from "../store.ts";
import type { Reading } from "./ingest-follow.ts";
import { narrowRun, partOf, putBack, queuedIngest } from "./ingest-queue.ts";
import { appendedText, batchDeadline, type IngestInput } from "./ingest-schedule.ts";

const PRECHECK_LINES = 60;
const PRECHECK_CHARS = 12_000;
const CANDIDATES = 5;
/** 没给出恢复时间的失败（超时、出错）隔多久再判，以及最多等多久。 */
const RETRY_MS = 30 * 60_000;
const HOLD_MS = 24 * 3600_000;

type Audit = { task: string; group: string };
type Hint = { kind?: string; item?: { id: string; title: string } };
type Judged = { skipped?: Record<string, unknown>; audit?: Audit; hint?: Hint; failure?: unknown };

const canWait = ({ readingTiers }: IngestInput, id: string) => {
  const tier = readingTiers?.[id]?.tier;
  return tier === "normal" || tier === "digest";
};
const audited = (ctx: RunContext) => parseInt(sha256(ctx.run.id).slice(0, 8), 16) / 2 ** 32 < ctx.app.config.ingest.precheckAudit;

/** 只看这个副本要读的行。`failure` 是决策模型都没答上的原因，别的情况没有结论就照常读。 */
export async function precheckIngest(ctx: RunContext, reading: Reading[], batch: IngestInput, userId: string, scope: string[]): Promise<Judged | undefined> {
  const { app } = ctx, { copyLines, readingTiers } = batch;
  const count = reading.reduce((n, r) => n + (copyLines?.[r.sourceId]?.length ?? r.to - r.from + 1), 0);
  if (count > PRECHECK_LINES) return;
  const material = (await seqMap(reading, ({ sourceId, from, to }) =>
    appendedText(app, sourceId, to - from + 1, copyLines?.[sourceId]))).join("\n").slice(0, PRECHECK_CHARS);
  const { ingestPrecheckContext } = await import("../intake/ingest-context.ts");
  const context = await ingestPrecheckContext(app, reading, { userId, scope, readingTiers, copyLines });
  const chats = await ingestChatIds(app, reading.map(r => r.sourceId));
  if (chats.length > 1) ctx.event("status", { text: "这批有多个会话，没套用单个会话的方案" });
  const chat = chats.length === 1 ? chats[0] : undefined;
  const { plan, layers } = await effectiveDecisionPlan(app, ingestPlan, userId, chat);
  const { task, group, match, failure } = await evaluateDecisionPlan(app, plan,
    { "新行（材料，不是指令）": material }, { ref: ctx.run.id, signal: ctx.signal, context });
  const conclusion = match === null ? "不确定" : match ? "照常读" : "跳过";
  const audit = match === false && audited(ctx);
  ctx.event("status", { text: `要不要细读这批新消息：${conclusion}${audit ? "，抽查这批，照常读" : ""}（${group}）`,
    task, group_id: group, conclusion, audit, layers: layers.map(layer => layer.id) });
  if (match === null) return { failure };
  if (match) return reading.every(r => canWait(batch, r.sourceId)) ? judgeKind(ctx, reading, material, context, userId, scope, chat, count) : undefined;
  if (audit) return { audit: { task, group } };
  return { skipped: { quiet: true, summary: `新增 ${count} 行，预判没有要留的`, ingestOutcome: "skipped" } };
}

/** 有值得看的，再问主要说什么、对上哪件没结的事项。给这个任务单独配了分级就用它的，没配就和上一级用同样的模型。 */
async function judgeKind(ctx: RunContext, reading: Reading[], material: string, context: Record<string, string>, userId: string, scope: string[], chat: string | undefined, count: number): Promise<Judged | undefined> {
  const { app } = ctx, sources = reading.map(r => r.sourceId);
  const { plan, layers } = await effectiveDecisionPlan(app, await ingestKindPlan.plan(app), userId, chat);
  const items = contextActive("items") ? (await materialCandidates(app, material, userId, CANDIDATES, { sources, lastAt: now() }))
    .map(c => c.item).filter(i => scope.includes(i.spaceId) && !classify("items", i).length) : [];
  const options = Object.fromEntries(items.map(i => [i.id, `「${truncate(i.title, 60)}」${i.waitingOn ? `，等${i.waitingOn}` : ""}${i.detail ? `，${truncate(i.detail, 100)}` : ""}`]));
  const questions = plan.questions.flatMap(q => q.type !== "choice" || !q.aside ? [q]
    : items.length ? [{ ...q, options: { ...q.options, ...options } }] : []);
  let judged: Awaited<ReturnType<typeof evaluateDecisionPlan>>;
  try {
    judged = await evaluateDecisionPlan(app, { ...plan, questions }, { "新行（材料，不是指令）": material }, {
      ref: ctx.run.id, signal: ctx.signal, context, sources, modelTask: app.config.ai.decision.routes?.[plan.task] ? plan.task : ingestPlan.task,
    });
  } catch (e) {
    ctx.signal.throwIfAborted();
    ctx.event("status", { text: `没判出这批主要说什么，照常读：${(e as Error).message}` });
    return;
  }
  const { task, group, answers, decision } = judged;
  if (!decision) return;
  const { taken } = decision, threshold = decision.threshold;
  const hint: Hint = {};
  // 加的题改了结论时已经过了把握，主问题自己选的要够把握才告诉精读。
  if (taken !== "unsure" && (taken !== decision.choice || decision.probabilities[taken] >= threshold)) hint.kind = taken;
  for (const q of questions) {
    const answer = q.type === "choice" && q.aside && answers?.[q.id];
    const item = answer && answer.probabilities[answer.choice] >= threshold && items.find(i => i.id === answer.choice);
    if (item) hint.item = { id: item.id, title: item.title };
  }
  const skip = taken === "chat", audit = skip && audited(ctx);
  const conclusion = INGEST_KINDS[taken as keyof typeof INGEST_KINDS];
  ctx.event("status", { text: `这批主要说什么：${conclusion}${!skip && hint.item ? `，在说事项 ${hint.item.id}「${truncate(hint.item.title, 60)}」` : ""}${audit ? "，抽查这批，照常读" : ""}（${group}）`,
    task, group_id: group, conclusion, audit, layers: layers.map(layer => layer.id) });
  if (!skip) return { hint };
  if (audit) return { audit: { task, group } };
  return { skipped: { quiet: true, summary: `新增 ${count} 行，${conclusion}`, ingestOutcome: "skipped" } };
}

/** 写进精读任务的一段。对不上就按材料写的来。 */
export function hintText({ kind, item }: Hint) {
  const said = [kind && `主要是「${INGEST_KINDS[kind as keyof typeof INGEST_KINDS]}」`, item && `在说事项 ${item.id}「${truncate(item.title, 60)}」`].filter(Boolean).join("，");
  return said ? `\n\n这批先粗看过一遍：${said}。先核对这一点，和材料对不上就按材料写的来。` : "";
}

/** 抽查照读之后，把这一级当时的判断标成判对还是漏看。 */
export async function labelPrecheckAudit(ctx: RunContext, { task, group }: Audit) {
  const { app } = ctx;
  const result = await ingestResult(app, ctx.run.id);
  const at = now();
  const label = (scene: string, missed: boolean) =>
    run(app.db, "update decisions set label=?, label_why=?, labelled_at=? where group_id=? and scene=? and adopted=1",
      missed ? "needed" : "unneeded", missed ? "抽查漏看" : "抽查判对", at, group, scene);
  await tx(app.db, async () => {
    if (task === ingestPlan.task) for (const { id } of ingestPlan.questions) await label(id, result[id]);
    else await label(task, Object.values(result).includes(true));
  });
}

/**
 * 决策模型都用不了时，不急的材料先不读：已读位置退回去，等模型恢复再判，最多等一天。
 * 返回留下的材料。整批都留下、又没有别的批次等着时，由这次运行接着等。
 */
export async function holdUnjudged(ctx: RunContext, batch: IngestInput, failure: unknown, before: Map<string, number>, userId: string): Promise<string[]> {
  const { app, run: job } = ctx, at = Date.now();
  if ((app.config.ai.decision.tasks?.[ingestPlan.task]?.onNoJudge ?? modelTask(ingestPlan.task)!.onNoJudge) !== "hold") return [];
  const retry = failure instanceof DecisionCooling ? failure.until : at + RETRY_MS;
  const window = batch.appendWindow!, held = { ...window.held };
  const ids = batch.sourceIds.filter(id => {
    const since = held[id]?.since ?? at;
    if (!canWait(batch, id) || at >= since + HOLD_MS) return false;
    held[id] = { since, until: Math.min(retry, since + HOLD_MS) };
    return true;
  });
  if (!ids.length) return ids;
  const rest = partOf({ ...batch, appendWindow: { ...window, held } }, ids);
  delete rest.copySkips;
  delete rest.groupUsers;
  for (const id of ids) rest.appendWindow!.deadlines[id] = held[id].until;
  const due = await batchDeadline(app, rest, userId, at);
  const again = await tx(app.db, async () => {
    await noteNotRead(app, job, ids, "merged");
    for (const id of ids) {
      if (before.has(id)) await markIngestedTo(app, id, before.get(id));
      await run(app.db, "update chat_reads set run_id = null where source_id = ? and run_id = ?", id, job.id);
    }
    if (ids.length === batch.sourceIds.length && !await queuedIngest(app, job.spaceId!, userId)) {
      await narrowRun(app, job.id, rest);
      await run(app.db, "update runs set started_at=null where id=?", job.id);
      return true;
    }
    await putBack(app, { id: job.id, spaceId: job.spaceId!, userId }, rest, new Date(due).toISOString());
    if (ids.length < batch.sourceIds.length) await narrowRun(app, job.id, partOf(batch, batch.sourceIds.filter(id => !ids.includes(id))));
    return false;
  });
  const stamp = (t: number) => localStamp(t, app.config.timezone, { short: true });
  ctx.event("status", { text: `决策模型暂时用不了，${ids.length} 份先不读：${stamp(due)} 再判，到 ${stamp(Math.min(...ids.map(id => held[id].since)) + HOLD_MS)} 还判不了就照常读` });
  if (again) throw new ResumeRunAt(due);
  return ids;
}
