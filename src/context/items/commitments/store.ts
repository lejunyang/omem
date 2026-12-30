import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { seqMap } from "../../../core/seq.ts";
import { HttpError, json, newId, now, sha256, zonedParts } from "../../../core/util.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { itemAccess } from "../access.ts";
import { addItemEvent, findItem, isClosed, type Item } from "../store.ts";
import { basis, itemRevision, laterReply, ownItem, progressAnswers, stageOf, type Answer } from "./answers.ts";

const key = z.string().trim().min(1).max(100);
const time = z.string().datetime({ offset: true });
export const commitmentInput = z.strictObject({
  item_id: key, change: key, quote: z.string().trim().min(2).max(240),
  promised_at: z.union([z.string().date(), time]), check_at: time.optional(), stage: key.optional(),
});
type Input = z.infer<typeof commitmentInput>;
type Stage = NonNullable<Awaited<ReturnType<typeof stageOf>>>;
type Schedule = { itemId: string; change: string; quote: [number, number]; promised: string; checkAt: string | null;
  stage?: Stage; source: string; itemRevision: string; permission: string | null; member: string; saidAt: string; receivedAt: string };
type State = "waiting" | "review" | "updated" | "ended" | "superseded" | "withdrawn" | "paused";
export type Plan = Schedule & { base: string };
export type RecordOfPromise = Schedule & { version: string; at: string; by: string; proposal: string; state: State; reviewedAt?: string };
type Row = { id: string; commitment: string };

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    /** Accepted requests are bound to the original conversation and this machine's grant. */
    requestReviewScope: (app: App, item: Item) => Promise<string | null>;
  }
}

async function permission(app: App, item: Item) {
  if (!await one(app.db, "select 1 from item_events where item_id=? and kind='request' limit 1", item.id)) return null;
  const [provider] = extensions("requestReviewScope");
  const revision = provider && await provider(app, item);
  if (!revision) throw new HttpError(409, "原受理范围当前不可用，请重新核对话题和授权");
  return revision;
}

const stored = async (app: App, itemId: string) => (await all<Row>(app.db,
  "select id,commitment from item_changes where item_id=? and commitment is not null order by id", itemId))
  .flatMap(row => {
    const r = json<RecordOfPromise | null>(row.commitment, null);
    return r && r.change === row.id && r.itemId === itemId ? [r] : [];
  });
const open = (r: RecordOfPromise) => ["waiting", "review", "updated"].includes(r.state);
const sameWork = (r: RecordOfPromise, plan: Schedule) => r.member === plan.member && r.stage?.evidence === plan.stage?.evidence;

async function validate(app: App, plan: Schedule, by: string) {
  const item = await ownItem(app, plan.itemId, by);
  const source = await basis(app, item, plan.change);
  const stage = plan.stage && await stageOf(app, item, source.member, plan.stage.key);
  if (source.revision !== plan.source || source.member !== plan.member || source.saidAt !== plan.saidAt ||
      plan.stage && (!stage || stage.evidence !== plan.stage.evidence || stage.name !== plan.stage.name) ||
      await itemRevision(app, item) !== plan.itemRevision || await permission(app, item) !== plan.permission)
    throw new HttpError(409, "事项、答复或阶段指派已变化，请按最新进展重新确认");
  const all = (await stored(app, item.id)).filter(r => r.change === plan.change || sameWork(r, plan));
  if (all.some(r => r.change !== plan.change && r.saidAt >= plan.saidAt))
    throw new HttpError(409, "同一成员和工作已有更新或同时发生的承诺，不能用迟到的答复覆盖");
  const base = sha256(JSON.stringify(all.map(r => [r.change, r.version])));
  return { item, source, base, all };
}

