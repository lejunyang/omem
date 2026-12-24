import type { TokenCounts } from "../../../kernel/agent/types.ts";

/** One thing a run did, in the order it happened (`products/timeline.json`): what an attribution reads first. */
export type Step = {
  at: string;
  run: string;
  /** The kind of run (`runs.json` has the rest of it). */
  kind: string;
  /** Who was at it: the role the last task was given to; empty for what the host did. */
  role: string;
  /** run: it began or ended; task: a role was given something to do; call: a tool; note: what the host said about it. */
  type: "run" | "task" | "call" | "note";
  what: string;
  failed?: true;
  /** Material ids and page paths it touched. */
  sources: string[];
  pages: string[];
  /** The full text, under `products/`: a task's prompt, a version of a page. */
  file?: string;
  /** What the turn cost, on its task. */
  tokens?: TokenCounts;
};

const REF = /\bsrc:([^\s)\]"'`#\\<>，。；、]+(?:#L\d+(?:-L?\d+)?)?)/g;
const PAGE = /\[\[([^\]|#]+)/g;
const found = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map(m => m[1].trim());

/** The materials and pages in a call's arguments and in what came back. */
export function touched(args: unknown, result: string) {
  const given = (args && typeof args === "object" ? args : {}) as Record<string, unknown>, text = `${JSON.stringify(args ?? "")}\n${result}`;
  const named = (...keys: string[]) => keys.flatMap(k => given[k]).filter((v): v is string => typeof v === "string" && !!v);
  return { sources: [...new Set([...named("source", "source_id", "sourceIds", "source_ids").map(s => s.replace(/^src:/, "")), ...found(text, REF)])], pages: [...new Set([...named("page", "slug"), ...found(text, PAGE)])] };
}

export type Turn = { role: string; tokens?: TokenCounts };
/** What each role's turns came to. */
export function usageOf(turns: Turn[]) {
  const by: Record<string, { turns: number } & TokenCounts> = {};
  for (const { role, tokens } of turns) {
    const sum = by[role] ??= { turns: 0, input: 0, output: 0, cached: 0 };
    sum.turns++;
    for (const k of ["input", "output", "cached"] as const) sum[k] = (sum[k] ?? 0) + (tokens?.[k] ?? 0);
  }
  return by;
}
