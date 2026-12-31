import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { all, one, setKv, withinTx } from "../../../../core/db.ts";
import { HttpError, json, now, sha256, stableJson, truncate } from "../../../../core/util.ts";
import { runKeptFrom } from "../../../../kernel/agent/run/run-writes.ts";
import { canReadThread, findThread } from "../../../../kernel/agent/session/threads.ts";
import { canReadRun, requirePerm } from "../../../../kernel/identity/permissions.ts";
import { runUser } from "../../../../kernel/identity/run-subjects.ts";
import { contextActive } from "../../../../kernel/modules/context-state.ts";
import { closedClassOf } from "../../../../kernel/modules/context-classes.ts";
import { itemAccess } from "../../access.ts";
import { getItem } from "../../store.ts";
import { includesConversation, pmoState } from "../pmo.ts";
import { requestMessage } from "../request-turn.ts";

const days = 30;
export const trialScope = z.strictObject({
  conversation: z.string().min(1).max(200),
  until: z.iso.datetime().optional(),
});
const score = z.strictObject({
  expected: z.enum(["delivery", "skip", "clarify"]),
  issues: z.array(z.enum(["person", "handoff", "duplicate"])).max(3),
});
export const trialDecision = trialScope.extend({
  run: z.string().min(1).max(140), base: z.string().regex(/^[a-f0-9]{64}$/), score: score.nullable(),
});
type Score = z.infer<typeof score>;
type Scope = { app: App; space: string; viewer: string; conversation: string };
type Turn = { id: string; created_at: string; started_at: string | null; finished_at: string | null };
const resultSchema = z.object({
  spaceId: z.string(), revision: z.string(), stamp: z.string(),
  mode: z.enum(["observe", "assist"]),
  purpose: z.enum(["once", "progress", "discussion", "unclear", "delivery"]),
  outcome: z.enum(["observe", "draft", "exists", "missing", "owner", "tier", "local-only", "skip"]),
});

async function check(scope: Scope) {
  const { app, space, viewer, conversation } = scope;
  await requirePerm(app, viewer, "tracking.manage", space);
  const p = await pmoState(app, space);
  const thread = await findThread(app, conversation);
  if (!p.ready || !p.revision || p.mode === "off" || !includesConversation(p, conversation) || !contextActive("items") || !contextActive("flows") ||
      thread?.spaceId !== space || thread.id !== conversation || !await canReadThread(app, viewer, thread))
    throw new HttpError(404, "没有可复核的会话");
  return p.revision;
}

const key = (scope: Scope, run: string) => "tracking_trial:" + sha256(stableJson([scope.viewer, scope.space, scope.conversation, run]));

/** Totals are cumulative per run. A missing usage receipt stays unknown. */
async function usage(app: App, id: string) {
  for (const e of await all<{ data: string }>(app.db, "select data from run_events where run_id=? and type='usage' order by seq desc", id)) {
    const u = json<{ input?: number; output?: number } | null>(e.data, null);
    if (u && Number.isSafeInteger(u.input) && Number.isSafeInteger(u.output) && u.input! >= 0 && u.output! >= 0)
      return u.input! + u.output!;
  }
  return null;
}

async function accepted(scope: Scope, ids: string[]) {
  const result: { id: string; status: string; at: string }[] = [];
  for (const id of new Set(ids)) {
    const item = await getItem(scope.app, id).catch(e => {
      if (!(e instanceof HttpError && e.status === 404)) throw e;
    });
    if (!item || item.spaceId !== scope.space || closedClassOf("items", item) ||
      !await itemAccess(scope.app, scope.viewer, item, "read")) continue;
    const event = await one<{ at: string }>(scope.app.db, "select at from item_events where item_id=? and kind='request' order by at limit 1", id);
    if (event) result.push({ id, status: item.status, at: event.at });
  }
  return result;
}

/** Scan only once for a trial, not once per visible question. Never expose form answers or request text. */
async function receipts(scope: Scope, since: string) {
  const offers = new Map<string, { id: string; status: string; userId: string }[]>();
  const rows = await all<{ id: string; status: string; context: string }>(scope.app.db,
    "select id,status,context from asks where created_at>=? and context like ? order by created_at,id", since, '%"handler":"request-accept"%');
  for (const row of rows) {
    const data = json<{ handler?: string; pending?: { ref?: string; facts?: { spaceId?: string; requesterId?: string } } } | null>(row.context, null);
    const p = data?.pending;
    if (data?.handler !== "request-accept" || !p?.ref || p.facts?.spaceId !== scope.space || !p.facts.requesterId) continue;
    if (!offers.has(p.ref)) offers.set(p.ref, []);
    offers.get(p.ref)!.push({ id: row.id, status: row.status, userId: p.facts.requesterId });
  }
  const ids = new Map<string, string[]>();
  for (const event of await all<{ item_id: string; source_refs: string }>(scope.app.db,
    "select e.item_id,e.source_refs from item_events e join items i on e.item_id=i.id where e.kind='request' and e.at>=? and i.space_id=? order by e.at,e.item_id",
    since, scope.space)) {
    for (const ref of json<string[]>(event.source_refs, [])) {
      if (!ids.has(ref)) ids.set(ref, []);
      ids.get(ref)!.push(event.item_id);
    }
  }
  return { offers, ids };
}

