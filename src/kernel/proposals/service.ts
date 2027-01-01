import { seqFlatMap } from "../../core/seq.ts";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { accessibleSpaces, activeUser, findUser } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { answerAsk, lapseAsk, setAskResult, type Ask } from "../asks/asks.ts";
import { CHANGED_ASK } from "../asks/handlers.ts";
import { notify } from "../asks/notify.ts";
import { decisionMakers } from "../identity/decisions.ts";
import { proposalOrigins, requireOwnOrigins } from "./origins.ts";
import { findProposalKind, listProposalKinds } from "./registry.ts";
import { compareProposals, decodeProposalCursor, encodeProposalCursor, insertProposal, listProposals,
  dropDraft, ProposalConflictError, proposalFromRow, readProposal, updateProposalState, type ProposalRow } from "./repository.ts";
import { answerAction, answerChoice, answerNote, askDeciders, askedProposal, canDecide, decidedProposalAsk, decidesFor, eligibleDeciders, HANDLED,
  moveProposalAsk, notifyDeciders, openProposalAsk, PROPOSAL_ASK, toProposalAsk, type ProposalAsk } from "./asks.ts";
import type { Level, Proposal, ProposalAction, ProposalCaller, ProposalDetail, ProposalEffect, ProposalKind, ProposalPage,
  ProposalQuery, ProposalRef, ProposalState, SqlValue } from "./types.ts";

export type { ProposalAction };
/** `change`: adopt it as the decider edited it (the kind's `revise` checks it). */
export type DecideInput = { action: ProposalAction; version: string; askId?: string; note?: string; change?: unknown };

const DAY = 86400_000;
export const PENDING_DAYS = 14;
export const REMIND_DAYS = 2;

const native = (kind: ProposalKind) => kind.store === "proposals";
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Whether the kind can perform the action at all. A kernel-table kind with `commit` does every action
 * there; otherwise each action is its own method, except that kernel-table records can be rejected and
 * withdrawn without a domain step.
 */
function provides(kind: ProposalKind, action: ProposalAction): boolean {
  if (native(kind) && kind.commit) return true;
  if (action === "reject" || action === "withdraw") return native(kind) || !!kind[action];
  return !!kind[action];
}

function enabledKind(id: string): ProposalKind {
  const kind = findProposalKind(id);
  if (!kind) throw new HttpError(409, `提议种类「${id}」已停用或不存在`);
  return kind;
}

async function targetReadable(app: App, userId: string, to: Level | null): Promise<boolean> {
  if (!to) return false;
  if (to.level === "library") return activeUser(await findUser(app, userId));
  const spaces = await accessibleSpaces(app, userId);
  return spaces === null || spaces.includes(to.spaceId);
}

/**
 * Of records the generic rule lets this person see, the ones their kind's own `visibleTo` keeps. The
 * proposer and deciders go through as before unless the kind also requires a current read check for them.
 */
async function keptFor(app: App, userId: string, records: Proposal[]): Promise<Proposal[]> {
  const asked = new Map<ProposalKind, Proposal[]>();
  for (const p of records) {
    const kind = findProposalKind(p.ref.kind);
    if ((p.origin.userId === userId || p.decided?.by === userId) && !kind?.recheckReaders?.(p)) continue;
    if (kind?.visibleTo) asked.set(kind, [...asked.get(kind) ?? [], p]);
  }
  const hidden = new Set<Proposal>();
  for (const [kind, batch] of asked) (await kind.visibleTo!(app, userId, batch)).forEach((shown, i) => { if (!shown) hidden.add(batch[i]); });
  return hidden.size ? records.filter(p => !hidden.has(p)) : records;
}

/**
 * Drafts are the resource owner's; pending ones the proposer's and current deciders'; results follow the
 * target's readers, narrowed by the kind's `visibleTo`.
 */
export async function proposalVisible(app: App, userId: string, p: Proposal): Promise<boolean> {
  const participant = async () => !findProposalKind(p.ref.kind)?.recheckReaders?.(p) || (await keptFor(app, userId, [p])).length === 1;
  if (p.origin.userId === userId) return participant();
  if (p.state === "draft") return false;
  if (p.decided?.by === userId) return participant();
  if (p.state === "pending" || p.state === "processing") {
    const ask = await openProposalAsk(app, p.ref);
    return !!ask && await canDecide(app, ask, userId) && await participant();
  }
  return p.state === "applied" && await targetReadable(app, userId, p.to) && (await keptFor(app, userId, [p])).length === 1;
}

/** A kernel-table record the caller may see; hidden ones are "not found". */
async function load(app: App, ref: ProposalRef, caller: ProposalCaller): Promise<Proposal> {
  const p = await readProposal(app.db, ref);
  if (!p || !await proposalVisible(app, caller.userId, p)) throw new HttpError(404, "提议不存在");
  return p;
}

// ---- Read ------------------------------------------------------------------------------------

function pageLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, "提议每页条数须为 1–200");
  return limit;
}

type Cursor = ReturnType<typeof decodeProposalCursor>;
/** Candidates read per query when scanning someone's open questions; a page may take several batches. */
const SCAN_BATCH = 200;

/** The list's own conditions on the kernel table (alias p), from the cursor onwards in the repository's order. */
function listFilters(kinds: string[], query: ProposalQuery, cursor: Cursor | undefined): { where: string[]; params: string[] } {
  const where = [`p.kind in (${kinds.map(() => "?").join(",")})`], params = [...kinds];
  if (query.state !== undefined) { where.push("p.state=?"); params.push(query.state); }
  if (query.space !== undefined) {
    where.push("(json_extract(p.from_scope,'$.spaceId')=? or json_extract(p.to_scope,'$.spaceId')=?)");
    params.push(query.space, query.space);
  }
  if (cursor) {
    where.push("(p.created_at < ? or (p.created_at = ? and (p.kind > ? or (p.kind = ? and p.id > ?))))");
    params.push(cursor.createdAt, cursor.createdAt, cursor.kind, cursor.kind, cursor.id);
  }
  return { where, params };
}

/**
 * The results branch narrowed by the listed kinds' `visibleWhere`, so records their `visibleTo` would
 * hide are left out before the LIMIT. Without such kinds the branch is as it was.
 */
async function narrowedResults(app: App, userId: string, kinds: string[], readable: string): Promise<{ sql: string; params: SqlValue[] }> {
  const narrowing = await seqFlatMap(kinds, async id => {
    const kind = findProposalKind(id);
    return kind?.visibleWhere ? [{ id, where: await kind.visibleWhere(app, userId) }] : [];
  });
  if (!narrowing.length) return { sql: readable, params: [] };
  const sql = `${readable} and (p.kind not in (${narrowing.map(() => "?").join(",")})${narrowing.map(n => ` or (p.kind=? and (${n.where.sql}))`).join("")})`;
  return { sql, params: [...narrowing.map(n => n.id), ...narrowing.flatMap(n => [n.id, ...n.where.params])] };
}

/**
 * Records the caller proposed or decided, and results their target lets them read: authorized in SQL
 * before the LIMIT (with the kinds' `visibleWhere`), then checked by the kinds' `visibleTo`. A batch
 * with some hidden by `visibleTo` alone continues from its last row until a page is filled or none are
 * left; with a `visibleWhere` that agrees, that is a single query.
 */
async function ownRows(app: App, kinds: string[], query: ProposalQuery, caller: ProposalCaller, limit: number): Promise<Proposal[]> {
  const who = ["json_extract(p.origin,'$.userId')=?", "(p.state<>'draft' and p.decided_by=?)"];
  const whoParams: SqlValue[] = [caller.userId, caller.userId];
  if (activeUser(await findUser(app, caller.userId))) {
    const spaces = await accessibleSpaces(app, caller.userId);
    const readable = spaces === null ? "p.to_scope is not null"
      : `(json_extract(p.to_scope,'$.level')='library'${spaces.length ? ` or json_extract(p.to_scope,'$.spaceId') in (${spaces.map(() => "?").join(",")})` : ""})`;
    const results = await narrowedResults(app, caller.userId, kinds, readable);
    who.push(`(p.state='applied' and ${results.sql})`);
    if (spaces) whoParams.push(...spaces);
    whoParams.push(...results.params);
  }
  const found: Proposal[] = [];
  let cursor = query.cursor === undefined ? undefined : decodeProposalCursor(query.cursor);
  for (;;) {
    const { where, params } = listFilters(kinds, query, cursor);
    where.push(`(${who.join(" or ")})`);
    const rows = await all<ProposalRow>(app.db, `select p.* from proposals p where ${where.join(" and ")}
      order by p.created_at desc,p.kind,p.id limit ?`, ...params, ...whoParams, limit);
    found.push(...await keptFor(app, caller.userId, rows.map(proposalFromRow)));
    if (found.length >= limit || rows.length < limit) return found;
    const last = rows[rows.length - 1];
    cursor = { createdAt: last.created_at, kind: last.kind, id: last.id };
    await setImmediate();
  }
}

/**
 * Pending records the caller may decide now: their own open questions (recipient index) joined to the
 * records under the list's conditions, in list order. Each batch keeps the saved recipients who still
 * hold the decision; batches continue from the last candidate until a page is filled or none are left,
 * so no count of questions caps what can be listed.
 */
