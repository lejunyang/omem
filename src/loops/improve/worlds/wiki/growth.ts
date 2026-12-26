import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { readConfigDocument } from "../../../../core/config.ts";
import { aliasesOf } from "../../../../context/wiki/pages/storage.ts";
import { readKeys } from "../../../../kernel/agent/ai/ai-keys.ts";
import type { EvalAI } from "../../evals/config.ts";
import type { Settings } from "../host.ts";
import { GROWS, type Material } from "../intake.ts";
import { emptyLibrary, type Day } from "../memory/timeline.ts";
import { lineOf, linesMarkdown, type Measure } from "../results.ts";
import { openSuite, type Replayed, type SuiteBase } from "../suite.ts";
import { spent } from "../timeline.ts";
import { parseCite, type WikiCopy } from "./copy.ts";
import type { Question } from "./exam.ts";
import type { Point } from "./points.ts";
import { reportWiki, wikiLines, wikiMarkdown, type WikiRun } from "./report.ts";
import { checkShape } from "./shape.ts";

const DAY = 86_400_000;
/** What came in on several days as if on the last of them: a document as it was in the end, a chat with all that was said. */
export function together(days: readonly Day[]): Day {
  const by = new Map<string, Material>();
  for (const m of days.flatMap(d => d.materials)) {
    const key = `${m.spaceId ?? ""}\0${m.uri}`, had = by.get(key);
    by.set(key, had && GROWS.has(m.kind) ? { ...m, text: `${had.text}\n${m.text}` } : m);
  }
  return { at: days.at(-1)!.at, materials: [...by.values()] };
}
/** Days put together by the week, counted from the first; a week nothing came in is left out. */
export function weeksOf(days: readonly Day[], every = 7): Day[] {
  const by = new Map<number, Day[]>();
  for (const d of days) { const week = Math.floor((Date.parse(d.at) - Date.parse(days[0].at)) / (every * DAY)); by.set(week, [...by.get(week) ?? [], d]); }
  return [...by.values()].map(together);
}

/** A Wiki at the end of a week. `moved`: paths pages had before and have no more. */
export type Week = { at: string; came: number; pages: number; moved: number; faults: number; created: number; rewritten: number; minutes: number; tokens: number };
const movedIn = ({ pages }: WikiCopy) => pages.reduce((n, p) => n + aliasesOf(p.meta).length, 0);

const NAMES = ["一次写完", "一点点长"] as const;
const MEASURES: Measure[] = [
  { key: "moved", label: "搬动留下的旧路径", group: "从哪来的", unit: "number", better: "less" },
  { key: "minutes", label: "写完用的分钟", group: "另外列出", unit: "number", better: "less" },
  { key: "tokens", label: "写完用的 token", group: "另外列出", unit: "number", better: "less" },
];

export type GrowthInput = Omit<SuiteBase, "at"> & {
  space: Parameters<typeof emptyLibrary>[1]; userId: string;
  /** What came in, by the week (`weeksOf`). */
  weeks: Day[];
  ai: EvalAI; questions: Question[]; points: Point[];
  /** The addresses of the materials the questions and points cite: a library that starts empty gives them other ids. */
  uris: Record<string, string>;
  /** Pages the first go may write. */
  pages?: number;
};

