import type { EvalAI } from "../../evals/config.ts";
import { lineOf, linesMarkdown } from "../results.ts";
import { openSuite, type SuiteBase } from "../suite.ts";
import type { Answered, Question } from "./exam.ts";

const CONTROL = "只看原始材料";
type Trial = { answers: Answered[]; error?: string };
type TrialRow = Answered & { missing?: string };
const measures = {
  grounded: "答对且原文直接支持", correct: "结论答对", found: "实际打开了写有答案的页",
  supported: "引文直接支持回答", abstained: "没有答案时明确说不知道",
};
type Key = keyof typeof measures;
const keys = Object.keys(measures) as Key[];
const labels = { right: "答对", wrong: "答错", partly: "部分答对", unknown: "明确不知道" };
const clean = (text: string) => text.replace(/\s+/g, " ").trim().replaceAll("|", "\\|");
const distinct = (names: string[]) => names.every(n => n.trim()) && new Set(names.map(n => n.trim())).size === names.length;

function checked(q: Question, trial: Trial, review?: string): TrialRow {
  const matches = trial.answers.filter(a => a.id === q.id && a.from === q.from);
  const a = matches.length === 1 ? matches[0] : null;
  const missing = review ?? trial.error ?? a?.error ?? (!a?.answer?.trim() ? "没有回答" : !a.marked ? "没有判卷"
    : q.from !== "none" && !a.proof ? "没有判依据" : undefined);
  return { ...(a ?? { id: q.id, from: q.from, answer: null, marked: null, ms: 0, tokens: null, opened: [] }), missing };
}

function measure(key: Key, rows: TrialRow[], materials: boolean) {
  const eligible = key === "found" && materials ? [] : rows.filter(r => (r.from === "none") === (key === "abstained"));
  const done = eligible.filter(r => !r.missing);
  const passed = done.filter(r => {
    const correct = r.marked?.mark === "right", supported = !!r.proof?.supported.length;
    if (key === "abstained") return r.marked?.mark === "unknown";
    if (key === "found") return !!r.proof?.found.length;
    if (key === "correct") return correct;
    if (key === "supported") return supported;
    return correct && supported;
  }).length;
  return { passed, total: eligible.length, missing: eligible.length - done.length, rate: done.length ? passed / eligible.length : null };
}

/** 所有分母都是事先定好的题数。缺测保留位置，不算答错或拒答，也不拿缺项的两组评优劣。 */
export function holdoutReport(questions: Question[], setups: string[], attempts: Trial[][], review = new Map<string, string>()) {
  for (const trial of attempts.flat()) for (const a of trial.answers) {
    if (a.from === "none" && a.proof?.supported.length) review.set(a.id, "无答案题找到了有据的结论，请复核题目");
  }
  const runs = attempts.map((tries, i) => tries.map(trial => {
    const rows = questions.map(q => checked(q, trial, review.get(q.id)));
    const scores = Object.fromEntries(keys.map(key => [key, measure(key, rows, setups[i] === CONTROL)])) as Record<Key, ReturnType<typeof measure>>;
    return { rows, scores };
  }));
  const lines = keys.flatMap(key => {
    const line = lineOf({ key, label: measures[key], group: key === "abstained" ? "无答案题" : "有答案题", unit: "share", better: "more" },
      runs.map(tries => {
        const rates = tries.map(t => t.scores[key].rate);
        // 每轮同一份卷子。全组缺测才留空，单轮失败也占计划分母。
        return rates.some(v => v !== null) ? rates.map(v => v ?? 0) : rates;
      }));
    if (!line) return [];
    line.compared = line.compared.map((v, i) => runs[0].some((t, n) => t.scores[key].missing || runs[i + 1][n].scores[key].missing) ? null : v);
    return [line];
  });
  return { setups, questions: questions.map(({ quotes: _quotes, ...q }) => q), runs, lines };
}