async function decidingRows(app: App, kinds: string[], query: ProposalQuery, caller: ProposalCaller, limit: number): Promise<Proposal[]> {
  if (query.state !== undefined && query.state !== "pending" && query.state !== "processing") return [];
  const decides = decidesFor(app, caller.userId);
  const found = new Map<string, Proposal>();
  let cursor = query.cursor === undefined ? undefined : decodeProposalCursor(query.cursor);
  for (;;) {
    const { where, params } = listFilters(kinds, query, cursor);
    const rows = await all<ProposalRow & { ask_id: string; ask_context: string }>(app.db, `select p.*,a.id ask_id,a.context ask_context
      from asks a join proposals p on p.kind=json_extract(a.context,'$.proposalKind') and p.id=json_extract(a.context,'$.proposalId')
      where a.status='pending' and json_extract(a.context,'$.handler')=?
        and (a.user_id=? or a.id in (select ask_id from ask_other_recipients where user_id=?))
        and p.state in ('pending','processing') and ${where.join(" and ")}
      order by p.created_at desc,p.kind,p.id limit ?`, PROPOSAL_ASK, caller.userId, caller.userId, ...params, SCAN_BATCH);
    const check: Proposal[] = [];
    for (const row of rows) {
      if (!await decides(toProposalAsk({ id: row.ask_id, context: row.ask_context }))) continue;
      const p = proposalFromRow(row);
      if (findProposalKind(row.kind)?.recheckReaders?.(p)) check.push(p);
      else found.set(`${row.kind}\n${row.id}`, p);
    }
    for (const p of await keptFor(app, caller.userId, check)) found.set(`${p.ref.kind}\n${p.ref.id}`, p);
    if (found.size >= limit || rows.length < SCAN_BATCH) return [...found.values()];
    const last = rows[rows.length - 1];
    cursor = { createdAt: last.created_at, kind: last.kind, id: last.id };
    await setImmediate();
  }
}

/**
 * One list over every enabled kind. Original-table providers authorize inside their own list; the kernel
 * table is authorized here before each LIMIT. Order and cursor are the repository's (time desc, kind, id).
 */
export async function listVisibleProposals(app: App, caller: ProposalCaller, query: ProposalQuery): Promise<ProposalPage> {
  const limit = pageLimit(query.limit);
  const kinds = listProposalKinds().filter(kind => query.kind === undefined || kind.id === query.kind);
  const ids = kinds.filter(native).map(kind => kind.id);
  const [deciding, ...lists] = await Promise.all([ids.length ? decidingRows(app, ids, query, caller, limit + 1) : [],
    ...kinds.filter(kind => !native(kind)).map(kind => kind.list(app, { ...query, limit: limit + 1 }, caller).then(list => list.entries))]);
  const own = ids.length ? await ownRows(app, ids, query, caller, limit + 1) : [];
  // Someone can both propose and decide a record: list it once.
  const entries = [...new Map([...own, ...deciding, ...lists.flat()].map(p => [`${p.ref.kind}\n${p.ref.id}`, p])).values()].sort(compareProposals);
  return { entries: entries.slice(0, limit), next: entries.length > limit ? encodeProposalCursor(entries[limit - 1]) : null };
}

/** A kernel-table record's actions. Without an open question it is waiting to be routed again, so nobody decides it meanwhile. */
async function actionsFor(app: App, kind: ProposalKind, p: Proposal, userId: string, ask: ProposalAsk | undefined): Promise<ProposalAction[]> {
  const actions: ProposalAction[] = [];
  if (p.state === "pending" && ask && await canDecide(app, ask, userId)) {
    if (provides(kind, "adopt")) actions.push("adopt");
    if (provides(kind, "reject")) actions.push("reject");
  }
  if ((p.state === "pending" || p.state === "draft") && p.origin.userId === userId && provides(kind, "withdraw")) actions.push("withdraw");
  if (undoable(kind, p) && await undoer(app, p, userId)) actions.push("undo");
  return actions;
}

const undoable = (kind: ProposalKind, p: Proposal) =>
  p.state === "applied" && provides(kind, "undo") && !!p.undoUntil && Date.parse(p.undoUntil) > Date.now();

/** Undoing is a decision too: only the recipients of the answered question who still hold the decision. */
async function undoer(app: App, p: Proposal, userId: string): Promise<boolean> {
  const asked = await decidedProposalAsk(app, p);
  return !!asked && await canDecide(app, asked, userId);
}

/**
 * Original-table kinds keep their own questions: the provider's detail carries the trusted review and
 * its own authorization (the question's recipients and version). The kernel narrows its actions to what
 * the kind can do and, when it names a decision, to the people who hold it now.
 */
async function originalDetail(app: App, kind: ProposalKind, ref: ProposalRef, caller: ProposalCaller): Promise<ProposalDetail> {
  const detail = await kind.read(app, ref.id, caller);
  const { decision } = detail.proposal;
  const holds = !decision || (await decisionMakers(app, decision)).includes(caller.userId);
  return { ...detail, actions: detail.actions.filter(action => provides(kind, action) && (action === "withdraw" || holds)) };
}