/** Only delivery receipts count. An attempted tool call or an unanswered card never implies acceptance. */
async function inspect(scope: Scope, row: Turn, index: Awaited<ReturnType<typeof receipts>>, revision: string) {
  const { app, viewer, conversation, space } = scope;
  if (!await canReadRun(app, viewer, row.id) || await runKeptFrom(app, viewer, row.id)) return;
  const actor = await runUser(app, row.id);
  const message = actor && await requestMessage(app, row.id, actor, true);
  if (!message || message.conversationId !== conversation || message.spaceId !== space) return;
  const last = await one<{ data: string }>(app.db, "select data from run_events where run_id=? and type='request-preview' order by seq desc limit 1", row.id);
  const parsed = resultSchema.safeParse(json<unknown>(last?.data ?? "", null));
  const preview = parsed.success && parsed.data.spaceId === space && parsed.data.stamp === message.stamp ? parsed.data : null;
  const cards = (index.offers.get(message.ref) ?? []).filter(c => c.userId === actor);
  const items = await accepted(scope, index.ids.get(message.ref) ?? []);
  const stage = items.length ? "accepted" : cards.some(c => c.status === "pending") ? "pending" :
    cards.length ? "closed" : preview ? "preview" : "unseen";
  const elapsed = row.finished_at && row.started_at ? Date.parse(row.finished_at) - Date.parse(row.started_at) : null;
  const evidence = sha256(stableJson([row.id, message.stamp, preview, cards.map(c => [c.id, c.status]), items]));
  const personal = await one<{ value: string }>(app.db, "select value from kv where key=?", key(scope, row.id));
  const stored = json<{ base: string; score: Score } | null>(personal?.value ?? "", null);
  const base = sha256(stableJson([revision, evidence, personal?.value ?? null]));
  const label = stored?.base === evidence ? score.safeParse(stored.score) : null;
  return {
    run: row.id, at: row.created_at, question: truncate(message.text, 120), base, evidence, stage,
    mode: preview?.mode, purpose: preview?.purpose, outcome: preview?.outcome,
    elapsed, tokens: await usage(app, row.id), cards: cards.length, items,
    score: label?.success ? label.data : null, outdated: !!stored && stored.base !== evidence,
  };
}

type Row = NonNullable<Awaited<ReturnType<typeof inspect>>>;
function measures(rows: Row[]) {
  const labeled = rows.filter(r => r.score);
  const expected = labeled.filter(r => r.score!.expected === "delivery");
  const other = labeled.filter(r => r.score!.expected !== "delivery");
  const time = rows.flatMap(r => r.elapsed === null ? [] : [r.elapsed]);
  const tokens = rows.flatMap(r => r.tokens === null ? [] : [r.tokens]);
  const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
  return {
    turns: rows.length, labeled: labeled.length, proposed: rows.filter(r => r.cards > 0).length, accepted: rows.filter(r => r.items.length).length,
    falseOffers: other.filter(r => r.cards > 0).length, falseAccepts: other.filter(r => r.items.length).length,
    missed: expected.filter(r => !r.cards && !r.items.length && r.mode !== "observe" && r.outcome !== "exists").length,
    wrongPerson: labeled.filter(r => r.score!.issues.includes("person")).length,
    handoff: labeled.filter(r => r.score!.issues.includes("handoff")).length,
    duplicate: labeled.filter(r => r.score!.issues.includes("duplicate")).length,
    elapsed: time.length ? Math.round(sum(time) / time.length) : null, timed: time.length,
    tokens: tokens.length ? sum(tokens) : null, metered: tokens.length,
  };
}

/** Fix the time window so that a decision never silently moves a different turn into the visible cohort. */
export async function trialReport(app: App, space: string, viewer: string, args: z.infer<typeof trialScope>) {
  const { conversation } = args;
  const scope = { app, space, viewer, conversation };
  const revision = await check(scope);
  const until = args.until ?? now();
  if (Date.parse(until) > Date.now()) throw new HttpError(400, "只能看已发生的会话");
  const since = new Date(Date.parse(until) - days * 86400_000).toISOString();
  const recent = await all<Turn>(app.db,
    `select id,created_at,started_at,finished_at from runs where space_id=? and kind='ask' and created_at>=? and created_at<=?
       and status in ('done','failed','cancelled') and finished_at<=? and input like ? order by created_at desc,id desc limit 120`,
    space, since, until, until, "%" + JSON.stringify(conversation) + "%");
  const index = await receipts(scope, since);
  const rows: Row[] = [];
  for (const r of recent) {
    const row = await inspect(scope, r, index, revision);
    if (row) rows.push(row);
    if (rows.length >= 30) break;
  }
  if (revision !== await check(scope)) throw new HttpError(409, "范围变化，请重新打开");
  return { until, since, rows: rows.map(({ evidence: _, ...r }) => r), measures: measures(rows) };
}

export async function decideTrial(app: App, space: string, viewer: string, args: z.infer<typeof trialDecision>) {
  const { conversation, run, base } = args;
  return withinTx(app.db, async () => {
    const scope = { app, space, viewer, conversation };
    const revision = await check(scope);
    const row = await one<Turn>(app.db, "select id,created_at,started_at,finished_at from runs where id=? and kind='ask' and space_id=?", run, space);
    const current = row && await inspect(scope, row, await receipts(scope, row.created_at), revision);
    if (!current || base !== current.base) throw new HttpError(409, "这轮的原话、可见范围、办理结果或判断已变，请重看");
    const value = args.score && { base: current.evidence, score: { expected: args.score.expected, issues: [...new Set(args.score.issues)] }, at: now() };
    await setKv(app.db, key(scope, run), JSON.stringify(value));
    return { ok: true };
  });
}
