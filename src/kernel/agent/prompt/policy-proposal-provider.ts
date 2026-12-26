import type { App } from "../../../core/app.ts";
import { all, one, type SqlParams } from "../../../core/db.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { HttpError, sha256, stableJson } from "../../../core/util.ts";
import { answerAsk, getAsk, toAsk, type Ask } from "../../asks/asks.ts";
import { disabledAskModule } from "../../asks/handlers.ts";
import { viewText } from "../../asks/ui-blocks.ts";
import { decisionMakers } from "../../identity/decisions.ts";
import { decodeProposalCursor, encodeProposalCursor, ProposalConflictError } from "../../proposals/repository.ts";
import type { Proposal, ProposalCaller, ProposalKind, ProposalQuery } from "../../proposals/types.ts";
import { policyDraftResult } from "./ai-policy-proposal.ts";

type Row = { id: string; user_id: string; space_id: string | null; input: string; output: string;
  status: string; created_at: string; ask_id: string | null; ask_context: string | null };
const kindId = "ai.policy";
const select = `select r.id,r.user_id,r.space_id,r.input,r.output,r.status,r.created_at,
  a.id ask_id,a.context ask_context from runs r left join asks a on a.id=json_extract(r.output,'$.askId')`;
const stateSql = `case when a.id is null then case r.status when 'failed' then 'rejected' when 'cancelled' then 'withdrawn' else 'processing' end
  when a.status='pending' then 'pending' when a.status='cancelled' then 'withdrawn'
  when a.result='已保存 AI 规则和你的原话。' then 'applied'
  when json_extract(a.options,'$[' || a.choice || '].label')='改一下' then 'withdrawn' else 'rejected' end`;