export async function readProposalDetail(app: App, caller: ProposalCaller, ref: ProposalRef): Promise<ProposalDetail> {
  const kind = enabledKind(ref.kind);
  if (!native(kind)) return originalDetail(app, kind, ref, caller);
  const p = await load(app, ref, caller);
  const ask = await openProposalAsk(app, ref);
  const origins = await proposalOrigins(app, p);
  return { proposal: p, diff: await kind.preview(app, p, caller), actions: await actionsFor(app, kind, p, caller.userId, ask),
    ...(origins.some(o => o.private || o.chat) && { origins: { ...(p.origin.userId === caller.userId && { items: origins }), privateChat: origins.some(o => o.chat) } }),
    originView: { type: p.origin.type, userId: p.origin.userId }, ...(ask && { review: { askId: ask.id, version: ask.version } }) };
}

// ---- Write -----------------------------------------------------------------------------------

async function tellProposer(app: App, p: Proposal, title: string, body?: string) {
  if (p.origin.userId && activeUser(await findUser(app, p.origin.userId))) await notify(app, { userId: p.origin.userId, title, body, urgency: "later" });
}

const reminderKey = (ref: ProposalRef) => `proposals.reminded:${ref.kind}/${ref.id}`;
const forgetReminder = (app: App, ref: ProposalRef) => run(app.db, "delete from kv where key=?", reminderKey(ref));

/** Persist the pending state and its question together; the deciders are told after the commit. */
async function route(app: App, kind: ProposalKind, p: Proposal, write: (decision: NonNullable<Proposal["decision"]>) => string | Promise<string>): Promise<Proposal | null> {
  const decision = await kind.decision(app, p);
  if (!decision) throw new HttpError(400, `「${kind.label}」没有给出决定权，不能交人决定`);
  if (!(await decisionMakers(app, decision)).length) return null;
  const { routed, ask } = await tx(app.db, async () => {
    const routed = { ...p, state: "pending" as const, nativeState: "pending", decision, version: await write(decision) };
    return { routed, ask: await askDeciders(app, kind, routed, decision) };
  });
  await forgetReminder(app, p.ref);
  if (!kind.quiet) await notifyDeciders(app, kind, routed, ask);
  return routed;
}

const NO_MANAGER = "目标暂时没有管理者，提议先留在草稿里";
/** Something 仅私下 goes to others only after its person has seen which: the proposal waits as their draft (submitDraft). */
const SEE_FIRST = "这条提议用到了你设成仅私下的内容，看过是哪几条再提交";

type ProposedChange = Pick<Proposal, "ref" | "from" | "to" | "title" | "change" | "evidence">;

async function persist(app: App, kind: ProposalKind, created: ProposedChange, caller: ProposalCaller, origin: Proposal["origin"], draft: boolean): Promise<Proposal> {
  if (!native(kind)) throw new HttpError(400, `「${kind.label}」的提议由它自己的入口保存`);
  const at = Date.now();
  const p: Proposal = { ...created, ref: { kind: kind.id, id: created.ref.id || randomUUID() }, origin,
    state: "draft", nativeState: "draft", version: randomUUID(), decision: null, decided: null,
    expiresAt: iso(at + PENDING_DAYS * DAY), undoUntil: null, resultRefs: [], createdAt: iso(at) };
  if (p.from.level === "personal" && p.from.userId !== origin.userId) throw new HttpError(403, "只能提议自己的个人内容");
  await requireOwnOrigins(app, caller.userId, p);
  await kind.validate(app, p, caller);
  const kept = draft ? [] : (await proposalOrigins(app, p)).filter(o => o.private);
  if (!draft && !kept.length && p.to) {
    const routed = await route(app, kind, p, async decision => {
      await insertProposal(app.db, { ...p, state: "pending", nativeState: "pending", decision, origin: { ...origin, userId: origin.userId! } });
      return p.version;
    });
    if (routed) return routed;
  }
  await insertProposal(app.db, { ...p, origin: { ...origin, userId: origin.userId! } });
  if (kept.length) await tellProposer(app, p, SEE_FIRST, `${p.title}\n${kept.map(o => `- ${o.title}`).join("\n")}`);
  else if (!draft) await tellProposer(app, p, NO_MANAGER, p.title);
  return p;
}

/**
 * A person or an agent proposes. Who proposed comes only from the caller (login or tool context):
 * the kind's schema parses the input, and the record's origin is overwritten. `inScope` sees the record
 * the kind made (its resolved source level) before anything is saved, and may refuse it.
 */
export async function submitProposal(app: App, caller: ProposalCaller, request: { kind: string; input: unknown },
  opts: { inScope?: (created: Proposal) => void } = {}): Promise<Proposal> {
  const kind = enabledKind(request.kind);
  if (!kind.create) throw new HttpError(400, `「${kind.label}」不能经通用入口提出`);
  const input = kind.schema ? kind.schema.parse(request.input) : request.input;
  const created = await kind.create(app, input, caller);
  opts.inScope?.(created);
  const origin = { type: caller.runId ? "agent" as const : "human" as const, userId: caller.userId, runId: caller.runId };
  return persist(app, kind, created, caller, origin, created.state === "draft");
}

