/**
 * disputed: the coder objects to a finding its check still insists on; review-lead rules (code-loop.ts).
 * Two states wait on someone, each on one party only: assistant — the assistant that started the work
 * (held up, failed too often, never reached, no ruling), which settles it or passes it on; owner — a
 * decision only the owner makes, always with options. Work started on the web has no assistant.
 */
export type TaskState = "todo" | "coding" | "verify" | "disputed" | "done" | "assistant" | "owner" | "wontdo" | "reverted";
/** build: split from the request; fix: from a review finding; owner: the owner's words; redo: again after a revert. */
export type TaskKind = "build" | "fix" | "owner" | "redo";
/** reason: a choice the code does not show, recorded by the coder as it finished the task (tour/). */
export type TaskNote = { at: string; by: string; text: string; kind: "coder" | "verify" | "owner" | "revert" | "lead" | "host" | "consult" | "assistant" | "reason" };
export type CodeTask = {
  id: number;
  workId: string;
  seq: number;
  title: string;
  doneWhen: string;
  kind: TaskKind;
  /**
   * later: set aside (state wontdo) — not done, not holding the work up, taken up again by the next
   * delegation on the branch; follows: the task this one is a follow-up fix of (it did not come out
   * right or broke something); carried: the task of an earlier delegation it continues.
   */
  origin: { unmapped?: boolean; questionId?: string; startedAt?: string; finishedAt?: string; slow?: boolean; goal?: string; deadline?: string; findings?: number[]; note?: string; redoOf?: number; files?: string[]; later?: boolean; follows?: number; carried?: { work: string; seq: number }; decision?: string; item?: string };
  state: TaskState;
  question: string | null;
  options: string[];
  answer: string | null;
  /** The review check that verifies it (the one that raised its finding); none: the next stage review covers it. */
  verifier: string | null;
  coderRun: string | null;
  attempts: number;
  reverts: number;
  commits: Record<string, string[]>;
  checkpoint: number | null;
  notes: TaskNote[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};
export type Checkpoint = { seq: number; heads: Record<string, string>; tasks: number[]; by: string; label: string; createdAt: string };

export const TASK_STATE_LABEL: Record<TaskState, string> = { todo: "待做", coding: "编码中", verify: "待验证", disputed: "裁决中", done: "已完成", assistant: "等助手处理", owner: "等你决定", wontdo: "不做", reverted: "已回退" };
/** How a task's state reads: one set aside for later is not the same as one dropped. */
export const stateLabel = (t: Pick<CodeTask, "state" | "origin">) => (isLater(t) ? "以后再做" : TASK_STATE_LABEL[t.state]);
export const isLater = (t: Pick<CodeTask, "state" | "origin">) => t.state === "wontdo" && !!t.origin.later;
/**
 * How deep a chain of follow-up fixes may go on its own: a fix of a fix (depth 2) is still made; a
 * finding on that goes to the assistant, which decides whether the part is worth more rounds.
 */
export const MAX_FOLLOW_DEPTH = 2;
/** Stage reviews that may go on finding only review fixes after the requirement was done, before the loop stops for the assistant. */
export const POLISH_STAGES = 3;
/** After this many failed tries (or rounds that never got to it) a task goes to the assistant that started the work. */
export const MAX_ATTEMPTS = 3;
/** How many times the assistant may send one task back to be done again before only the owner can. */
export const ASSISTANT_RETRIES = 2;

/**
 * What the loop keeps on the delegation's first run (`output.work`): the round it may go up to
 * without the owner (`until`) and the size of one budget, pause, the review sessions kept per check,
 * where the last stage review stopped, reverts waiting for the next round, each viewer's last seen
 * checkpoint, and the asks open for owner questions.
 */
export type WorkState = {
  /** The AI the owner switched the work to (continue_code_run's execution / review_execution): the rounds after it use it. */
  execution?: import("../../../kernel/agent/execution.ts").Execution;
  reviewExecution?: import("../../../kernel/agent/execution.ts").Execution;
  budget: number;
  /** owner: given when delegating (the coder's estimate does not replace it). */
  budgetBy?: "owner" | "coder";
  until: number;
  /** The round the owner last had a say at (renewBudget): how far the loop has gone on its own is counted from it. */
  since?: number;
  /** Why the loop last stopped at its rounds (code-loop.ts extendBudget), as told to the owner. */
  stopWhy?: string | null;
  paused?: string | null;
  /** `group`: the first check of the session it shares with others (review/sessions.ts), and the AI that session runs on; none when it is its own. */
  sessions?: Record<string, { id: string; used?: number; group?: string; ai?: { profile: string; model?: string; effort?: string } }>;
  stageAt?: number | null;
  stages?: number[];
  reverts?: RevertOp[];
  viewed?: Record<string, number>;
  asks?: Record<string, string>;
  /** A second look at the last stage by other models, beside the next round (code-overlap.ts); cleared when it is done. */
  look?: LookState | null;
  /** The model each check's second look uses in this work, chosen once so its session goes on. */
  lookAI?: Record<string, { profile: string; model?: string; effort?: string }>;
  /**
   * The requirement's own tasks were all done at this stage review (index into `stages`): from here
   * on what is left are review fixes, and the work can be delivered (pushed, tried) before they are.
   */
  deliverableAt?: number | null;
  /** The card that asked the owner, at that point, whether to push before the rest is done. */
  deliverAsk?: string | null;
  /** The stage review the loop last paused at because only review fixes went on (POLISH_STAGES). */
  polishAt?: number | null;
  /** Pushes while the work went on (deliverWork): what went out, to be tried before the work ends. */
  delivered?: { at: string; branches: { space: string; branch: string; head: string }[] }[];
};

/** The stage a second look reads (the reviewed round, its commits) and which checks look again. */
export type LookState = { run: string; round: number; stage: number; since?: Record<string, string>; heads: Record<string, string>; checks: { name: string; focus: string }[] };

/**
 * Something to take back before the next round codes, each as a commit of its own: a task's commits,
 * everything after a checkpoint, one file as it was at a revision, or one hunk of a diff.
 */
export type RevertOp = { reason: string; by: string } & (
  | { seq: number; checkpoint?: undefined; file?: undefined; patch?: undefined }
  | { checkpoint: number; seq?: undefined; file?: undefined; patch?: undefined }
  | { file: { space: string; path: string; rev: string }; seq?: undefined; checkpoint?: undefined; patch?: undefined }
  | { patch: { space: string; text: string }; seq?: undefined; checkpoint?: undefined; file?: undefined }
);
