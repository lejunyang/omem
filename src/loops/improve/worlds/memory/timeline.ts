import { seqMap } from "../../../../core/seq.ts";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { createSpace, ensurePersonalSpace, findSpace } from "../../../../core/spaces.ts";
import { NOT_FOUND } from "../../../../context/memory/gaps.ts";
import { levelSql } from "../../../../context/sources/intake/attention.ts";
import { sourceText } from "../../../../context/sources/store.ts";
import { versionAt } from "../../../../context/sources/versions.ts";
import { TIME_CUT_KINDS, visibleLines } from "../../replay-view.ts";
import { runInWorld, type WorldJob } from "../host.ts";
import { asMaterial, type Material } from "../intake.ts";
import type { MemoryChanges } from "../jobs/memory-write.ts";

/**
 * Weeks of material taken in day by day, with an examination at the end of every week (docs/v2/loops/worlds.md
 * 第 8 节). Only what goes in when, and what is asked when, is decided here: each day is a replay of `memory-write`
 * that goes on from the library the day before left, on its own day's clock.
 */
export type Day = { /** When it is taken in: at the end of the day, while it still is that day. */ at: string; materials: Material[] };
export const EXAM_KINDS = { single: "单条事实", multi: "跨几次对话", time: "有先后时间", updated: "中途改过说法", never: "从没提过" } as const;
export type ExamKind = keyof typeof EXAM_KINDS;
export type ExamQuestion = {
  id: string;
  kind: ExamKind;
  question: string;
  /** What is right, and from when on: something that changed has several, oldest first; something never mentioned has none. `has`: what a right answer has in it. */
  answers: { since: string; text: string; has?: string[] }[];
};
export type Mark = "right" | "stale" | "unknown" | "wrong";
/** `at`: the library's own time when it was asked. */
export type Exam = { at: string; answers: { id: string; answer: string; mark: Mark }[] };
/** Whether an answer is right. `expected` is null for something never mentioned; `older` is what was right before. */
export type Marker = (q: ExamQuestion, expected: ExamQuestion["answers"][number] | null, older: ExamQuestion["answers"], answer: string) => Mark | Promise<Mark>;

const DONT_KNOW = new RegExp(`${NOT_FOUND.source}|不知道|不清楚|没有?(提|说|聊|讲)(过|到)|没有记|don't know|no (record|information|mention)|not mentioned`, "i");
/** By the words a right answer has; a question without them is only right when it is given back as it stands. */
export const markByWords: Marker = (_q, expected, older, answer) => {
  const says = (a: ExamQuestion["answers"][number]) => (a.has ?? [a.text]).every(h => answer.toLowerCase().includes(h.toLowerCase()));
  if (expected && says(expected)) return "right";
  if (DONT_KNOW.test(answer)) return expected ? "unknown" : "right";
  return older.some(says) ? "stale" : "wrong";
};

export type Steps = {
  /** Takes in a day and gives back the library as that left it. */
  write(home: string, day: Day): Promise<{ home: string; changes: MemoryChanges }>;
  ask(home: string, at: string, questions: Pick<ExamQuestion, "id" | "question">[]): Promise<{ id: string; answer: string }[]>;
};

const DAY = 86_400_000, HOUR = 3_600_000, MINUTE = 60_000;

/** `every`: days between two examinations; the last one is held at `end`, or an hour after the last day. Each asks everything that could be known by then. */
export async function runTimeline(o: { home: string; days: Day[]; questions: ExamQuestion[]; every?: number; end?: string; mark?: Marker }, steps: Steps) {
  const { days, questions, every = 7, mark = markByWords } = o, start = Date.parse(days[0].at), week = (at: string) => Math.floor((Date.parse(at) - start) / (every * DAY));
  const wrote: ({ at: string } & MemoryChanges)[] = [], exams: Exam[] = [];
  let { home } = o;
  for (const [i, day] of days.entries()) {
    const step = await steps.write(home, day);
    home = step.home;
    wrote.push({ at: day.at, ...step.changes });
    const next = days[i + 1];
    if (next && week(next.at) === week(day.at)) continue;
    // An hour after the week's last day, whether that one brought anything or not.
    const at = next ? new Date(start + ((week(day.at) + 1) * every - 1) * DAY + HOUR).toISOString() : o.end ?? new Date(Date.parse(day.at) + HOUR).toISOString();
    const known = (q: ExamQuestion) => q.answers.filter(a => a.since <= at), asked = questions.filter(q => !q.answers.length || known(q).length);
    const given = new Map((asked.length ? await steps.ask(home, at, asked.map(({ id, question }) => ({ id, question }))) : []).map(a => [a.id, a.answer]));
    exams.push({ at, answers: await Promise.all(asked.map(async q => {
      const answer = given.get(q.id) ?? "", right = known(q);
      return { id: q.id, answer, mark: await mark(q, right.at(-1) ?? null, right.slice(0, -1), answer) };
    })) });
  }
  return { home, wrote, exams };
}

