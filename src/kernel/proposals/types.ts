import type { ZodType } from "zod";
import type { App } from "../../core/app.ts";
import type { Decision } from "../identity/decisions.ts";

/** A bound SQL parameter. */
export type SqlValue = string | number | null;

export type Level =
  | { level: "personal"; userId: string; spaceId: string }
  | { level: "space"; spaceId: string }
  | { level: "library" };

export type ProposalRef = { kind: string; id: string };
export type ProposalState = "draft" | "pending" | "processing" | "applied" | "rejected" | "expired" | "withdrawn";

export type Proposal = {
  ref: ProposalRef;
  from: Level;
  to: Level | null;
  title: string;
  change: unknown;
  origin: { type: "human" | "agent" | "host"; userId: string | null; runId: string | null };
  evidence: { refs: string[]; usage?: { runs: number; days: number };
    published?: { ref: string; version: string; text: string }[] };
  state: ProposalState;
  nativeState: string;
  version: string;
  decision: Decision | null;
  decided: { by: string; at: string } | null;
  expiresAt: string | null;
  undoUntil: string | null;
  resultRefs: string[];
  createdAt: string;
};

export type ProposalCaller = { userId: string; runId: string | null };
export type ProposalQuery = { state?: ProposalState; space?: string; kind?: string; cursor?: string; limit: number };
export type ProposalPage = { entries: Proposal[]; next: string | null };
export type ProposalDiff = { label: string; before: string | null; after: string | null }[];
export type ProposalDetail = {
  proposal: Proposal;
  /**
   * What it takes from in the proposer's own space (kernel/proposals/origins.ts), listed for them alone; whoever
   * decides is told only whether a private chat is among it.
   */
  origins?: { items?: import("./origins.ts").ProposalOrigin[]; privateChat: boolean };
  diff: ProposalDiff;
  actions: ("adopt" | "reject" | "withdraw" | "undo")[];
  originView: unknown;
  review?: { askId: string; version: string };
};

export type ProposalAction = ProposalDetail["actions"][number];
/** What a database step left behind: the results to cite, and until when adopting may be undone. */
export type ProposalEffect = { resultRefs: string[]; undoUntil: string | null };

export type ProposalKind = {
  id: string;
  label: string;
  /**
   * "proposals": records live in the kernel table; the service lists, reads and settles them, and the
   * provider only supplies the domain parts. Absent: an original-table adapter that owns its records.
   */
  store?: "proposals";
  /**
   * Kernel-table kinds whose results are database writes. Called synchronously for every decision
   * (adopt, reject, withdraw, undo) inside the transaction that updates the record, so a throw — or a
   * record changed meanwhile — rolls the domain write back too; the async methods are then not used.
   * Return the results for adopt (an `undoUntil` offers undo until then) and what is left for undo;
   * reject and withdraw return nothing unless they have a domain step. Kinds writing files leave this
   * out and use the async methods: the record follows the write and is reconciled by hand on conflict.
   */
  commit?(app: App, proposal: Proposal, caller: ProposalCaller, action: ProposalAction, note: string): ProposalEffect | void | Promise<ProposalEffect | void>;
  /**
   * Kernel-table kinds whose records describe something with read limits of its own (a restricted
   * material): whether each record may be shown to this person. Asked about everyone but the proposer
   * and the record's deciders, once the generic rule lets them see it, for a batch of records at a time;
   * false hides the record (left out of lists, "not found" in detail). Synchronous and local: no external
   * requests. Absent: the generic rule alone.
   */
  visibleTo?(app: App, userId: string, proposals: Proposal[]): boolean[] | Promise<boolean[]>;
  /** When the record itself carries access-controlled text, also check its participants before showing the list or detail. */
  recheckReaders?(p: Proposal): boolean;
  /**
   * With `visibleTo`: the same rule as an SQL condition on the record's `proposals` row (alias `p`), with
   * bound parameters, so lists leave hidden records out before the LIMIT instead of reading past them.
   * It only narrows: the kernel ANDs it to the results branch of the generic rule for this kind's records
   * (never to the proposer's or decider's), and `visibleTo` still checks every record it lets through.
   * Local reads only.
   */
  visibleWhere?(app: App, userId: string): { sql: string; params: SqlValue[] } | Promise<{ sql: string; params: SqlValue[] }>;
  /** Waits on the 提议 page and in 待处理 without telling its deciders: what the assistant learned by itself is not worth a message each. */
  quiet?: true;
  /** Whoever says no writes why, whoever says yes may add a word: the person who proposed it is told. */
  rejectReason?: true;
  /** References to what the record takes from that its evidence does not name (`src:`, `mem:`, `page:`). */
  madeFrom?(proposal: Proposal): string[];
  schema?: ZodType;
  promotions?: readonly { from: Level["level"]; to: Level["level"] }[];
  /**
   * Its `{level:"library"}` is the shared space `members.librarySpace` (src/kernel/proposals/library-target.ts),
   * which every member reads. Skills leave it out: their library is the skills' own (`_skills`).
   */
  librarySpace?: true;
  create?(app: App, input: unknown, caller: ProposalCaller): Promise<Proposal>;
  list(app: App, query: ProposalQuery, caller: ProposalCaller): Promise<ProposalPage>;
  read(app: App, id: string, caller: ProposalCaller): Promise<ProposalDetail>;
  decision(app: App, proposal: Proposal): Decision | null | Promise<Decision | null>;
  validate(app: App, proposal: Proposal, caller: ProposalCaller): Promise<void>;
  preview(app: App, proposal: Proposal, caller?: ProposalCaller): Promise<ProposalDiff>;
  /**
   * Kernel-table kinds the decider may edit before adopting: checks what they sent and returns the content
   * to adopt, which replaces the record's before the decision is taken. Throwing leaves the record as it was.
   * Absent: adopted as proposed or not at all.
   */
  revise?(app: App, proposal: Proposal, change: unknown): Pick<Proposal, "title" | "change"> | Promise<Pick<Proposal, "title" | "change">>;
  adopt?(app: App, proposal: Proposal, caller: ProposalCaller): Promise<Proposal>;
  reject?(app: App, proposal: Proposal, caller: ProposalCaller, note: string): Promise<Proposal>;
  withdraw?(app: App, proposal: Proposal, caller: ProposalCaller): Promise<Proposal>;
  undo?(app: App, proposal: Proposal, caller: ProposalCaller): Promise<Proposal>;
  summary(proposal: Proposal): { text: string; link: string | null };
};
