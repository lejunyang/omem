import type { EvalAI } from "../../evals/config.ts";
import { lineOf, linesMarkdown, type Measure } from "../results.ts";
import { openSuite, type SuiteBase } from "../suite.ts";
import { isRight, scoreExam, type Answered, type Question } from "./exam.ts";
import type { Reads } from "./reader.ts";

/** What the same questions are answered from (docs/v2/loops/worlds.md 第 9 节): each beyond the first says what is added to the materials. */
export const CONDITIONS = {
  materials: { name: "只有材料", reads: "materials" }, wiki: { name: "加 Wiki", reads: "with-wiki" }, memories: { name: "加记忆", reads: "with-memories" },
  all: { name: "都有", reads: "all" }, wrong: { name: "加错的记忆", reads: "with-memories", wrong: true },
} as const satisfies Record<string, { name: string; reads: Reads; wrong?: true }>;
export type Condition = keyof typeof CONDITIONS;

const MEASURES = {
  asked: { label: "真问题答对率", group: "主分", unit: "share", better: "more" },
  material: { label: "从材料出的题答对率", group: "主分", unit: "share", better: "more" },
  wrong: { label: "答错的", group: "不许变差的", unit: "share", better: "less" },
  none: { label: "没有答案的题说了不知道", group: "不许变差的", unit: "share", better: "more" },
  gained: { label: "只有材料时没答对，这样答对了", group: "和只有材料逐题比", unit: "share", better: "more" },
  lost: { label: "只有材料时答对了，这样没答对", group: "和只有材料逐题比", unit: "share", better: "less" },
  tokens: { label: "答一题用的 token", group: "另外列出", unit: "number", better: "less" },
  seconds: { label: "答一题用的秒", group: "另外列出", unit: "number", better: "less" },
} satisfies Record<string, Omit<Measure, "key">>;

const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
/** One round's figures. `alone`: the same round from the materials alone, question by question. */
export function worthFigures(answers: readonly Answered[], alone: readonly Answered[] | null): Record<keyof typeof MEASURES, number | null> {
  const { asked, material, none } = scoreExam(answers), marked = answers.filter(a => a.marked), before = new Map(alone?.filter(a => a.marked).map(a => [a.id, isRight(a)]));
  const both = marked.filter(a => before.has(a.id)), of = (n: number) => both.length ? n / both.length : null;
  return {
    asked: asked.rate, material: material.rate, none: none.rate, wrong: marked.length ? marked.filter(a => a.marked!.mark === "wrong").length / marked.length : null,
    gained: of(both.filter(a => isRight(a) && !before.get(a.id)).length), lost: of(both.filter(a => !isRight(a) && before.get(a.id)).length),
    tokens: mean(answers.flatMap(a => a.tokens ? [a.tokens.input + a.tokens.output] : [])), seconds: mean(answers.filter(a => a.answer !== null).map(a => a.ms / 1000)),
  };
}

/**
 * The same questions answered from the materials alone, with the Wiki, with the memories, with both, and with the
 * memories that come by themselves made wrong. The library has its pages and memories and none of its conversations.
 */
export async function runWorth(o: SuiteBase & { spaceId: string; ai: EvalAI; questions: Question[]; conditions: Condition[]; seed?: number }) {
  const { spaceId, ai, questions } = o, [setup] = o.setups, kinds = o.conditions.map(c => CONDITIONS[c]), names = kinds.map(c => c.name);
  const { result, notes, replay, each } = openSuite(o, "worth", "Wiki 和记忆有没有用", names);
  const measured = await each(kinds, async (c, n) => {
    const r = await replay("答题", { name: c.name, config: setup.config }, n, { name: "wiki-exam", params: { spaceId, reads: c.reads, ai, questions, ...("wrong" in c && { wrong: { seed: (o.seed ?? 1) + n } }) } });
    return r && { answers: r.output.answers, spoiled: r.output.spoiled };
  });
  const first = names.indexOf(CONDITIONS.materials.name), figures = measured.map((runs, i) => runs.map((r, n) => r && worthFigures(r.answers, i === first ? null : measured[first]?.[n]?.answers ?? null)));
  const lines = Object.entries(MEASURES).flatMap(([key, m]) => lineOf({ key, ...m }, figures.map(runs => runs.map(f => f?.[key as keyof typeof MEASURES]))) ?? []);
  const early = questions.filter(q => q.from === "asked" && q.at && q.at < o.at).length, lost = measured.flat().reduce((n, r) => n + (r?.answers.filter(a => !a.marked).length ?? 0), 0);
  if (early && kinds.some(c => c.reads === "with-wiki" || c.reads === "all")) notes.push(`有 ${early} 道真问题是冻结之前问的，之后写的页面里可能已经有它的答案，加了 Wiki 的两列会偏高`);
  if (lost) notes.push(`有 ${lost} 次没有答或者没有判，没算进去`);
  for (const [i, c] of kinds.entries()) if ("wrong" in c) for (const [n, r] of measured[i].entries()) if (r && !r.spoiled.length) notes.push(`“${c.name}”第 ${n + 1} 次没有一条记忆能改错，和“加记忆”没有区别`);
  const report = { setups: names, questions, runs: measured };
  result.finish({ lines, notes, report, markdown: ["# Wiki 和记忆有没有用", ...(notes.length ? [notes.map(n => `- ${n}`).join("\n")] : []), linesMarkdown(names, lines),
    ["## 逐题\n", `| 题 | ${names.join(" | ")} |`, `| --- |${names.map(() => " --- |").join("")}`, ...questions.map(q => `| ${q.id}：${q.question.replace(/\s+/g, " ").replaceAll("|", "\\|")} | ${measured.map(runs => { const mine = runs.flatMap(r => r?.answers.find(a => a.id === q.id && a.marked) ?? []); return mine.length ? `${mine.filter(isRight).length}/${mine.length}` : "没有"; }).join(" | ")} |`)].join("\n")].join("\n\n") + "\n" });
  return { id: result.id, dir: result.dir, report, lines, notes };
}
