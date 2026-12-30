import type { App } from "../../core/app.ts";
import { all, one, run, tx, inTx } from "../../core/db.ts";
import { markReadIds, notify } from "../../kernel/asks/notify.ts";
import { runImages } from "../../kernel/agent/run/artifacts.ts";
import { HttpError, json, newId, now, truncate } from "../../core/util.ts";
import { addItemEvent, getItem } from "../../context/items/store.ts";
import { addChange } from "../../context/items/changes/changes.ts";
import { emitOmem } from "../rules/omem-events.ts";
import type { FlowDefinition } from "./definitions.ts";
import type { FlowChanges } from "./team/stages.ts";
import type { Execution } from "../../kernel/agent/execution.ts";
import { withdrawReconcileAsks } from "./reconcile.ts";
import type { StageEvent } from "./review.ts";

export type StageState = "pending" | "gated" | "doing" | "blocked" | "done" | "skipped" | "stale";
export type FlowActor = { actor: string; runId?: string; userId?: string };
export type Acceptance = {
  basis: string;
  status: "assign" | "review" | "passed" | "failed";
  assignedBy?: string;
  reviewer?: string;
  version?: string;
  decision?: string;
  decidedAt?: string;
};
export type StageControl = {
  /** One uninterrupted assignment. Giving it back to the same person starts a new one. */
  assignment?: string;
  acceptance?: Acceptance;
  gateReview?: import("./plugins/gates.ts").GateReview;
  gateReviewResult?: { review: import("./plugins/gates.ts").GateReview; askId: string };
  pluginEvidence?: import("../../../packages/plugin-sdk/server.ts").FlowEvidence[];
  /** What the carrier handed the owner to open (a sheet to fill in, a doc to confirm, a preview), shown on the stage. */
  links?: StageLink[];
  /** A real child run or question, retained only while the same stage attempt waits for it. */
  waitFor?: import("./stages/dependencies.ts").Dependency;
  /** The options the carrier asked the owner to pick between when it blocked: the buttons of the blocked card. */
  choices?: StageChoice[];
  objectAfter?: string;
  rework?: boolean;
  recorded?: boolean;
  gateLimit?: boolean; grantedGate?: boolean;
  runId?: string;
  whenYes?: boolean; whenAttempt?: number; whenNo?: boolean;
  question?: "when" | "gate" | "owner" | "person" | "done" | "skip" | "refuse";
  confirmed?: boolean; reported?: boolean; feedback?: string;
  reminderAt?: string; reminders?: number;
  waitUntil?: string; tierFallback?: string[]; execution?: Execution; escalations?: number; escalated?: boolean;
  externalRetry?: { attempts: number; instruction: string };
  ownerPlanAt?: string; ownerCheckAt?: string; ownerAsked?: boolean;
  budgetStartedAt?: string; usedMinutes?: number;
  runnerDeadline?: number;
  budgetExceeded?: boolean;
  admitted?: boolean;
  trialId?: string; trialEscalated?: boolean; trialFailures?: number; completedTrials?: number;
  fixIds?: string[]; fixIndex?: number; fixWorkId?: string;
  /** An upstream stage was reopened while this one was being done: the card asking the owner whether to stop it. */
  upstream?: { askId: string; stage: string; reason: string };
};
export type StageLink = { label: string; url: string };
export type StageChoice = { label: string; detail?: string; recommended?: boolean };
export type StageRow = {
  itemId: string; id: string; state: StageState; attempt: number; enteredAt: string | null; doneAt: string | null;
  by: string | null; waitingOn: string | null; evidence: string[]; note: string; askId: string | null;
  since: string; control: StageControl; round: number;
  /** The person the stage waits on now when it is a named person's to do or to let start (loops/flows/people.ts). */
  assignee: string | null;
};
export type ItemFlow = { itemId: string; id: string; definition: FlowDefinition; startedAt: string; endedAt: string | null; autoStreak: number; card: string | null; startedBy: string; round: number; roundStartedAt: string; roundClosedAt: string | null; nextRoundAt: string | null; /** 和模板不同的地方；没改过、也不分级别时是 null（team/stages.ts）。 */ changes: FlowChanges | null };
type FlowDb = { item_id: string; flow_id: string; definition: string; started_at: string; ended_at: string | null; auto_streak: number; card: string | null; started_by: string; round: number; round_started_at: string; round_closed_at: string | null; next_round_at: string | null; changes: string | null };
type StageDb = { item_id: string; stage_id: string; state: StageState; attempt: number; entered_at: string | null; done_at: string | null; by: string | null; waiting_on: string | null; evidence: string; note: string; ask_id: string | null; since: string; control: string; round: number; assignee: string | null };
export async function itemFlow(app: App, itemId: string): Promise<ItemFlow | null> {
  const f = await one<FlowDb>(app.db, "select * from item_flows where item_id = ?", itemId);
  return f ? { itemId, id: f.flow_id, definition: json(f.definition, {} as FlowDefinition), startedAt: f.started_at, endedAt: f.ended_at, autoStreak: f.auto_streak, card: f.card, startedBy: f.started_by, round: f.round, roundStartedAt: f.round_started_at ?? f.started_at, roundClosedAt: f.round_closed_at, nextRoundAt: f.next_round_at, changes: json<FlowChanges | null>(f.changes, null) } : null;
}
function readControl(raw: string): StageControl {
  const control = json<StageControl>(raw, {});
  const review = control.gateReview as (StageControl["gateReview"] & { patch?: { control?: StageControl } }) | undefined;
  if (review?.patch) {
    control.pluginEvidence = review.patch.control?.pluginEvidence;
    control.gateReview = { summary: review.summary, refs: review.refs, failed: review.failed };
  }
  return control;
}
const stage = (s: StageDb): StageRow => ({ itemId: s.item_id, id: s.stage_id, state: s.state, attempt: s.attempt, enteredAt: s.entered_at, doneAt: s.done_at, by: s.by, waitingOn: s.waiting_on, evidence: json(s.evidence, []), note: s.note, askId: s.ask_id, since: s.since, control: readControl(s.control), round: s.round, assignee: s.assignee ?? null });
export const itemStages = async (app: App, id: string) => (await all<StageDb>(app.db, "select * from item_stages where item_id = ?", id)).map(stage);
export async function getStage(app: App, itemId: string, id: string) {
  const s = await one<StageDb>(app.db, "select * from item_stages where item_id = ? and stage_id = ?", itemId, id);
  if (!s) throw new HttpError(404, `没有阶段 ${id}`);
  return stage(s);
}
export type StageLog = { id: number; stageId: string; round: number; at: string; fromState: StageState | null; toState: StageState; actor: string; runId: string | null; refs: string[]; note: string };
export const stageLog = async (app: App, id: string, limit = 50): Promise<StageLog[]> => (await all<{ id: number; stage_id: string; round: number; at: string; from_state: StageState | null; to_state: StageState; actor: string; run_id: string | null; refs: string; note: string }>(app.db, "select * from item_stage_log where item_id = ? order by id desc limit ?", id, limit)).map((l) => ({ id: l.id, stageId: l.stage_id, round: l.round, at: l.at, fromState: l.from_state, toState: l.to_state, actor: l.actor, runId: l.run_id, refs: json(l.refs, []), note: l.note }));
export const roundHistory = async (app: App, f: ItemFlow) => (await all<{ round: number; ended_at: string; stages: string }>(app.db, "select round,ended_at,stages from item_flow_rounds where item_id=? and started_at=? order by round desc limit 10", f.itemId, f.startedAt)).map((r) => ({ round: r.round, endedAt: r.ended_at, stages: json<StageRow[]>(r.stages, []) }));
export const atomic = async <T>(app: App, fn: () => T | Promise<T>): Promise<T> => inTx(app.db) ? await fn() : await tx(app.db, fn);
const LABEL: Record<StageState, string> = { pending: "未到", gated: "等你确认", doing: "进行中", blocked: "卡住", done: "完成", skipped: "跳过", stale: "待复核" };

