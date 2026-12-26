import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { userName } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { createAsk, type Ask } from "../asks/asks.ts";
import { registerAskHandler } from "../asks/handlers.ts";
import { notify } from "../asks/notify.ts";
import type { AnswerPolicy } from "../asks/recipients.ts";
import { decisionMakers, type Decision } from "../identity/decisions.ts";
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

async function latestAsk(app: App, ref: ProposalRef, status: "pending" | "answered", since = ""): Promise<ProposalAsk | undefined> {
  const row = await one<Row>(app.db, `select id,context from asks where status=? and created_at>=? and json_extract(context,'$.handler')=?
    and json_extract(context,'$.proposalKind')=? and json_extract(context,'$.proposalId')=? order by created_at desc limit 1`,
  status, since, PROPOSAL_ASK, ref.kind, ref.id);
  return row && toProposalAsk(row);
}

export const openProposalAsk = (app: App, ref: ProposalRef) => latestAsk(app, ref, "pending");
/** The open question follows its record to the version a decider edited it to. Inside the edit's transaction. */
export async function moveProposalAsk(app: App, id: string, version: string) {
  const context = JSON.parse((await one<Row>(app.db, "select id,context from asks where id=?", id))!.context) as Context;
  await run(app.db, "update asks set context=? where id=?", JSON.stringify({ ...context, proposalVersion: version }), id);
}
/** The question a record was decided on (asked after it was created): its saved recipients still bound who may undo the result. */
export const decidedProposalAsk = (app: App, p: Proposal) => latestAsk(app, p.ref, "answered", p.createdAt);
/** What whoever decided a record wrote with it; empty when they wrote nothing. */
export async function decidedNote(app: App, p: Proposal): Promise<string> {
  const ask = await decidedProposalAsk(app, p);
  return ask ? answerNote((await one<{ answer: string | null }>(app.db, "select answer from asks where id=?", ask.id))!) : "";
}
/** The words after the choice in an answer. */
export const answerNote = (ask: Pick<Ask, "answer">) => ask.answer?.split("：").slice(1).join("：") ?? "";

/** Answers count only from the saved recipients who still hold the decision; nobody is added to an old card. */
export async function eligibleDeciders(app: App, ask: ProposalAsk): Promise<string[]> {
  const current = new Set(await decisionMakers(app, ask.policy.decision));
  return ask.policy.users.filter(id => current.has(id));
}

export async function canDecide(app: App, ask: ProposalAsk, userId: string): Promise<boolean> {
  return ask.policy.users.includes(userId) && (await decisionMakers(app, ask.policy.decision)).includes(userId);
}

/** canDecide over many questions of one person: each distinct decision is resolved to its current holders once. */
export function decidesFor(app: App, userId: string): (ask: ProposalAsk) => boolean | Promise<boolean> {
  const holds = new Map<string, boolean>();
  return async ask => {
    if (!ask.policy.users.includes(userId)) return false;
    const key = JSON.stringify(ask.policy.decision);
    let held = holds.get(key);
    if (held === undefined) holds.set(key, held = (await decisionMakers(app, ask.policy.decision)).includes(userId));
    return held;
  };
}

/** The answer list comes from the decision; nobody can pass approvers. Call inside the routing transaction. */
export async function askDeciders(app: App, kind: ProposalKind, proposal: Proposal, decision: Decision): Promise<Ask> {
  const who = proposal.origin.userId ? await userName(app, proposal.origin.userId) : "创建人未记录";
  return createAsk(app, {
    runId: null, conversationId: null, decision, allowText: true,
    question: [`${who} 提议：${proposal.title}`, kind.summary(proposal).text, "打开提议查看改动再决定是否采纳。"].filter(Boolean).join("\n\n"),
    options: [{ label: "采纳" }, { label: "不采纳" }],
    context: { handler: PROPOSAL_ASK, proposalKind: proposal.ref.kind, proposalId: proposal.ref.id, proposalVersion: proposal.version, noCard: true },
  });
}

/** Only the explicit recipients: the deciders on the card. Sent after the routing transaction commits. */
export async function notifyDeciders(app: App, kind: ProposalKind, proposal: Proposal, ask: Ask, title = `有一条${kind.label}提议等你决定`) {
  for (const userId of ask.answerers ?? [ask.userId]) {
    await notify(app, { userId, askId: ask.id, title, body: proposal.title, link: `#/ui/${ask.id}`, urgency: "later" });
  }
}

/** The action a card answer takes; a text-only reply decides nothing. */
export function answerAction(ask: Pick<Ask, "choice">): "adopt" | "reject" {
  if (ask.choice === ADOPT) return "adopt";
  if (ask.choice === REJECT) return "reject";
  throw new HttpError(400, "请选择采纳或不采纳");
}
export const answerChoice = (action: "adopt" | "reject") => action === "adopt" ? ADOPT : REJECT;

/** The question an answer is given to, as saved when it was asked. */
export const askedProposal = (id: string, context: Record<string, unknown>): ProposalAsk =>
  ({ id, version: String(context.proposalVersion), policy: context.answerPolicy as AnswerPolicy });

/**
 * Every answer, from a card or from the service's decision entry, goes through the service's one decision
 * flow: version, authority and the kind's validation are awaited before the answer is written (a failure
 * keeps the question open with its version and recipients); a database kind's result commits with the
 * answer; the rest is done after it. The service is loaded on use: it imports this file to create questions.
 */
let decisions: typeof import("./service.ts") | undefined;
const service = async () => decisions ??= await import("./service.ts");
registerAskHandler(PROPOSAL_ASK,
  async (app, ask, context) => (await service()).settleProposalAnswer(app, ask, context),
  undefined, undefined,
  // The answer's prepare step has loaded the service by now.
  (app, ask, context) => decisions!.commitProposalAnswer(app, ask, context),
  async (app, ask, context, by, answer) => (await service()).checkProposalAnswer(app, ask, context, by, answer));