function markdown(report: ReturnType<typeof holdoutReport>, notes: string[]) {
  const { setups, questions, runs, lines } = report;
  return ["# Wiki 留出题评测",
    "写作全部结束后才答题。首列是对照写法，末列的答题助手只看原始材料。结论与引文分开判，主指标要求两者都通过。",
    "分母含所有预定题。缺测不算通过，不归入答错或拒答。全缺测时没有分数。比较时有缺测的两组不下结论。",
    ...notes.map(n => "- " + clean(n)), linesMarkdown(setups, lines),
    ...runs.flatMap((tries, i) => tries.map(({ rows, scores }, n) => [
      `## ${clean(setups[i])} 第 ${n + 1} 次`,
      keys.filter(k => scores[k].total).map(k => `- ${measures[k]} ${scores[k].passed}/${scores[k].total}，缺测 ${scores[k].missing}`).join("\n"),
      ["| 题目 | 回答 | 判定 | 打开并找到 | 支持回答的出处 | 理由或缺测原因 |", "| --- | --- | --- | --- | --- | --- |",
        ...rows.map((r, j) => {
          const refs = r.proof?.supported.map(e => (e.page ? `${e.page} 第 ${e.paragraph} 段 → ` : "") + e.cite).join("、");
          return "| " + [`${r.id} ${questions[j].question}`, r.answer, r.missing ? "缺测" : labels[r.marked!.mark], r.proof?.found.join("、"), refs,
            [r.missing, r.marked?.why, r.proof?.why].filter(Boolean).join(" / ")].map(x => clean(x || "—")).join(" | ") + " |";
        })].join("\n"),
    ].join("\n\n"))),
  ].filter(Boolean).join("\n\n") + "\n";
}

/** 先写完所有版本。每个写作任务的副本、参数和运行历史都没有这份卷子，互相也不接续。 */
export async function runHoldout(o: SuiteBase & { spaceId: string; userId: string; ai: EvalAI; questions: Question[]; pages?: number }) {
  const { spaceId, userId, ai, questions, pages, setups } = o;
  const names = [...setups.map(s => s.name), CONTROL];
  if (!setups.length || !distinct(names)) throw new Error(`至少给一套写法，名称不能重复或叫“${CONTROL}”`);
  if (!questions.length || !distinct(questions.map(q => q.id)) || questions.some(q => !q.question.trim())) throw new Error("留出题不能为空，题号不能重复");
  if (![o.runs, o.parallel, pages ?? 1].every(v => Number.isSafeInteger(v) && v >= 1)) throw new Error("次数、并行数和页数应为正整数");
  const { result, notes, replay, each } = openSuite(o, "wiki", "Wiki 留出题评测", names);
  const writes = await each(setups, async (setup, n) =>
    (await replay("写 Wiki", setup, n, { name: "wiki-zero", params: { spaceId, userId, pages } }))?.output);
  const seen = new Set(writes.flat().flatMap(w => [
    ...(w?.plan ?? []).map(p => p.question.trim()),
    ...(w?.outline?.sections ?? []).flatMap(s => s.pages.map(p => p.who.trim())),
  ]));
  const review = new Map(questions.filter(q => seen.has(q.question.trim())).map(q => [q.id, "与写作计划里的问题相同，请换一道留出题"]));
  const exam = questions.filter(q => !review.has(q.id));
  const attempts = await each(names.map((name, i) => ({ name, i })), async ({ name, i }, n): Promise<Trial> => {
    const materials = name === CONTROL, w = writes[i]?.[n - 1];
    if (!materials) {
      if (!w) return { answers: [], error: "写作没有完成" };
      if (w.stopped && w.stopped.by !== "pages") return { answers: [], error: w.stopped.why };
      if (!w.wiki.pages.length) return { answers: [], error: "没有写出页面" };
    }
    if (!exam.length) return { answers: [] };
    const r = await replay("留出题", { name, config: setups[0].config }, n, { name: "wiki-exam", params: {
      spaceId, reads: materials ? "materials" : "wiki", ai, questions: exam, holdout: { userId }, ...(w && { wiki: w.wiki }),
    } });
    return r ? { answers: r.output.answers } : { answers: [], error: "答题或判卷没有完成" };
  });
  const report = holdoutReport(questions, names, attempts, review);
  const missing = report.runs.flat().reduce((n, t) => n + t.rows.filter(a => a.missing).length, 0);
  if (missing) notes.push(`有 ${missing} 次作答缺测，见逐题原因，分母保留。`);
  result.finish({ lines: report.lines, notes, report, markdown: markdown(report, notes) });
  return { id: result.id, dir: result.dir, report, notes };
}
