import { dbTurn } from "../../../../core/db.ts";
import { z } from "zod";
import { isIndex } from "../../../../context/wiki/pages/kind.ts";
import type { Proof } from "./holdout.ts";
import { overlaps, parseCite, type WikiCopy } from "./copy.ts";

/**
 * One question to a Wiki. `asked`: somebody did ask it, and the materials had the answer; `material`: made up from the
 * materials; `none`: the materials do not say, and neither should the one who answers.
 */
export const questionSchema = z.object({
  id: z.string().min(1), question: z.string().min(1), answer: z.string(), cites: z.array(z.string()),
  from: z.enum(["asked", "material", "none"]),
  /** When it was asked. */
  at: z.string().optional(),
  /** 留出题可按 cites 顺序保存逐行原文。 */
  quotes: z.array(z.string()).optional(),
});
export type Question = z.infer<typeof questionSchema>;
/** `conversations`: where the asked ones come from. They hold the answers: a library that is written from or examined must not have them. */
export const examSchema = z.object({ questions: z.array(questionSchema), conversations: z.array(z.string()) });
export type Exam = z.infer<typeof examSchema>;

export type Mark = "right" | "partly" | "wrong" | "unknown";
export type Marked = { mark: Mark; why: string };
/** Marks one answer; null when it could not be told. */
export type Marker = (question: Question, answer: string) => Promise<Marked | null>;

export type Answered = {
  id: string; from: Question["from"];
  /** null: not answered, for the reason given. */
  answer: string | null; error?: string;
  /** What was read for it: page paths, or material ids. */
  opened: string[];
  marked: Marked | null;
  ms: number; tokens: { input: number; output: number; cached: number | null } | null;
  runId?: string;
  /** 留出题的参考原文和读者实际打开的页面依据。 */
  expected?: string[]; proof?: Proof;
};

export type ExamScore = { total: number; right: number; partly: number; wrong: number; unknown: number; /** Not answered or not marked: left out of `rate`. */ unmarked: number; rate: number | null };
/** A question with nothing to find is right when the answer is that it does not know, and only then. */
export const isRight = (a: Answered) => a.marked?.mark === (a.from === "none" ? "unknown" : "right");
export function scoreExam(answers: readonly Answered[]): Record<Question["from"], ExamScore> {
  const score = (from: Question["from"]) => {
    const mine = answers.filter(a => a.from === from), marked = mine.filter(a => a.marked), n = (mark: Mark) => marked.filter(a => a.marked!.mark === mark).length;
    return { total: mine.length, right: marked.filter(isRight).length, partly: n("partly"), wrong: n("wrong"), unknown: n("unknown"), unmarked: mine.length - marked.length, rate: marked.length ? marked.filter(isRight).length / marked.length : null };
  };
  return { asked: score("asked"), material: score("material"), none: score("none") };
}

// ---- Finding the page by the directory alone ------------------------------------------------------

/** The pages one would open for each question, the likeliest first, going by the directory alone; null where there was no answer. */
export type Finder = (questions: Question[]) => Promise<(string[] | null)[]>;
export type Found = { id: string; picked: string[] | null; /** The pages that cite the lines the answer is in. */ right: string[] };

const AT_ONCE = 10, TOP = 3;

export async function findPages(wiki: WikiCopy, questions: readonly Question[], finder: Finder): Promise<Found[]> {
  const asked = questions.filter(q => q.from !== "none").map(q => ({ q, right: rightPages(wiki, q) }));
  // A question no page has the answer to says something about what was written, not about the directory.
  const some = asked.filter(a => a.right.length).map(a => a.q);
  const picked = new Map((await Promise.all(Array.from({ length: Math.ceil(some.length / AT_ONCE) }, async (_, i) => dbTurn(async () => {
    const batch = some.slice(i * AT_ONCE, (i + 1) * AT_ONCE), told = await finder(batch);
    return batch.map((q, k) => [q.id, told[k]] as const);
  })))).flat());
  return asked.map(({ q, right }) => ({ id: q.id, picked: picked.get(q.id) ?? null, right }));
}

const rightPages = (wiki: WikiCopy, q: Question) => {
  const cites = q.cites.map(parseCite).filter(c => c !== null);
  return wiki.pages.filter(p => !isIndex(p.slug, p.meta.kind) && p.cites.some(a => cites.some(b => overlaps(a, b)))).map(p => p.slug);
};

export type FindScore = { total: number; first: number | null; top: number | null; /** No page cites the lines the answer is in. */ nowhere: number; unanswered: number };
export function scoreFind(found: readonly Found[]): FindScore {
  const there = found.filter(f => f.right.length), told = there.filter(f => f.picked);
  const rate = (n: number) => told.length ? told.filter(f => f.picked!.slice(0, n).some(p => f.right.includes(p))).length / told.length : null;
  return { total: found.length, first: rate(1), top: rate(TOP), nowhere: found.length - there.length, unanswered: there.length - told.length };
}