/** All stage writes, including initial rows and same-state decisions, have one audit path. */
/** `event`: what kind of step this is when the states alone do not say (loops/flows/review.ts reads it): reopen, refuse, gate-agree… */
export async function changeStage(app: App, itemId: string, id: string, state: StageState, patch: Partial<Omit<StageRow, "itemId" | "id" | "state">>, by: FlowActor, note: string, refs: string[] = [], event?: StageEvent) {
  const prev = (await itemStages(app, itemId)).find((s) => s.id === id);
  const f = await itemFlow(app, itemId);
  if (!f) throw new HttpError(404, "事项没有流程");
  const at = now();
  const changed = !prev || prev.state !== state;
  const next: StageRow = { itemId, id, state, round: f.round, attempt: 0, enteredAt: null, doneAt: null, by: null, waitingOn: null, evidence: [], note: "", askId: null, since: at, control: {}, assignee: null, ...prev, ...patch };
  next.state = state;
  next.note = note;
  // A person holds a stage only in the state it was handed to them in: any move takes it back unless it hands it on.
  if (patch.assignee === undefined && changed) next.assignee = null;
  if (changed) {
    next.since = at;
    // The options of a block are answered by leaving it: a later block brings its own.
    next.control = { ...next.control, reminders: 0, reminderAt: at, ...state !== "blocked" ? { choices: undefined,
      waitFor: state === "doing" && patch.control?.waitFor?.carrier === next.control.runId ? patch.control?.waitFor : undefined } : {} };
    next.doneAt = state === "done" || state === "skipped" ? at : null;
  }
  if (next.assignee || prev?.control.assignment) {
    const keep = !changed && prev?.assignee === next.assignee && prev.round === next.round && prev.attempt === next.attempt;
    next.control = { ...next.control, assignment: next.assignee ? keep ? prev?.control.assignment : newId("as") : undefined };
  }
  const definition = f.definition.stages.find((s) => s.id === id);
  if (definition?.acceptance) {
    if (state === "skipped" || changed && state === "done" && !(prev?.state === "doing" && prev.assignee && prev.assignee === by.userId &&
        prev.askId && patch.control?.acceptance?.decision === prev.askId && patch.control.acceptance.status === "passed"))
      throw new HttpError(409, "独立验收必须由本次指定的人确认，不能跳过、补录或代点");
    if (state === "pending" || state === "stale") next.control = { ...next.control, acceptance: undefined };
  }
  const name = definition?.name ?? id;
  await atomic(app, async () => {
    await run(app.db, `insert into item_stages(item_id,stage_id,state,attempt,entered_at,done_at,"by",waiting_on,evidence,note,ask_id,since,control,updated_at,round,assignee) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      on conflict(item_id,stage_id) do update set state=excluded.state,attempt=excluded.attempt,entered_at=excluded.entered_at,done_at=excluded.done_at,"by"=excluded."by",waiting_on=excluded.waiting_on,evidence=excluded.evidence,note=excluded.note,ask_id=excluded.ask_id,since=excluded.since,control=excluded.control,updated_at=excluded.updated_at,round=excluded.round,assignee=excluded.assignee`,
      itemId, id, state, next.attempt, next.enteredAt, next.doneAt, next.by, next.waitingOn, JSON.stringify(next.evidence), note, next.askId, next.since, JSON.stringify(next.control), at, next.round, next.assignee);
    await run(app.db, "insert into item_stage_log(item_id,stage_id,at,from_state,to_state,actor,run_id,refs,note,round,waiting_on,event) values(?,?,?,?,?,?,?,?,?,?,?,?)", itemId, id, at, prev?.state ?? null, state, by.actor, by.runId ?? null, JSON.stringify(refs), note, f.round, next.waitingOn, event ?? null);
    await addItemEvent(app, itemId, "stage", truncate(`「${name}」${held(next) ? `等${next.waitingOn}${state === "gated" ? "确认" : "做"}` : LABEL[state]}${note ? `：${note}` : ""}`.replace(/\s+/g, " "), 180), by.actor, refs, by.runId);
    await run(app.db, "update item_flows set updated_at=? where item_id=?", at, itemId);
    await run(app.db, "update items set updated_at=? where id=?", at, itemId);
  });
  if (changed || next.attempt !== prev?.attempt || next.round !== prev?.round) await withdrawReconcileAsks(app, itemId, id);
  await app.emit({ type: "changed", entity: "item", id: itemId });
  // A stage moved (or started waiting on the owner): rules about omem's own events hear of it.
  const shown = (s: StageState, waitingOn: string | null | undefined) => s === "doing" && waitingOn === "owner" ? "waiting-owner" : s;
  const status = shown(state, next.waitingOn), was = prev ? shown(prev.state, prev.waitingOn) : null;
  if (status !== was) {
    const item = await getItem(app, itemId);
    await emitOmem(app, { type: "flow.stage", id: `${itemId}#${id}#${f.round}`, title: `${item.title}：${name}`, flow: f.id, stage: id, status, ...(was ? { from: was } : {}), space: item.spaceId, item: { id: itemId, title: item.title }, text: note.slice(0, 2000), ...(by.runId ? { runId: by.runId } : {}) });
  }
  // The line's timeline (items/changes.ts): a stage done, stuck, or now waiting on the owner. One row per
  // move; never a card (the owner's questions are the stage's own asks, the progress card is below).
  const turned = status !== was ? STAGE_TURN[status] : undefined;
  if (turned) {
    const wait = next.waitingOn ? waitText(next.waitingOn) : "";
    await addChange(app, {
      itemId, type: "stage", origin: "flow", runId: by.runId ?? null, refs, source: `stage:${id}:${status}@${at}`,
      summary: `「${name}」${status === "gated" && held(next) ? `等${next.waitingOn}确认开始` : turned}${status === "blocked" && wait ? `，${wait}` : ""}${by.actor === "owner" && status === "done" ? "（本人标的）" : ""}`,
      detail: note ? cardText(note, 2000) : null,
      next: status === "waiting-owner" || status === "gated" && !held(next) || (status === "blocked" && ownerWait(next.waitingOn)) ? "在工作页上处理这一段" : null,
    });
  }
  // Starts, gates (they have their own question card) and the owner's own clicks say nothing new to the
  // owner; a result, a skip, a stop or a re-check written by an Agent or the host does.
  const what = !changed || by.actor === "owner" ? null : state === "done" ? "做完了" : state === "skipped" ? "跳过了" : state === "blocked" ? `卡住了${next.waitingOn ? `，${waitText(next.waitingOn)}` : ""}` : state === "stale" ? "要复核" : null;
  // Stuck on the owner after the stage's own run already asked them: that question is the card.
  const asked = state === "blocked" && !!by.runId && !!await one(app.db, "select 1 from asks where run_id=? and status='pending' limit 1", by.runId);
  // A result or a stop from a run carries what it saw: its screenshots go on the card too.
  const images = what && by.runId && (state === "done" || state === "blocked") ? (await runImages(app, [by.runId])).map((a) => a.id) : [];
  // What it handed the owner to open goes on the card as links, not only on the work page.
  const links = state === "done" || state === "blocked" ? (next.control.links ?? []).map((l) => `[${l.label.replace(/[[\]]/g, "")}](${l.url})`).join("　") : "";
  const text = [note ? cardText(note, state === "done" || state === "blocked" ? 3000 : 300) : "", links && `交给你看：${links}`].filter(Boolean).join("\n\n");
  const byObject = definition?.by;
  const study = definition?.tools?.includes("propose_directions") || typeof byObject === "object" && "object" in byObject && ["trials", "fixes"].includes(byObject.object);
  const stageCardOwnsBlock = state === "blocked" && (next.control.waitFor || next.control.gateReview || next.control.externalRetry && next.control.waitUntil || ownerWait(next.waitingOn) && !study);
  if (what && !asked && !stageCardOwnsBlock) markProgress(app, itemId, { head: `「${name}」${what}`, note: text, announce: state === "done" && images.length > 0 || by.actor === "flow-reconcile" && (state === "done" || state === "skipped") }, state === "blocked" && ownerWait(next.waitingOn), images);
  return next;
}