/** A host proposal with a known destination goes straight to its deciders. No public create action. */
export function submitHostProposal(app: App, ownerId: string, change: ProposedChange) {
  const caller = { userId: ownerId, runId: null };
  return persist(app, enabledKind(change.ref.kind), change, caller, { type: "host", ...caller }, false);
}

/** The host found a candidate: a draft only its resource owner sees until they submit it. */
export async function recordDiscovery(app: App, request: { kind: string; input: unknown; ownerId: string }): Promise<Proposal> {
  const kind = enabledKind(request.kind);
  if (!kind.create) throw new HttpError(400, `「${kind.label}」不能由宿主发现`);
  const caller = { userId: request.ownerId, runId: null };
  const created = await kind.create(app, kind.schema ? kind.schema.parse(request.input) : request.input, caller);
  return persist(app, kind, created, caller, { type: "host", userId: request.ownerId, runId: null }, true);
}

/** The owner confirms a draft (optionally choosing its target): the same record turns pending and goes to the target's deciders. */
export async function submitDraft(app: App, caller: ProposalCaller, ref: ProposalRef, input: { version: string; to?: Level }): Promise<Proposal> {
  const kind = enabledKind(ref.kind);
  if (!native(kind)) throw new HttpError(400, `「${kind.label}」没有草稿`);
  const p = await load(app, ref, caller);
  if (p.version !== input.version) throw new ProposalConflictError(ref);
  if (p.state !== "draft" || p.origin.userId !== caller.userId) throw new HttpError(409, "只有资源主人能提交自己的草稿");
  const next = { ...p, to: input.to ?? p.to };
  if (!next.to) throw new HttpError(400, "先选好提议的目标");
  await kind.validate(app, next, caller);
  const routed = await route(app, kind, next, decision => updateProposalState(app.db, ref, p.version,
    { state: "pending", to: next.to, decision, expiresAt: iso(Date.now() + PENDING_DAYS * DAY) }));
  if (routed) return (await readProposal(app.db, ref))!;
  await tellProposer(app, p, NO_MANAGER, p.title);
  return p;
}

// ---- Decide ----------------------------------------------------------------------------------

const OUTCOME: Record<ProposalAction, string> = { adopt: "已采纳", reject: "没有采纳", withdraw: "已撤回", undo: "已撤销" };

type StateUpdate = Parameters<typeof updateProposalState>[3];

/** The record after an action on a kernel-table kind. Undoing a `commit` kind ends it as withdrawn, decided by whoever undid it. */
function settledState(action: ProposalAction, caller: ProposalCaller, done: (ProposalEffect & { state?: ProposalState }) | void): StateUpdate {
  const decided = { by: caller.userId, at: new Date().toISOString() };
  if (action === "adopt") return { state: "applied", decided, expiresAt: null, resultRefs: done?.resultRefs ?? [], undoUntil: done?.undoUntil ?? null };
  if (action === "undo") return { state: done?.state ?? "withdrawn", decided, resultRefs: done?.resultRefs ?? [], undoUntil: null };
  return { state: action === "reject" ? "rejected" : "withdrawn", expiresAt: null, ...(action === "reject" && { decided }) };
}

/** Compare-and-swap the record to its state after the action. */
async function settle(app: App, p: Proposal, update: StateUpdate): Promise<Proposal> {
  const result = { ...p, ...update, nativeState: update.state };
  // Only a draft can have no target. Return the outcome but keep no record of a discarded candidate.
  if (p.state === "draft" && !p.to && (update.state === "withdrawn" || update.state === "expired")) {
    await dropDraft(app.db, p.ref, p.version);
    return result;
  }
  return { ...result, version: await updateProposalState(app.db, p.ref, p.version, update) };
}

/** After a kernel-table record is settled: drop its reminder and tell the proposer (unless they did it). */
async function settled(app: App, kind: ProposalKind, p: Proposal, caller: ProposalCaller, action: ProposalAction, note: string) {
  await forgetReminder(app, p.ref);
  if (p.origin.userId !== caller.userId) await tellProposer(app, p, `你的提议${OUTCOME[action]}：${p.title}`, action === "reject" || action === "adopt" && kind.rejectReason ? note || undefined : undefined);
}

/**
 * The domain write and the state change. Callers have already checked version, state, authority and,
 * for adopting, the kind's validation. An original-table provider's executor does both, with its own
 * question, events and notices.
 */