function enabled() { return !disabledAskModule("ai-policy-proposal"); }
function adapt(row: Row, ask: Ask | null): Proposal {
  const input = JSON.parse(row.input), context = JSON.parse(row.ask_context ?? "{}");
  const state = ask ? policyDraftResult(ask) : row.status === "failed" ? "rejected" : row.status === "cancelled" ? "withdrawn" : "processing";
  return {
    ref: { kind: kindId, id: row.id }, from: { level: "personal", userId: row.user_id, spaceId: row.space_id ?? personalSpaceId(row.user_id) },
    to: { level: "library" }, title: String(input.text), change: { text: input.text, draft: context.draft ?? null, revision: context.revision ?? null },
    origin: { type: "human", userId: row.user_id, runId: row.id }, evidence: { refs: [] }, state,
    nativeState: ask?.status ?? row.status,
    version: sha256(stableJson([row.id, row.user_id, row.space_id, row.input, context.draft, context.revision, context.answerPolicy,
      ask ? [ask.id, ask.options, ask.status, ask.choice, ask.result, ask.answeredAt, ask.answeredBy] : [row.output, row.status]])), decision: null,
    decided: ask?.answeredBy && ask.answeredAt ? { by: ask.answeredBy, at: ask.answeredAt } : null,
    expiresAt: null, undoUntil: null, resultRefs: [], createdAt: row.created_at,
  };
}
async function rowFor(app: App, id: string, caller: ProposalCaller) {
  if (!enabled()) throw new HttpError(404, "AI 规则提议已关闭");
  const row = await one<Row>(app.db, `${select} where r.id=? and r.kind='ai-policy-draft' and (r.user_id=? or a.user_id=?)`, id, caller.userId, caller.userId);
  if (!row) throw new HttpError(404, "没有这条 AI 规则提议");
  return row;
}
async function canDecide(app: App, ask: Ask, caller: ProposalCaller) {
  return ask.status === "pending" && ask.userId === caller.userId && ask.answerers?.includes(caller.userId)
    && (await decisionMakers(app, { action: "settings.ai.edit", ownerId: ask.userId })).includes(caller.userId);
}
async function list(app: App, query: ProposalQuery, caller: ProposalCaller) {
  if (!enabled() || query.kind !== undefined && query.kind !== kindId) return { entries: [], next: null };
  const where = ["r.kind='ai-policy-draft'", "(r.user_id=? or a.user_id=?)"], params: SqlParams = [caller.userId, caller.userId];
  if (query.space !== undefined) { where.push("r.space_id=?"); params.push(query.space); }
  if (query.state !== undefined) { where.push(`${stateSql}=?`); params.push(query.state); }
  if (query.cursor !== undefined) {
    const cursor = decodeProposalCursor(query.cursor);
    where.push("r.created_at<=?", "(r.created_at<? or (r.created_at=? and (?<? or (?=? and r.id>?))))");
    params.push(cursor.createdAt, cursor.createdAt, cursor.createdAt, cursor.kind, kindId, cursor.kind, kindId, cursor.id);
  }
  // A single joined query keeps the run and its confirmation in one record, including after an answer.
  const rows = await all<Row>(app.db, `${select} where ${where.join(" and ")} order by r.created_at desc,r.id limit ?`, ...params, query.limit + 1);
  const ids = rows.flatMap(row => row.ask_id ? [row.ask_id] : []);
  const asks = new Map<string, Ask>();
  if (ids.length) {
    const raw = await all<Parameters<typeof toAsk>[0]>(app.db, `select * from asks where id in (${ids.map(() => "?").join(",")})`, ...ids);
    for (const row of raw) { const ask = toAsk(row); asks.set(ask.id, ask); }
  }
  const entries = rows.map(row => adapt(row, row.ask_id ? asks.get(row.ask_id)! : null));
  return { entries: entries.slice(0, query.limit), next: entries.length > query.limit ? encodeProposalCursor(entries[query.limit - 1]) : null };
}
async function current(app: App, proposal: Proposal, caller: ProposalCaller) {
  const row = await rowFor(app, proposal.ref.id, caller), ask = row.ask_id ? await getAsk(app, row.ask_id) : null;
  if (adapt(row, ask).version !== proposal.version) throw new ProposalConflictError(proposal.ref);
  if (!ask || !await canDecide(app, ask, caller)) throw new HttpError(403, "你不能决定这份 AI 规则提议");
  return ask;
}
async function decide(app: App, proposal: Proposal, caller: ProposalCaller, label: string) {
  const ask = await current(app, proposal, caller), choice = ask.options.findIndex(option => option.label === label);
  if (choice < 0) throw new HttpError(409, "这份预览没有可保存的规则变更");
  await answerAsk(app, ask.id, { by: caller.userId, choice });
  const row = await rowFor(app, proposal.ref.id, caller);
  return adapt(row, await getAsk(app, ask.id));
}

/** Export only; P3b registers this permanent adapter as a resident kind. */
export const policyProposalKind: ProposalKind = {
  id: kindId, label: "AI 规则", list,
  async read(app, id, caller) {
    const row = await rowFor(app, id, caller), ask = row.ask_id ? await getAsk(app, row.ask_id) : null, proposal = adapt(row, ask);
    return { proposal, diff: ask?.ui?.view ? [{ label: "AI 规则预览", before: null, after: viewText(ask.ui.view) }] : [],
      actions: ask && await canDecide(app, ask, caller) ? [...(ask.options.some(o => o.label === "确认") ? ["adopt" as const] : []), "reject"] : [],
      originView: { runId: row.id, askId: row.ask_id } };
  },
  decision: () => null,
  async validate(app, proposal, caller) { await current(app, proposal, caller); },
  async preview(app, proposal) {
    const row = await one<Row>(app.db, `${select} where r.id=? and r.kind='ai-policy-draft'`, proposal.ref.id);
    if (!row) throw new HttpError(404, "没有这条 AI 规则提议");
    const ask = row.ask_id ? await getAsk(app, row.ask_id) : null;
    return ask?.ui?.view ? [{ label: "AI 规则预览", before: null, after: viewText(ask.ui.view) }] : [];
  },
  adopt: (app, proposal, caller) => decide(app, proposal, caller, "确认"),
  reject: (app, proposal, caller, _note) => decide(app, proposal, caller, "不改"),
  summary: proposal => ({ text: proposal.title, link: `#/runs/${encodeURIComponent(proposal.ref.id)}` }),
};