export async function planFor(app: App, input: Input, by: string): Promise<Plan> {
  const item = await ownItem(app, input.item_id, by);
  const source = await basis(app, item, input.change);
  const start = source.text.indexOf(input.quote);
  if (start < 0 || start !== source.text.lastIndexOf(input.quote)) throw new HttpError(400, "请从这条答复中选出唯一、完整的承诺原话");
  const stage = input.stage && await stageOf(app, item, source.member, input.stage);
  if (input.stage && !stage) throw new HttpError(409, "成员当前没有负责这个进行中的阶段");
  const promised = input.promised_at.includes("T") ? new Date(input.promised_at).toISOString() : input.promised_at;
  const day = zonedParts(Date.parse(source.saidAt), app.config.timezone).date;
  if (promised.length === 10 ? promised < day : promised < source.saidAt) throw new HttpError(400, "承诺时间不能早于原话");
  const checkAt = input.check_at ? new Date(input.check_at).toISOString() : promised.length === 10 ? null : promised;
  if (checkAt && checkAt < source.saidAt) throw new HttpError(400, "复查时间不能早于原话");
  const plan: Schedule = { itemId: item.id, change: source.change, member: source.member, source: source.revision,
    quote: [start, start + input.quote.length], promised, checkAt, saidAt: source.saidAt, receivedAt: source.receivedAt,
    itemRevision: await itemRevision(app, item), permission: await permission(app, item), ...(stage && { stage }) };
  const { base, all } = await validate(app, plan, by);
  if (all.some(r => open(r) && r.change === plan.change && r.itemRevision === plan.itemRevision &&
      r.source === plan.source && r.permission === plan.permission && r.promised === plan.promised &&
      r.checkAt === plan.checkAt && r.stage?.evidence === plan.stage?.evidence && String(r.quote) === String(plan.quote)))
    throw new HttpError(409, "同一承诺已经确认，请查看原记录");
  return { ...plan, base };
}

export async function confirmable(app: App, plan: Plan, by: string) {
  const status = await validate(app, plan, by);
  if (status.base !== plan.base) throw new HttpError(409, "承诺或复查结果已更新，请重读进展");
  return status;
}

const write = async (app: App, record: RecordOfPromise) => {
  const checkAt = record.state === "waiting" ? record.checkAt : null;
  await run(app.db, "update item_changes set commitment=?,commitment_check=?,updated_at=? where id=? and item_id=?",
    JSON.stringify(record), checkAt, now(), record.change, record.itemId);
};
const revise = async (app: App, r: RecordOfPromise, state: State, at: string) =>
  write(app, { ...r, state, reviewedAt: at, version: newId("cm") });

/** Called inside the common proposal transaction. A newer commitment cancels the old review, not the source. */
export async function adopt(app: App, plan: Plan, by: string, proposal: string) {
  const { all, item } = await confirmable(app, plan, by);
  const at = now();
  for (const r of all) if (open(r) && r.change !== plan.change) await revise(app, r, "superseded", at);
  const { base: _base, ...schedule } = plan;
  const newer = !plan.stage && await laterReply(app, item, plan);
  await write(app, { ...schedule, version: newId("cm"), at, by, proposal,
    state: newer ? "updated" : "waiting", ...(newer && { reviewedAt: at }) });
  await addItemEvent(app, plan.itemId, "commitment", "已核实成员承诺。正式截止不变。", "user");
}

export async function withdraw(app: App, plan: Plan, by: string, proposal: string) {
  const item = await ownItem(app, plan.itemId, by);
  const r = (await stored(app, item.id)).find(c => c.proposal === proposal && c.change === plan.change);
  if (!r || !open(r)) throw new HttpError(409, "承诺已变更或结束");
  await revise(app, r, "withdrawn", now());
  await addItemEvent(app, item.id, "commitment", "撤销这条承诺记录，停止复查。原答复保留。", "user");
}

async function stateOf(app: App, item: Item, r: RecordOfPromise): Promise<State> {
  if (isClosed(item.status) || item.status === "candidate") return "ended";
  try { await validate(app, r, r.by); }
  catch (e) {
    if (e instanceof HttpError && [403, 404, 409].includes(e.status)) return "paused";
    throw e;
  }
  return r.state;
}