async function execute(app: App, kind: ProposalKind, p: Proposal, caller: ProposalCaller, action: ProposalAction, note: string): Promise<Proposal> {
  if (!provides(kind, action)) throw new HttpError(409, `「${kind.label}」不支持这个动作`);
  if (!native(kind)) return action === "reject" ? kind.reject!(app, p, caller, note) : kind[action]!(app, p, caller);
  let result: Proposal;
  if (kind.commit) {
    // Database results: the domain write and the compare-and-swap commit or roll back together.
    result = await tx(app.db, async () => settle(app, p, settledState(action, caller, await kind.commit!(app, p, caller, action, note))));
  } else {
    const done = action === "reject" ? await kind.reject?.(app, p, caller, note) : await kind[action]?.(app, p, caller);
    try { result = await settle(app, p, settledState(action, caller, done)); } catch (error) {
      // A file-backed result is not atomic with the record: say what was written so it can be reconciled by hand.
      if (error instanceof ProposalConflictError && done) throw new HttpError(409, `改动已写入（${done.resultRefs.join("、") || "无成果引用"}），但提议在这期间变了，状态没有更新：请核对成果后再处理`);
      throw error;
    }
  }
  await settled(app, kind, p, caller, action, note);
  return result;
}

const STALE_ASK = "这张提问已经失效，请打开最新的提议";
const deciding = (action: ProposalAction): action is "adopt" | "reject" => action === "adopt" || action === "reject";

/**
 * Original-table kinds: the caller's question must be the one the provider's detail names (its trusted
 * review), and whoever the kind's decision names now; the provider's executor then checks that question's
 * recipients and version and keeps its own events and notices.
 */
async function decideOriginal(app: App, kind: ProposalKind, ref: ProposalRef, caller: ProposalCaller, input: DecideInput): Promise<Proposal> {
  const { proposal: p, review } = await kind.read(app, ref.id, caller);
  if (p.version !== input.version) throw new ProposalConflictError(ref);
  if (deciding(input.action)) {
    if (p.state !== "pending") throw new HttpError(409, HANDLED);
    if (input.askId !== undefined && review?.askId !== input.askId) throw new HttpError(409, STALE_ASK);
  }
  if (input.action === "undo" && !undoable(kind, p)) throw new HttpError(409, "这条提议不能撤销，或已过撤销期限");
  if (input.action !== "withdraw" && p.decision && !(await decisionMakers(app, p.decision)).includes(caller.userId))
    throw new HttpError(403, "你不能决定这条提议");
  if (input.action === "adopt") await kind.validate(app, p, caller);
  return execute(app, kind, p, caller, input.action, input.note ?? "");
}

/** The card's record as it is now: the kind must be enabled and the record still at the version asked about. */
async function answeredRecord(app: App, context: Record<string, unknown>): Promise<{ kind: ProposalKind; p: Proposal }> {
  const ref = { kind: String(context.proposalKind), id: String(context.proposalId) };
  const kind = enabledKind(ref.kind);
  if (!native(kind)) throw new HttpError(409, STALE_ASK);
  const p = await readProposal(app.db, ref);
  if (!p || p.version !== context.proposalVersion) throw new ProposalConflictError(ref);
  if (p.state !== "pending") throw new HttpError(409, HANDLED);
  return { kind, p };
}

const ANSWERED = { adopt: "已采纳，已通知提议人", reject: "未采纳，已通知提议人" };

/**
 * Adopting or rejecting a kernel-table record, awaited before the answer is written (the ask's prepare
 * step), whether the answer comes from a card or from decideProposal: the record at the asked version,
 * the answerer among the saved recipients still holding the decision, and the kind's validation. Any
 * failure leaves the question open with its version and recipients; nothing is routed again.
 */
export async function checkProposalAnswer(app: App, ask: Ask, context: Record<string, unknown>, by: string, answer: Ask) {
  const { kind, p } = await answeredRecord(app, context);
  const action = answerAction(answer);
  if (!provides(kind, action) || !await canDecide(app, askedProposal(ask.id, context), by))
    throw new HttpError(403, "你不能决定这条提议，或这类提议不支持这个动作");
  if (action === "adopt") await kind.validate(app, p, { userId: by, runId: null });
  else if (kind.rejectReason && !answerNote(answer).trim()) throw new HttpError(400, "不采纳要写上原因，会告诉提议人");
}

/**
 * Inside the answer's transaction, after the wait: the record is read again, and a database kind's
 * result and state change commit with the answer or not at all. Returns the card's result line.
 */
export async function commitProposalAnswer(app: App, ask: Ask, context: Record<string, unknown>): Promise<string | undefined> {
  const { kind, p } = await answeredRecord(app, context);
  if (!kind.commit) return undefined;
  const action = answerAction(ask), caller = { userId: ask.answeredBy!, runId: null };
  await settle(app, p, settledState(action, caller, await kind.commit(app, p, caller, action, answerNote(ask))));
  return ANSWERED[action];
}

/**
 * After the answer is written. A database kind is already settled: only the proposer is told. Any other
 * kind writes its result now; when that fails the record stays pending without an open question, and the
 * sweep routes it again like any record whose question is gone.
 */