/** The same material a week at a time and all at once, by the first setup, into a library that starts empty; then the same exam for both. */
export async function runGrowth(o: GrowthInput) {
  const { userId, weeks, questions, points } = o, spaceId = o.space.id!, last = weeks.at(-1)!, [setup] = o.setups;
  const { result, notes, replay, each } = openSuite({ ...o, at: last.at }, "growth", "Wiki 一点点长", [...NAMES]);
  const as = (name: string) => ({ name, config: { ...readConfigDocument(o.home), ...setup.config } as Settings }), keys = { ...readKeys(o.home), ...o.keys };
  const trends: Week[][] = [];

  const measured = await each(NAMES, async (name, n): Promise<WikiRun & { moved: number; minutes: number; tokens: number } | null> => {
    const work = mkdtempSync(join(result.dir, "work-")), sources: Record<string, string> = {}, trend: Week[] = [];
    let home = await emptyLibrary(join(work, "start"), o.space), wiki: WikiCopy | null = null;
    /** Goes on from the library the step before left, and drops that one. */
    const step = async (what: string, week: Day, run: (at: { home: string; at: string; keep: string; keys: Record<string, string> }) => Promise<Replayed<"wiki-zero"> | Replayed<"wiki-update"> | null>) => {
      const keep = join(work, `after-${trend.length + 1}`), r = await run({ home, at: week.at, keep, keys });
      if (!r) return false;
      const { output } = r;
      if (output.stopped && output.stopped.by !== "pages") notes.push(`“${name}”第 ${n} 次的“${what}”停在 ${output.stopped.step}：${output.stopped.why}`);
      await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
      home = keep;
      wiki = output.wiki;
      Object.assign(sources, output.sources);
      const before = new Map("before" in output ? output.before.pages.map(p => [p.slug, p.body]) : []);
      trend.push({ at: week.at, came: week.materials.length, pages: wiki.pages.length, moved: movedIn(wiki), faults: checkShape(wiki).length, created: wiki.pages.filter(p => !before.has(p.slug) && !aliasesOf(p.meta).some(a => before.has(a))).length,
        rewritten: wiki.pages.filter(p => before.has(p.slug) && before.get(p.slug) !== p.body).length, minutes: r.ms / 60_000, tokens: spent(r.out) });
      return true;
    };
    try {
      const [first, ...rest] = name === NAMES[0] ? [together(weeks)] : weeks, start = `${name}：从头写`;
      if (!await step(start, first, at => replay(start, as(name), n, { ...at, name: "wiki-zero", params: { spaceId, userId, materials: first.materials, pages: o.pages } }))) return null;
      for (const [i, week] of rest.entries()) {
        const what = `第 ${i + 2} 周`;
        if (!await step(what, week, at => replay(what, as(name), n, { ...at, name: "wiki-update", params: { spaceId, userId, materials: week.materials, organize: true } }))) return null;
      }
      const cites = (list: string[]) => list.flatMap(c => { const at = parseCite(c), id = at && sources[o.uris[at.source] ?? ""]; return id ? [`src:${id}#L${at.from}-L${at.to}`] : []; });
      const exam = await replay(`${name}：考试`, as(name), n, { home, at: last.at, keys, name: "wiki-exam", params: { spaceId, reads: "wiki", ai: o.ai, questions: questions.map(q => ({ ...q, cites: cites(q.cites) })), points: points.map(p => ({ ...p, cites: cites(p.cites) })) } });
      if (name === NAMES[1]) trends.push(trend);
      return exam && { config: name, exam: exam.output, unfinished: [], moved: movedIn(wiki!), minutes: trend.reduce((m, t) => m + t.minutes, 0), tokens: trend.reduce((m, t) => m + t.tokens, 0) };
    } finally { await rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }
  });
  const report = reportWiki(measured.flat().filter(r => r !== null)), own = MEASURES.flatMap(m => lineOf(m, measured.map(runs => runs.map(r => r && (r[m.key as "moved" | "minutes" | "tokens"] || (m.key === "moved" ? 0 : null))))) ?? []);
  // A setup none of whose runs went through is no column in the Wiki report.
  const lines = [...(report.configs.length === NAMES.length ? wikiLines(report) : []), ...own], table = trends.map((t, i) => [`## 一周一周的样子（第 ${i + 1} 次）\n`, "| 到哪天 | 进来的材料 | 页数 | 新建 | 改写 | 旧路径 | 不合规矩 | 分钟 |", "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...t.map(w => `| ${w.at.slice(0, 10)} | ${w.came} | ${w.pages} | ${w.created} | ${w.rewritten} | ${w.moved} | ${w.faults} | ${w.minutes.toFixed(1)} |`)].join("\n"));
  result.finish({ lines, notes, report: { ...report, trends }, markdown: [wikiMarkdown(report).replace("# Wiki 评测", "# Wiki 一点点长"), linesMarkdown(NAMES, own).replaceAll("## ", "## 一点点长："), ...table].join("\n\n") + "\n" });
  return { id: result.id, dir: result.dir, report, trends, lines, notes };
}
