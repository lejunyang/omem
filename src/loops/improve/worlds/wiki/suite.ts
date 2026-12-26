import { dbTurn } from "../../../../core/db.ts";
import type { EvalAI } from "../../evals/config.ts";
import { lineOf, linesMarkdown } from "../results.ts";
import { openSuite, type SuiteBase } from "../suite.ts";
import { spent } from "../timeline.ts";
import { CHANGES, type UpdateCase } from "./changes.ts";
import type { Question } from "./exam.ts";
import type { Point } from "./points.ts";
import { readRun, reportWiki, wikiLines, wikiMarkdown, type RunDirs } from "./report.ts";
import { scoreUpdate, UPDATE_MEASURES, updateFigures, updateQuestions, type CaseResult } from "./update.ts";

type Asked = { spaceId: string; userId: string; /** Who answers the questions, the same one whatever is examined. */ ai: EvalAI; questions: Question[]; points: Point[] };

/** A Wiki from nothing, examined, and the same exam on the materials alone to hold it against. `pages`: write no more than so many. */
export async function runZero(o: SuiteBase & Asked & { pages?: number }) {
  const { spaceId, userId, ai, questions, points } = o, { result, notes, replay, each } = openSuite(o, "wiki", "从头写 Wiki"), [judge] = o.setups;
  const dirs = (await each(o.setups, async (setup, n): Promise<RunDirs> => {
    const zero = await replay("从头写", setup, n, { name: "wiki-zero", params: { spaceId, userId, pages: o.pages } });
    const as = { ...setup, config: judge.config }, exam = zero && await replay("考试", as, n, { name: "wiki-exam", params: { spaceId, reads: "wiki", ai, questions, points, wiki: zero.output.wiki } });
    // What the materials alone are good for does not hang on who wrote.
    const materials = setup === judge ? await replay("只看材料的考试", as, n, { name: "wiki-exam", params: { spaceId, reads: "materials", ai, questions } }) : null;
    return { config: setup.name, zero: zero?.out, exam: exam?.out, materials: materials?.out };
  })).flat();
  const report = reportWiki(dirs.map(readRun));
  result.finish({ lines: wikiLines(report), notes, report, markdown: wikiMarkdown(report) });
  return { id: result.id, dir: result.dir, report, notes };
}

export type UpdateResult = CaseResult & { ms: number; tokens: number };
/** Every change made to the library as it is, each in a copy of its own, and what became of the pages. */
export async function runUpdates(o: SuiteBase & Pick<Asked, "spaceId" | "userId"> & { cases: UpdateCase[] }) {
  const { spaceId, userId, cases } = o, { result, notes, replay, each } = openSuite(o, "update", "更新 Wiki"), [judge] = o.setups;
  const measured = await each(o.setups, async (setup, n) => (await Promise.all(cases.map(async (c): Promise<UpdateResult[]> => dbTurn(async () => {
    const done = await replay(`更新 ${c.id}`, setup, n, { name: "wiki-update", params: { spaceId, userId, materials: c.materials } });
    const told = done && await replay(`判更新 ${c.id}`, { ...setup, config: judge.config }, n, { name: "wiki-points", params: { spaceId, sets: updateQuestions(c, done.output) } });
    return told ? [{ ...scoreUpdate(c, done.output, told.output.sets), ms: done.ms, tokens: spent(done.out) }] : [];
  })))).flat());
  const figures = measured.map(runs => runs.map(updateFigures)), names = o.setups.map(s => s.name);
  const lines = UPDATE_MEASURES.flatMap(m => lineOf(m, figures.map(runs => runs.map(f => f[m.key as keyof typeof f]))) ?? []);
  const all = measured.flat(2), idle = new Set(all.flatMap(r => r.claims.filter(c => c.was && !c.had.length).map(c => c.id))), unsure = all.reduce((n, r) => n + r.unsure, 0);
  if (idle.size) notes.push(`有 ${idle.size} 处改动原来的页面里就没写，没算进去：${[...idle].sort().join("、")}`);
  if (unsure) notes.push(`有 ${unsure} 处评判没说清页面里有没有，按没有算`);
  for (const [i, runs] of measured.entries()) for (const [n, list] of runs.entries()) for (const r of list) if (r.unfinished) notes.push(`“${names[i]}”第 ${n + 1} 次的 ${r.id}：${r.unfinished}`);
  const report = { setups: names, cases: cases.map(({ materials, ...c }) => ({ ...c, materials: materials.map(m => m.title) })), runs: measured };
  result.finish({ lines, notes, report, markdown: updateMarkdown(names, measured, linesMarkdown(names, lines), cases, notes) });
  return { id: result.id, dir: result.dir, report, lines, notes };
}

const line = (text: string) => text.replace(/\s+/g, " ").trim();
function updateMarkdown(names: string[], measured: UpdateResult[][][], tables: string, cases: UpdateCase[], notes: string[]) {
  const what = (r: UpdateResult) => [
    ...r.claims.flatMap(c => [...(c.still.length ? [`旧说法还在 ${c.still.join("、")}：${c.was}`] : []), ...(c.put === "elsewhere" ? [`新说法只写在 ${c.at.join("、")}：${c.now}`] : c.put === "nowhere" ? [`新说法没写：${c.now}`] : [])]),
    ...(r.aside.length ? [`顺手改了 ${r.aside.join("、")}`] : []), ...r.relapsed.map(x => `指正过的又写回来了，在 ${x.pages.join("、")}：${x.wrong}`), ...(r.what === "reworded" ? r.checked.filter(p => p.how === "changed").map(p => `不用改却重写了 ${p.slug}`) : []),
  ].map(line);
  return ["# 更新 Wiki", ...(notes.length ? [notes.map(n => `- ${line(n)}`).join("\n")] : []), tables,
    ...cases.map(c => [`## ${c.id}（${CHANGES[c.what]}）`, `材料：${c.materials.map(m => `《${line(m.title)}》`).join("、")}`, ...c.claims.map(x => `- 原来：${line(x.was ?? "没说过")}\n- 现在：${line(x.now ?? "没有了")}`),
      ...names.map((name, i) => { const seen = measured[i].flatMap((run, n) => run.filter(r => r.id === c.id).flatMap(r => what(r).map(w => `- 第 ${n + 1} 次：${w}`))); return `**${name}**：${seen.length ? `\n\n${seen.join("\n")}` : "没有问题"}`; })].join("\n\n"))].join("\n\n") + "\n";
}