export async function settleProposalAnswer(app: App, ask: Ask, context: Record<string, unknown>) {
  const ref = { kind: String(context.proposalKind), id: String(context.proposalId) };
  const kind = enabledKind(ref.kind);
  const caller = { userId: ask.answeredBy!, runId: null };
  const action = answerAction(ask), note = answerNote(ask);
  if (kind.commit) return settled(app, kind, (await readProposal(app.db, ref))!, caller, action, note);
  try {
    const p = await readProposal(app.db, ref);
    if (!p || p.version !== context.proposalVersion) throw new ProposalConflictError(ref);
    await execute(app, kind, p, caller, action, note);
    await setAskResult(app, ask.id, ANSWERED[action]);
  } catch (error) {
    await setAskResult(app, ask.id, `失败：${(error as Error).message}`);
    throw error;
  }
}

/**
 * The decider's edited content replaces the pending record's, and its open question moves to the new version
 * with it: whoever still holds the old version gets a conflict instead of adopting what they have not read.
 * Returns the new version.
 */
async function reviseAsked(app: App, kind: ProposalKind, p: Proposal, ask: ProposalAsk, caller: ProposalCaller, change: unknown) {
  if (!await canDecide(app, ask, caller.userId)) throw new HttpError(403, "你不能决定这条提议，或这类提议不支持这个动作");
  const next = await kind.revise!(app, p, change);
  await kind.validate(app, { ...p, ...next }, caller);
  return tx(app.db, async () => {
    const version = await updateProposalState(app.db, p.ref, p.version, { state: "pending", ...next });
    await moveProposalAsk(app, ask.id, version);
    return version;
  });
}

/**
 * The single decision entry for HTTP and tools; cards answer the same question and go through the same
 * checks. Adopting and rejecting are recorded as the open question's answer, so the version, authority and
 * validation checks are the answer's own, and of two concurrent deciders only one wins.
 */
export async function decideProposal(app: App, caller: ProposalCaller, ref: ProposalRef, input: DecideInput): Promise<Proposal> {
  const kind = enabledKind(ref.kind);
  if (input.change !== undefined && !kind.revise) throw new HttpError(400, `「${kind.label}」不能改了再采纳`);
  if (!native(kind)) return decideOriginal(app, kind, ref, caller, input);
  const p = await load(app, ref, caller);
  if (p.version !== input.version) throw new ProposalConflictError(ref);
  const ask = await openProposalAsk(app, ref);
  if (deciding(input.action)) {
    if (p.state !== "pending") throw new HttpError(409, HANDLED);
    if (input.askId !== undefined && ask?.id !== input.askId) throw new HttpError(409, STALE_ASK);
    if (!ask) {
      // Answered since it was read: the question is closed and the record moves on right after.
      if ((await readProposal(app.db, ref))?.version !== p.version) throw new HttpError(409, HANDLED);
      throw new HttpError(403, "你不能决定这条提议，或这类提议不支持这个动作");
    }
    const proposalVersion = input.action === "adopt" && input.change !== undefined ? await reviseAsked(app, kind, p, ask, caller, input.change) : p.version;
    try {
      await answerAsk(app, ask.id, { choice: answerChoice(input.action), text: input.note, by: caller.userId, expect: { proposalVersion } });
    } catch (error) {
      if (error instanceof HttpError && error.message === CHANGED_ASK) throw new ProposalConflictError(ref);
      if (error instanceof HttpError && error.status === 409 && /已经(处理|回答)过|已经失效/.test(error.message)) throw new HttpError(409, HANDLED);
      throw error;
    }
    return (await readProposal(app.db, ref))!;
  }
  if (!(await actionsFor(app, kind, p, caller.userId, ask)).includes(input.action)) {
    if (input.action === "withdraw") throw new HttpError(403, "只有提议人能撤回待决定的提议");
    throw undoable(kind, p) ? new HttpError(403, "你不在决定这条提议的名单里，或已经没有权限，不能撤销")
      : new HttpError(409, "这条提议不能撤销，或已过撤销期限");
  }
  const result = await execute(app, kind, p, caller, input.action, input.note ?? "");
  if (ask) await lapseAsk(app, ask.id, input.action === "withdraw" ? "提议人撤回了提议" : "提议已撤销");
  return result;
}

// ---- Routing changes and expiry --------------------------------------------------------------

/**
 * Every original decider lost the right (or the question is gone): the same record is routed again with a
 * new version. With nobody to decide it goes back to its owner as a draft, with a fresh draft period so the
 * owner can still submit it once the target has a manager.
 */
async function reroute(app: App, kind: ProposalKind, p: Proposal, reason: string, at = Date.now()): Promise<Proposal> {
  const ask = await openProposalAsk(app, p.ref);
  if (ask) await lapseAsk(app, ask.id, reason);
  const routed = await route(app, kind, p, decision => updateProposalState(app.db, p.ref, p.version, { state: "pending", decision }));
  if (routed) return routed;
  await updateProposalState(app.db, p.ref, p.version, { state: "draft", decision: null, expiresAt: iso(at + PENDING_DAYS * DAY) });
  await forgetReminder(app, p.ref);
  await tellProposer(app, p, NO_MANAGER, p.title);
  return (await readProposal(app.db, p.ref))!;
}

