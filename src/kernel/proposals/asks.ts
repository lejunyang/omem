import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { userName } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { createAsk, type Ask } from "../asks/asks.ts";
import { registerAskHandler } from "../asks/handlers.ts";
import { notify } from "../asks/notify.ts";
import type { AnswerPolicy } from "../asks/recipients.ts";
import { decisionMakers, type Decision } from "../identity/decisions.ts";
import { findProposalKind } from "./registry.ts";
import { ProposalConflictError, readProposal } from "./repository.ts";
import type { Proposal, ProposalKind, ProposalRef } from "./types.ts";

export const PROPOSAL_ASK = "proposal-decide";
export const HANDLED = "这条提议已经处理过了";
const ADOPT = 0, REJECT = 1;

type Row = { id: string; context: string };
type Context = { proposalKind: string; proposalId: string; proposalVersion: string; answerPolicy: AnswerPolicy };
/** The open question for one record: the version it was asked about and the recipients saved then. */
export type ProposalAsk = { id: string; version: string; policy: AnswerPolicy };

export function toProposalAsk(row: Row): ProposalAsk {
  const context = JSON.parse(row.context) as Context;
  return { id: row.id, version: context.proposalVersion, policy: context.answerPolicy };
}

function latestAsk(app: App, ref: ProposalRef, status: "pending" | "answered"): ProposalAsk | undefined {
  const row = one<Row>(app.db, `select id,context from asks where status=? and json_extract(context,'$.handler')=?
    and json_extract(context,'$.proposalKind')=? and json_extract(context,'$.proposalId')=? order by created_at desc limit 1`,
  status, PROPOSAL_ASK, ref.kind, ref.id);
  return row && toProposalAsk(row);
}

export const openProposalAsk = (app: App, ref: ProposalRef) => latestAsk(app, ref, "pending");
/** The question a record was decided on: its saved recipients still bound who may undo the result. */
export const decidedProposalAsk = (app: App, ref: ProposalRef) => latestAsk(app, ref, "answered");

/** Answers count only from the saved recipients who still hold the decision; nobody is added to an old card. */
export function eligibleDeciders(app: App, ask: ProposalAsk): string[] {
  const current = new Set(decisionMakers(app, ask.policy.decision));
  return ask.policy.users.filter(id => current.has(id));
}

export function canDecide(app: App, ask: ProposalAsk, userId: string): boolean {
  return ask.policy.users.includes(userId) && decisionMakers(app, ask.policy.decision).includes(userId);
}

/** Records this person may decide now, read through their own recipient index (bounded, not a table scan). */
export function decidableRefs(app: App, userId: string): ProposalRef[] {
  const rows = all<Row>(app.db, `select id,context from asks where status='pending' and json_extract(context,'$.handler')=?
    and (user_id=? or id in (select ask_id from ask_other_recipients where user_id=?)) order by created_at desc limit 500`,
  PROPOSAL_ASK, userId, userId);
  return rows.filter(row => canDecide(app, toProposalAsk(row), userId)).map(row => {
    const context = JSON.parse(row.context) as Context;
    return { kind: context.proposalKind, id: context.proposalId };
  });
}

/** The answer list comes from the decision; nobody can pass approvers. Call inside the routing transaction. */
export function askDeciders(app: App, kind: ProposalKind, proposal: Proposal, decision: Decision): Ask {
  const who = proposal.origin.userId ? userName(app, proposal.origin.userId) : "创建人未记录";
  return createAsk(app, {
    runId: null, conversationId: null, decision, allowText: true,
    question: [`${who} 提议：${proposal.title}`, kind.summary(proposal).text, "打开提议查看改动再决定是否采纳。"].filter(Boolean).join("\n\n"),
    options: [{ label: "采纳" }, { label: "不采纳" }],
    context: { handler: PROPOSAL_ASK, proposalKind: proposal.ref.kind, proposalId: proposal.ref.id, proposalVersion: proposal.version, noCard: true },
  });
}

/** Only the explicit recipients: the deciders on the card. Sent after the routing transaction commits. */
export function notifyDeciders(app: App, kind: ProposalKind, proposal: Proposal, ask: Ask, title = `有一条${kind.label}提议等你决定`) {
  for (const userId of ask.answerers ?? [ask.userId]) {
    notify(app, { userId, askId: ask.id, title, body: proposal.title, link: `#/ui/${ask.id}`, urgency: "later" });
  }
}

/** Card answers are checked like the HTTP decision before they are recorded; a stale or disabled one stays open. */
function guard(app: App, context: Record<string, unknown>, choice: number | null) {
  const ref = { kind: String(context.proposalKind), id: String(context.proposalId) };
  const kind = findProposalKind(ref.kind);
  if (!kind) throw new HttpError(409, `提议种类「${ref.kind}」已停用，重新启用后再决定`);
  if (choice !== ADOPT && choice !== REJECT) throw new HttpError(400, "请选择采纳或不采纳");
  if (kind.store !== "proposals") return;
  const proposal = readProposal(app.db, ref);
  if (!proposal || proposal.version !== context.proposalVersion) throw new ProposalConflictError(ref);
  if (proposal.state !== "pending") throw new HttpError(409, HANDLED);
}

export const answerAction = (ask: Ask) => ask.choice === ADOPT ? "adopt" as const : "reject" as const;
export const answerChoice = (action: "adopt" | "reject") => action === "adopt" ? ADOPT : REJECT;

registerAskHandler(PROPOSAL_ASK, async (app, ask, context) => {
  // Loaded on use: the service imports this file to create the questions.
  const { decideFromAsk } = await import("./service.ts");
  await decideFromAsk(app, ask, context);
}, (app, _ask, context, _by, answer) => guard(app, context, answer.choice));