/**
 * Every step in a process of its own, its products where `dir` says (a new directory for each). The library is handed on
 * from one to the next in `work`, and the one before deleted: the last one is left there for the caller.
 */
export function worldSteps(o: { dir(what: "write" | "exam"): string; work: string; spaceId: string } & Pick<WorldJob, "config" | "keys" | "timeoutMs">): Steps {
  const { dir, work, spaceId, ...world } = o;
  let n = 0, last: string | undefined;
  return {
    async write(home, day) {
      const to = dir("write"), keep = join(work, `after-${++n}`);
      const r = await runInWorld({ ...world, home, at: day.at, name: "memory-write", params: { spaceId, materials: day.materials }, out: to, keep });
      if (r.status !== "done") throw new Error(`${day.at.slice(0, 10)} 的材料没有整理完（${to}）：${r.error}`);
      if (last) await rm(last, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
      return { home: last = keep, changes: r.output! };
    },
    async ask(home, at, questions) {
      const to = dir("exam"), r = await runInWorld({ ...world, home, at, name: "memory-answer", params: { spaceId, questions }, out: to });
      if (r.status !== "done") throw new Error(`${at.slice(0, 10)} 的考试没有考完（${to}）：${r.error}`);
      return r.output!.answers;
    },
  };
}

/** A library that knows nothing yet, with the space the material goes into. */
export async function emptyLibrary(home: string, space: Parameters<typeof createSpace>[1]) {
  const app = await App.open(home);
  await ensurePersonalSpace(app);
  if (!await findSpace(app, space.id!)) await createSpace(app, space);
  app.db.close();
  return home;
}

/** Not read by 整理 as something said or written: code is Git's, pictures have no text, and the rest are records of what omem did itself. */
const LEFT_OUT = ["code", "image", "activity", "work"];

/**
 * What came into a space from one moment to another, as days: of a chat the lines said that day, of a document the text
 * it had at the day's end when it changed that day. A version that was not kept (context/sources/versions.ts) is missing.
 */
export async function materialDays(app: App, spaceId: string, from: string, to: string): Promise<Day[]> {
  const start = Date.parse(from), count = Math.ceil((Date.parse(to) - start) / DAY), at = (i: number) => new Date(start + i * DAY).toISOString();
  const days = Array.from({ length: count }, (_, i): Day => ({ at: new Date(start + (i + 1) * DAY - MINUTE).toISOString(), materials: [] }));
  const rows = await all<{ id: string; captured_at: string; updated_at: string }>(app.db, `select s.id, s.captured_at, s.updated_at from sources s where s.space_id = ? and s.deleted_at is null
    and s.updated_at > ? and s.captured_at < ? and s.kind not in (select value from json_each(?)) and coalesce(${levelSql("s")}, 'normal') in ('focus', 'normal') order by s.captured_at, s.id`, spaceId, from, to, JSON.stringify(LEFT_OUT));
  for (const row of rows) {
    const as = await asMaterial(app, row.id), { text } = as;
    if (TIME_CUT_KINDS.has(as.kind)) {
      const lines = text.split("\n"), cut = await seqMap(Array.from({ length: count + 1 }), (_, i) => visibleLines(app, { asOf: at(i) }, row.id, text));
      for (const [i, day] of days.entries()) {
        const said = lines.filter((_, n) => cut[i + 1][n] && !cut[i][n]);
        if (said.length) day.materials.push({ ...as, text: said.join("\n") });
      }
      continue;
    }
    const changes = (await all<{ at: string }>(app.db, "select valid_from at from source_versions where source_id = ?", row.id)).map(v => v.at).concat(row.updated_at);
    for (const [i, day] of days.entries()) {
      if (!changes.some(t => t >= at(i) && t < at(i + 1))) continue;
      const then = await versionAt(app, row.id, new Date(start + (i + 1) * DAY - 1).toISOString());
      if (then) day.materials.push(then === "now" ? as : { ...as, uri: then.uri, title: then.title, meta: then.meta, text: then.text });
    }
  }
  return days.filter(d => d.materials.length);
}

/** Sums over the examinations, so that several measurements can be put together. */
export type ExamScore = { kinds: Partial<Record<ExamKind, Record<Mark, number>>>; /** Right answers of those asked, examination by examination. */ weeks: { at: string; of: number; right: number }[] };

export function scoreExams(questions: ExamQuestion[], exams: Exam[]): ExamScore {
  const kindOf = new Map(questions.map(q => [q.id, q.kind])), score: ExamScore = { kinds: {}, weeks: [] };
  for (const { at, answers } of exams) {
    for (const a of answers) (score.kinds[kindOf.get(a.id)!] ??= { right: 0, stale: 0, unknown: 0, wrong: 0 })[a.mark]++;
    score.weeks.push({ at, of: answers.length, right: answers.filter(a => a.mark === "right").length });
  }
  return score;
}
