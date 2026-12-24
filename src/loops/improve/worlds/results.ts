import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { json, newId } from "../../../core/util.ts";
import { realNow } from "./clock.ts";
import type { JobResult } from "./host.ts";

/**
 * What an evaluation on a frozen library came to: `<evals>/results/<id>/`, in one shape whatever was measured, so that
 * one page shows them all (docs/v2/loops/worlds.md 第 9 节). `summary.json` is that shape, `report.md` the report to
 * read, `report.json` every figure and answer as the measure itself has them, `replays/` the replays' products.
 */
export const RESULT_KINDS = {
  wiki: "从头写 Wiki", update: "更新 Wiki", growth: "Wiki 一点点长", memory: "记忆", retrieval: "检索", worth: "Wiki 和记忆有没有用",
} as const;
export type ResultKind = keyof typeof RESULT_KINDS;

/** `unclear`: no larger than what the same setup differs from one run to the next; `once`: one of the two ran only once, so that is not known. */
export type Verdict = "better" | "worse" | "same" | "unclear" | "once";
export type Line = {
  key: string; label: string; group: string;
  unit: "share" | "number"; better: "more" | "less";
  /** One for each setup, from the lowest to the highest of its runs; null where it was not measured. */
  setups: ({ mean: number; low: number; high: number; runs: number } | null)[];
  /** The second and later setups, each against the first. */
  compared: ({ diff: number; verdict: Verdict } | null)[];
};
/** One replay: which setup's, in which of its runs, and what it did. `dir` is under the result's own. */
export type Replay = { dir: string; what: string; setup: string; run: number };
export type Result = {
  id: string; kind: ResultKind; title: string;
  /** The frozen library's id; null when it was measured on something else. */
  world: string | null;
  /** The library's own time. */
  at: string;
  /** The real time: whoever measures may have set its clock to the library's. */
  startedAt: string; finishedAt: string | null;
  /** Why it did not come to an end. */
  error: string | null;
  setups: string[]; lines: Line[];
  /** What to know before believing the figures. */
  notes: string[];
  replays: Replay[];
};

const root = (evals: string) => join(evals, "results");
function dirOf(evals: string, id: string) {
  if (!/^e[0-9a-z]+$/.test(id)) throw new Error(`评测结果的 id 不对：${id}`);
  return join(root(evals), id);
}

export type OpenResult = ReturnType<typeof openResult>;
/** Begins one. It is on disk from the start: hours later, or after a crash, it still says what there is. */
export function openResult(evals: string, o: Pick<Result, "kind" | "title" | "world" | "at" | "setups">) {
  const result: Result = { id: newId("e"), ...o, startedAt: realNow(), finishedAt: null, error: null, lines: [], notes: [], replays: [] };
  const dir = dirOf(evals, result.id);
  const save = () => {
    writeFileSync(join(dir, "summary.json.part"), JSON.stringify(result, null, 1));
    renameSync(join(dir, "summary.json.part"), join(dir, "summary.json"));
  };
  mkdirSync(dir, { recursive: true });
  save();
  return {
    id: result.id, dir,
    /** Where a replay's products go: the `out` of its `runInWorld`. */
    replay(what: string, setup: string, run: number): string {
      const at = `replays/${String(result.replays.length + 1).padStart(3, "0")}`;
      result.replays.push({ dir: at, what, setup, run });
      save();
      return join(dir, at);
    },
    /** `report`: every figure and answer, for `report.json`; `markdown`: the report to read. */
    finish(end: { lines: Line[]; notes?: string[]; report: unknown; markdown: string }) {
      writeFileSync(join(dir, "report.json"), JSON.stringify(end.report, null, 1));
      writeFileSync(join(dir, "report.md"), end.markdown);
      Object.assign(result, { lines: end.lines, notes: end.notes ?? [], finishedAt: realNow() });
      save();
      return result;
    },
    fail(error: Error) {
      Object.assign(result, { error: error.message, finishedAt: realNow() });
      save();
    },
  };
}

const summary = (dir: string) => existsSync(join(dir, "summary.json")) ? json<Result | null>(readFileSync(join(dir, "summary.json"), "utf8"), null) : null;

/** The newest first. */
export function listResults(evals: string): Result[] {
  if (!existsSync(root(evals))) return [];
  return readdirSync(root(evals)).flatMap(id => summary(join(root(evals), id)) ?? []).sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
}

/** How each replay ended; null while it goes on, or when whatever ran it is gone. */
export function readResult(evals: string, id: string): Omit<Result, "replays"> & { replays: (Replay & { status: JobResult["status"] | null; error?: string; ms: number | null })[] } {
  const dir = dirOf(evals, id), result = summary(dir);
  if (!result) throw new Error(`没有这份评测结果：${id}`);
  return { ...result, replays: result.replays.map(r => {
    const file = join(dir, r.dir, "result.json"), end = existsSync(file) ? json<JobResult | null>(readFileSync(file, "utf8"), null) : null;
    return { ...r, status: end?.status ?? null, ...(end?.error && { error: end.error }), ms: end?.ms ?? null };
  }) };
}

/** A file of a result by its path in there; null when there is none, or the path leads out of it. */
export function resultFile(evals: string, id: string, path: string): string | null {
  const dir = resolve(dirOf(evals, id)), file = resolve(dir, path);
  return file.startsWith(dir + sep) && statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
}
