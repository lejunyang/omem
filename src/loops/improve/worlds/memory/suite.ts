import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { readConfigDocument } from "../../../../core/config.ts";
import { readKeys } from "../../../../kernel/agent/ai/ai-keys.ts";
import { runInWorld, type Settings, type WorldJob } from "../host.ts";
import { scoreRecall, type RecallCase } from "./recall.ts";
import { renderReport, summarize, type Measured, type Report } from "./report.ts";
import { reviewItems, scoreReview } from "./spoil.ts";
import type { Known } from "./known.ts";
import { emptyLibrary, runTimeline, scoreExams, worldSteps, type Day, type ExamQuestion, type Marker } from "./timeline.ts";
import { scoreWrites, type Same, type WriteCase } from "./writes.ts";

export type Setup = { name: string; config?: Settings };
export type Cases = {
  recall?: RecallCase[];
  write?: WriteCase[];
  /** Good memories; which of them are spoiled, and how, follows from the seed (spoil.ts). */
  review?: { id: string; good: Known[]; seed: number }[];
  /** Goes on from a library that knows nothing. */
  exam?: { id: string; space: Parameters<typeof emptyLibrary>[1]; days: Day[]; questions: ExamQuestion[]; every?: number; end?: string }[];
};
export type SuiteInput = Pick<WorldJob, "home" | "keys" | "timeoutMs"> & {
  /** The library's own time: when it was frozen. */
  at: string;
  /** A new directory. */
  out: string;
  setups: Setup[];
  cases: Cases;
  /** How often each configuration goes through all of it. */
  runs: number;
  /** Replays going at once. */
  parallel: number;
  /** A model's word instead of the rules on whether two texts say the same, or an answer is right. */
  same?: Same; mark?: Marker;
};

/** `n` at a time, in order. */
function gate(n: number) {
  const waiting: (() => void)[] = [];
  let free = n;
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free) free--; else await new Promise<void>(go => waiting.push(go));
    try { return await work(); } finally { const next = waiting.shift(); if (next) next(); else free++; }
  };
}

/**
 * All the questions there are, for every configuration as many times as asked, into `<out>/report.json` (with every
 * answer) and `<out>/report.md`; each replay's products are beside them. What did not go through is named in the
 * report and left out of its figures.
 */
export async function runSuite(o: SuiteInput): Promise<Report> {
  const { home, keys, timeoutMs, at, out, setups, cases, same, mark } = o, slot = gate(o.parallel), notes: string[] = [], details: Record<string, unknown>[] = [];
  mkdirSync(out, { recursive: true });
  const once = async (setup: Setup, s: number, n: number): Promise<Measured> => {
    const started = Date.now(), base = join(out, `${s + 1}-${n + 1}`), world = { home, keys, timeoutMs, config: setup.config }, detail: Record<string, unknown> = { setup: setup.name, run: n + 1 };
    details.push(detail);
    /** Each question in its own replay; one that did not go through is noted and gives nothing. */
    const each = async <T extends { id: string }, R>(what: string, list: T[], work: (x: T, dir: string) => Promise<R>) =>
      (await Promise.all(list.map((x, i) => slot(() => work(x, join(base, `${what}-${i + 1}`)).catch(e => {
        notes.push(`“${setup.name}”第 ${n + 1} 次的 ${what} 题 ${x.id} 没跑完，没算进去：${(e as Error).message}`);
        return null;
      }))))).flatMap((r, i) => r === null ? [] : [{ x: list[i], r }]);
    const done = <T>(r: { status: string; output?: T; error?: string }) => { if (r.status !== "done") throw new Error(r.error); return r.output!; };
    const m: Measured = { ms: 0 };
    if (cases.write?.length) {
      const answers = await each("write", cases.write, async (c, dir) => done(await runInWorld({ ...world, at: c.at, name: "memory-write", params: { spaceId: c.spaceId, materials: c.materials, memories: c.memories }, out: dir })));
      const { score, cases: found } = await scoreWrites(answers.map(({ x, r }) => ({ case: x, changes: r })), same);
      m.write = score;
      detail.write = found.map((d, i) => ({ ...d, written: answers[i].r.written }));
    }
    if (cases.review?.length) {
      const answers = await each("review", cases.review, async (c, dir) => {
        const items = reviewItems(c.good, c.seed);
        return { items, ...done(await runInWorld({ ...world, at, name: "memory-review", params: { memories: items.map(i => i.memory), seed: c.seed }, out: dir })) };
      });
      const { score, faults } = scoreReview(answers.map(a => a.r));
      m.review = score;
      detail.review = { faults, batches: answers.map(({ x, r }) => ({ id: x.id, items: r.items, reviewed: r.reviewed })) };
    }
    if (cases.exam?.length) {
      const answers = await each("exam", cases.exam, async (c, dir) => {
        const start = emptyLibrary(join(dir, "start"), c.space), config = { ...readConfigDocument(home), ...setup.config } as Settings;
        const r = await runTimeline({ ...c, home: start, mark }, worldSteps({ out: dir, spaceId: c.space.id!, config, keys: { ...readKeys(home), ...keys }, timeoutMs }));
        for (const left of [start, r.home]) await rm(left, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
        return r;
      });
      const all = answers.map(({ x, r }) => scoreExams(x.questions, r.exams));
      m.exam = { kinds: {}, weeks: all.flatMap(e => e.weeks) };
      for (const e of all) for (const [kind, marks] of Object.entries(e.kinds)) {
        const sum = m.exam.kinds[kind as keyof typeof e.kinds] ??= { right: 0, stale: 0, unknown: 0, wrong: 0 };
        for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += marks[k];
      }
      detail.exam = answers.map(({ x, r }) => ({ id: x.id, wrote: r.wrote, exams: r.exams }));
    }
    m.ms = Date.now() - started;
    return m;
  };
  const measured = await Promise.all(setups.map(async (setup, s) => {
    const runs = await Promise.all(Array.from({ length: o.runs }, (_, n) => once(setup, s, n)));
    if (!cases.recall?.length) return { name: setup.name, runs };
    // Worked out, not asked for: every time the same, so once will do.
    const r = await slot(() => runInWorld({ home, keys, timeoutMs, config: setup.config, at, name: "memory-recall", params: { cases: cases.recall! }, out: join(out, `${s + 1}-recall`) }));
    if (r.status !== "done") { notes.push(`“${setup.name}”的带入没算出来：${r.error}`); return { name: setup.name, runs }; }
    if (r.output!.unvectored) notes.push(`“${setup.name}”有 ${r.output!.unvectored} 条有效的记忆没有向量，“按消息带上”找不到它们，分数偏低。`);
    details.push({ setup: setup.name, recall: r.output!.cases });
    const recall = scoreRecall(r.output!.cases);
    return { name: setup.name, runs: runs.map(m => ({ ...m, recall })) };
  }));
  const report = summarize(at, measured, notes);
  writeFileSync(join(out, "report.json"), JSON.stringify({ ...report, details }, null, 1));
  writeFileSync(join(out, "report.md"), renderReport(report));
  return report;
}