/** A stage a named person other than the item's owner holds now: it waits on them, not on the owner. */
export const held = (s: Pick<StageRow, "assignee" | "waitingOn">) => !!s.assignee && !!s.waitingOn && !ownerWait(s.waitingOn);
/** "等本人确认" and "本人确认" both read as one 等. */
export const waitText = (w: string) => `等${w === "owner" ? "你" : w.replace(/^等+/, "")}`;
/** A stage stuck on the owner: `owner`, or what an Agent wrote as “本人…” / “你…”. */
export const ownerWait = (w: string | null | undefined) => !!w && (w === "owner" || /^等*(本人|你)(?!们)/.test(w));
/** The moves that go on the line's timeline, and how they read. */
const STAGE_TURN: Record<string, string> = { done: "做完", blocked: "卡住", "waiting-owner": "等你", gated: "等你开始" };
// Run, question and other internal ids mean nothing on a card the owner reads (in code quotes too).
// A result keeps its paragraphs (conclusion, steps, cause); other lines stay one line.
const cardText = (note: string, max = 300) => {
  const t = note.replace(/\s*[（(]?`?\b(?:ask|r|n|i)0m[0-9a-z]{10,}\b`?[）)]?/g, "");
  return truncate((max > 300 ? t.replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*/g, "\n\n") : t.replace(/\s+/g, " ")).trim(), max);
};