/** Records looked at per kind and state in one sweep. */
const SWEEP_BATCH = 200;
const sweepKey = (kind: string, state: string) => `proposals.sweep:${kind}/${state}`;

/** The next batch of one kind's records in a state: each sweep continues after the last, and starts over from the newest once the oldest is done. */
async function nextBatch(app: App, kind: string, state: "pending" | "draft"): Promise<Proposal[]> {
  const key = sweepKey(kind, state);
  const cursor = (await one<{ value: string }>(app.db, "select value from kv where key=?", key))?.value;
  const page = await listProposals(app.db, { kind, state, limit: SWEEP_BATCH, cursor });
  await tx(app.db, async () => {
    if (cursor) await run(app.db, "delete from kv where key=?", key);
    if (page.next) await run(app.db, "insert into kv(key,value) values(?,?)", key, page.next);
  });
  return page.entries;
}

type Told = { label: string; title: string; askId: string };
/** One person's proposals of this sweep in one notification; a single one reads as it would alone. */
async function tellTogether(app: App, people: Map<string, Told[]>, alone: (t: Told) => Omit<Parameters<typeof notify>[1], "userId">, many: (n: number) => string, note: string) {
  for (const [userId, told] of people) await notify(app, { userId, urgency: "later", ...(told.length === 1 ? alone(told[0]) : {
    title: many(told.length), link: "#/evolution",
    body: [...told.slice(0, 12).map(t => `- ${t.label}：${t.title}`), ...(told.length > 12 ? [`- 另有 ${told.length - 12} 条`] : []), "", note].join("\n"),
  }) });
}

/**
 * Nightly upkeep of kernel-table records of enabled kinds (main.ts, with the profile proposals'): route again
 * when the deciders are gone, remind two days before a pending one expires, expire it no sooner than two days
 * after the reminder (so what piled up while nothing swept, or a host that was off, still gets that window),
 * and fold away expired drafts without publishing them. Each person hears once per sweep, however many there
 * are; a kind that asked quietly expires quietly too, and a proposal's expiry is not told to who could have
 * decided it, nor for what the host proposed by itself. Each call looks at one bounded batch per kind and
 * state; consecutive calls go round all of them.
 */
export async function sweepProposals(app: App, at = Date.now()) {
  const counts = { rerouted: 0, reminded: 0, expired: 0, folded: 0 };
  const reminded = new Map<string, Told[]>(), expired = new Map<string, Told[]>();
  const tell = (to: Map<string, Told[]>, userId: string, told: Told) => to.set(userId, [...to.get(userId) ?? [], told]);
  for (const kind of listProposalKinds().filter(native)) {
    for (const p of await nextBatch(app, kind.id, "pending")) {
      const ask = await openProposalAsk(app, p.ref);
      if (!ask || ask.version !== p.version || !(await eligibleDeciders(app, ask)).length) {
        await reroute(app, kind, p, "原来的决定人已经没有权限，提议已重新路由", at);
        counts.rerouted++;
        continue;
      }
      const expires = Date.parse(p.expiresAt ?? iso(at + PENDING_DAYS * DAY));
      const remindedAt = (await one<{ value: string }>(app.db, "select value from kv where key=?", reminderKey(p.ref)))?.value;
      const told: Told = { label: kind.label, title: p.title, askId: ask.id };
      if (!remindedAt) {
        if (expires - at > REMIND_DAYS * DAY) continue;
        if (!kind.quiet) for (const userId of await eligibleDeciders(app, ask)) tell(reminded, userId, told);
        await run(app.db, "insert into kv(key,value) values(?,?)", reminderKey(p.ref), iso(at));
        counts.reminded++;
      } else if (at >= Math.max(expires, Date.parse(remindedAt) + REMIND_DAYS * DAY)) {
        const { type, userId } = p.origin;
        if (type !== "host" && userId && activeUser(await findUser(app, userId)) && !(await eligibleDeciders(app, ask)).includes(userId)) tell(expired, userId, told);
        await lapseAsk(app, ask.id, "提议已过期");
        await updateProposalState(app.db, p.ref, p.version, { state: "expired" });
        await forgetReminder(app, p.ref);
        counts.expired++;
      }
    }
    for (const p of await nextBatch(app, kind.id, "draft")) {
      if (!p.expiresAt || Date.parse(p.expiresAt) > at) continue;
      await settle(app, p, { state: "expired" });
      counts.folded++;
    }
  }
  await tellTogether(app, reminded, t => ({ askId: t.askId, title: `${t.label}提议两天内过期`, body: t.title, link: `#/ui/${t.askId}` }),
    n => `${n} 条提议两天内过期`, "到期还没决定的自动过期。");
  const again = "没有人在期限内决定，可以重新提出。";
  await tellTogether(app, expired, t => ({ title: `你的提议已过期：${t.title}`, body: again }), n => `你有 ${n} 条提议已过期`, again);
  return counts;
}
