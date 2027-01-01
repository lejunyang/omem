import type { Range } from "./changes.ts";

/** What the tour's writer calls a reason; the host may lower it (submit.ts). */
export type WhySource = "record" | "self" | "guess" | "none";
/** `label` / `ref`: where the quotation was found. `none`: the behaviour changed and nothing anywhere says why; `text` is the question to put to the author. */
export type Why = { source: WhySource; text: string; quote?: string; label?: string; ref?: string };
/** How the code is written, apart from what it does: needed as it is, could be merged or left out, worth a question. */
export type Shape = { verdict: "needed" | "merge" | "remove" | "ask"; text: string };
/** `ask`: questions a reader is likely to have here, ready to be put with one press. */
export type Segment = Range & { what: string; why: Why[]; shape?: Shape; ask?: string[] };
/** `tags`: the requirement points, design decisions and tasks a step is about. */
export type Step = { id: string; title: string; about?: string; tags: string[]; segments: Segment[] };
export type Background = {
  problem: string;
  why: Why[];
  /** What behaves differently, side by side. */
  compare: { what: string; before: string; after: string }[];
  /** Where to slow down. */
  watch: { text: string; step?: string }[];
  /** Asked for and not in the code: nothing to read, so it is said here. */
  missing: string[];
};
export type Skim = Range & { reason: "moved" | "generated" | "binary" | "docs" | "tests" | "wiring"; note?: string; by: "host" | "agent" };
/** What was handed in so far: a large change comes in several submissions. */
export type Draft = { background?: Background; steps: Step[]; skim: Skim[] };
export type Tour = {
  runId: string;
  /** The round it was written at, and whether that round was still under review. */
  codeRunId: string; round: number; at: string; early: boolean;
  ai?: { profile: string; model?: string; effort?: string };
  repos: { space: string; from: string; to: string }[];
  background: Background; steps: Step[]; skim: Skim[];
  /** Changed lines no step and no skim accounts for. */
  missed: Range[]; lines: number; covered: number;
};