/** One thing that happened to a stage: `「评审结论」卡住了，等你` and what was said about it. */
export type ProgressLine = { head: string; note?: string; announce?: boolean };
// One operation of the engine changes several stages: what happened is collected and sent as one card
// when the operation ends (engine.ts serial), not once per change.
const stale = new WeakMap<App, Map<string, { lines: ProgressLine[]; ownerWaiting: boolean; images: string[] }>>();
export function markProgress(app: App, id: string, line: ProgressLine, ownerWaiting = false, images: string[] = []) {
  let m = stale.get(app);
  if (!m) stale.set(app, m = new Map());
  const cur = m.get(id) ?? { lines: [], ownerWaiting: false, images: [] };
  m.set(id, { lines: [...cur.lines, line], ownerWaiting: cur.ownerWaiting || ownerWaiting, images: [...cur.images, ...images] });
}
/** Send the progress card if something worth telling happened since the last one. */
export async function flushProgress(app: App, id: string) {
  const m = stale.get(app);
  const pending = m?.get(id);
  if (!pending) return;
  m!.delete(id);
  await progress(app, id, pending.lines, pending.ownerWaiting, pending.images);
}

/** The sections every progress card ends with; channels keep them open and fold what is above them. */
export const PROGRESS_TAIL = ["**流程**", "**接下来**"];
const STATE_WORDS: Record<StageState, string> = { pending: "还没到", done: "已完成", skipped: "跳过了", doing: "进行中", gated: "等你开始", blocked: "卡住了", stale: "待复核" };