export const statusText: Record<State, string> = {
  waiting: "待复查", review: "到点未见新答复，待核实", updated: "有新进展，待核实", paused: "原条件已变，停止复查",
  ended: "事项已结束", superseded: "已另约时间", withdrawn: "已撤销",
};

export async function currentCommitments(app: App, item: Item, by: string, answers: Answer[] = []) {
  if (by !== item.userId || !contextActive("items") || closedClassOf("items", item) || !await itemAccess(app, by, item, "read")) return [];
  const records = await seqMap((await stored(app, item.id)).filter(open), async r => {
    const state = await stateOf(app, item, r);
    if (state === "paused" || state === "ended") return [];
    const answer = answers.find(a => a.change === r.change) ?? await basis(app, item, r.change);
    return [{ id: r.change, member: r.member, name: answer.name, text: excerpt(r, answer), promised: r.promised,
      checkAt: r.checkAt, stage: r.stage?.name, state, status: state === "waiting" && !r.checkAt ? "未约复查时刻" : statusText[state],
      confirmedAt: r.at, reviewedAt: r.reviewedAt, version: r.version, proposal: r.proposal }];
  });
  return records.flat();
}

export async function commitmentView(app: App, item: Item, by: string) {
  if (by !== item.userId || !contextActive("items") || closedClassOf("items", item) || isClosed(item.status) ||
      !await itemAccess(app, by, item, "read")) return;
  const answers = await progressAnswers(app, item);
  const current = await currentCommitments(app, item, by, answers);
  if (answers.length || current.length) return { answers: answers.map(({ revision: _version, ...a }) => a), current };
}
export const excerpt = (p: Schedule, a: Answer) => a.text.slice(...p.quote);

/** A new answer calls for verification, never a presumption that the work is complete. */
export async function newProgress(app: App, item: Item, change: string) {
  const affected = (await stored(app, item.id)).filter(r => r.state === "waiting" || r.state === "review");
  if (!affected.length) return;
  const [a] = await progressAnswers(app, item, change);
  if (!a) return;
  for (const r of affected) if (a.member === r.member && a.saidAt > r.saidAt && !r.stage) {
    const state = await stateOf(app, item, r);
    await revise(app, r, state === "waiting" || state === "review" ? "updated" : state, now());
  }
}

/** No details leave the personal record. A date alone covers that day, without inventing a review hour. */
export async function holdingProgress(app: App, item: Item, member: string, at: Date) {
  const day = zonedParts(at, app.config.timezone).date;
  for (const r of await stored(app, item.id)) {
    if (r.member !== member || r.state !== "waiting" || await stateOf(app, item, r) !== "waiting") continue;
    if (r.checkAt ? r.checkAt > at.toISOString() : r.promised >= day) return true;
  }
  return false;
}

/** Re-read local state once at the scheduled time. No send, model call, or transition to “done” on silence. */
export async function checkDueCommitments(app: App, at: Date) {
  if (!contextActive("items")) return;
  const jobs = await all<{ id: string; item_id: string }>(app.db,
    "select id,item_id from item_changes where commitment_check<=? order by commitment_check,id limit 100", at.toISOString());
  for (const job of jobs) await withinTx(app.db, async () => {
    const item = await findItem(app, job.item_id);
    if (!item) return;
    const r = (await stored(app, item.id)).find(c => c.change === job.id);
    if (!r?.checkAt || r.state !== "waiting" || r.checkAt > at.toISOString()) return;
    let state = await stateOf(app, item, r);
    if (state === "waiting") state = await laterReply(app, item, r) ? "updated" : "review";
    await revise(app, r, state, at.toISOString());
    if (state === "review" || state === "updated") await addItemEvent(app, item.id, "commitment-review", "已复查成员进展，未发送提醒。", "host");
  }).catch(e => console.warn("[omem] 成员进展复查未完成，下次重试", job.id, e instanceof Error ? e.name : "error"));
}