/**
 * A card in sections: what happened in one bold line, what each stage said, where the flow stands
 * (every stage in order), and what comes next or what the owner can do. Sent only when a stage now
 * waits on the owner; after that, what happens edits that card (`replaces`) instead of pinging again.
 * What happened otherwise is on the line's timeline (items/changes.ts). Questions stay separate asks.
 */
export async function progress(app: App, id: string, lines: ProgressLine[], ownerWaiting = false, images: string[] = []) {
  const f = await itemFlow(app, id);
  if (!f) return;
  if (!ownerWaiting && !f.card && !lines.some(line => line.announce)) return;
  const item = await getItem(app, id);
  const rows = await itemStages(app, id);
  const stateOf = (stageId: string) => rows.find((r) => r.id === stageId)?.state ?? "pending";
  const named = (state: StageState) => f.definition.stages.filter((d) => stateOf(d.id) === state);
  const doing = named("doing"), gated = named("gated"), blocked = named("blocked");
  const lead = lines.length ? lines.map((l) => l.head).join("；") : "流程有了新进展";
  // One stage: its note sits right under the bold line. Several: each under its own heading.
  const said = lines.length === 1 ? [lines[0].note ?? ""] : lines.filter((l) => l.note).map((l) => `**${l.head}**\n${l.note}`);
  // Every stage on its own numbered line with its state in words; the ones in motion are bold.
  const rowOf = (stageId: string) => rows.find((r) => r.id === stageId);
  const heldBy = (stageId: string) => { const r = rowOf(stageId); return r && held(r) ? r.waitingOn! : null; };
  const chain = f.definition.stages.map((d, i) => {
    const st = stateOf(d.id), who = heldBy(d.id);
    const text = `${d.name}：${who ? `等${who}${st === "gated" ? "确认开始" : "做完"}` : STATE_WORDS[st]}`;
    return `${i + 1}. ${["blocked", "gated", "doing", "stale"].includes(st) ? `**${text}**` : text}`;
  }).join("\n");
  const waitingOwner = blocked.filter((d) => rows.find((r) => r.id === d.id)?.waitingOn === "owner");
  const next = f.endedAt ? [rows.every((s) => ["done", "skipped"].includes(s.state)) ? "流程走完了；事项要不要关由你定。" : "流程已停止。"] : [
    ...waitingOwner.map((d) => `「${d.name}」等你：在流程页写一句话让它重做，或直接标做完、跳过。`),
    ...blocked.filter((d) => !waitingOwner.includes(d)).map((d) => `「${d.name}」${waitText(rows.find((r) => r.id === d.id)?.waitingOn ?? "")}；有了以后流程接着走。`),
    ...gated.map((d) => heldBy(d.id) ? `「${d.name}」等${heldBy(d.id)}确认开始；你也可以在流程页替${heldBy(d.id)}点。` : `「${d.name}」等你开始：在流程页点开始，或先别做。`),
    ...doing.map((d) => {
      const s = rows.find((r) => r.id === d.id)!;
      if (heldBy(d.id)) return `「${d.name}」等${heldBy(d.id)}做完，${heldBy(d.id)}说做完了流程接着走。`;
      if (s.waitingOn !== "owner") return `「${d.name}」在做，有结果再告诉你。`;
      return d.by === "owner" && !s.askId ? s.note : `「${d.name}」等你在流程页处理。`;
    }),
  ];
  const body = [`**${lead}**`, ...said, `${PROGRESS_TAIL[0]}\n${chain}`, next.length ? `${PROGRESS_TAIL[1]}\n${next.map((x) => `- ${x}`).join("\n")}` : ""].filter(Boolean).join("\n\n");
  // A card still waiting for the digest was never sent: there is nothing to edit, and replacing it would
  // send the new one at once. The newer state takes its place in the digest instead.
  const waiting = !ownerWaiting && !!f.card && !!await one(app.db, "select 1 from notifications where id=? and json_extract(context,'$.held')=1 and read_at is null", f.card);
  const n = await notify(app, { userId: item.userId, title: item.title, body, entity: "item", entityId: id, sourceRefs: [], graceDone: true, urgency: ownerWaiting ? "normal" : "later", replaces: waiting ? undefined : f.card ?? undefined, link: `#/work/${id}`, images: images.slice(-4), view: "flow", ...(ownerWaiting ? { tone: "warning" as const } : {}) });
  if (waiting) await markReadIds(app, [f.card!]);
  await run(app.db, "update item_flows set card=? where item_id=?", n.id, id);
}
