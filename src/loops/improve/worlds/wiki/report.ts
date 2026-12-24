import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { truncate } from "../../../../core/util.ts";
import { FACT_KINDS } from "../../../../context/wiki/verify.ts";
import type { JobResult } from "../host.ts";
import type { JobOutput } from "../inside.ts";
import type { Line, Verdict } from "../results.ts";
import type { usageOf } from "../timeline.ts";
import { scoreExam, scoreFind } from "./exam.ts";
import { agreement, byMaterial, byPoint, givenGroups, stability } from "./grouping.ts";
import { scorePoints } from "./points.ts";
import { checkShape, type Fault } from "./shape.ts";

/** One run of a configuration, by the `out` directories of its replays: written from nothing, examined, and the same exam on the materials alone. */
export type RunDirs = { config: string; zero?: string; exam?: string; materials?: string };
export type WikiRun = {
  config: string;
  zero?: JobOutput<"wiki-zero"> & { minutes: number; tokens: number };
  exam?: JobOutput<"wiki-exam">; materials?: JobOutput<"wiki-exam">;
  /** What did not go through, or not to the end: the figures of such a run say less than they seem to. */
  unfinished: string[];
};

const PARTS = { zero: "从 0 到 1", exam: "考试", materials: "只看材料的考试" };
export function readRun(dirs: RunDirs): WikiRun {
  const run: WikiRun = { config: dirs.config, unfinished: [] };
  const read = (part: keyof typeof PARTS) => {
    if (!dirs[part]) return null;
    const { status, error, output, ms } = JSON.parse(readFileSync(join(dirs[part], "result.json"), "utf8")) as JobResult;
    if (status !== "done") run.unfinished.push(`${PARTS[part]}没有跑完：${error ?? status}`);
    return output ? { output, ms } : null;
  };
  const zero = read("zero");
  if (zero) {
    const file = join(dirs.zero!, "products", "usage.json"), { roles } = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { roles: ReturnType<typeof usageOf> } : { roles: {} };
    run.zero = { ...zero.output as JobOutput<"wiki-zero">, minutes: zero.ms / 60_000, tokens: Object.values(roles).reduce((sum, r) => sum + (r.input ?? 0) + (r.output ?? 0), 0) };
    // Stopped at the number of pages it was given: as far as it was meant to go.
    if (run.zero.stopped && run.zero.stopped.by !== "pages") run.unfinished.push(`${PARTS.zero}停在 ${run.zero.stopped.step}：${run.zero.stopped.why}`);
  }
  run.exam = read("exam")?.output as WikiRun["exam"];
  run.materials = read("materials")?.output as WikiRun["materials"];
  for (const part of ["exam", "materials"] as const) {
    const left = run[part]?.answers.filter(a => !a.marked).length;
    if (left) run.unfinished.push(`${PARTS[part]}有 ${left} 题没有答或者没有判`);
  }
  return run;
}

const wikiOf = (run: WikiRun) => (run.exam?.reads === "wiki" ? run.exam.wiki : null) ?? run.zero?.wiki ?? null;
const pointsOf = (run: WikiRun) => run.exam?.points?.length ? run.exam.points : null;
const facts = (run: WikiRun) => run.zero?.pages.flatMap(p => (p.check?.open ?? []).filter(f => FACT_KINDS.has(f.kind)).map(f => ({ page: p.slug, ...f }))) ?? null;
const examOf = (run: WikiRun) => run.exam && scoreExam(run.exam.answers);
const meanOf = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
/** What one question cost to answer; null when the backend does not say. */
const perQuestion = (exam: WikiRun["exam"]) => meanOf(exam?.answers.flatMap(a => a.tokens ? [a.tokens.input + a.tokens.output] : []) ?? []);

/** `main` is what a configuration is judged by, `guard` must not get worse, `also` says where it comes from, `cost` stands beside them. */
type Measure = { label: string; group: "main" | "guard" | "also" | "cost"; /** 1: more is better; -1: less is. */ better: 1 | -1; unit?: "%"; of: (run: WikiRun) => number | null | undefined };
const MEASURES = {
  asked: { label: "真问题答对率", group: "main", better: 1, unit: "%", of: r => examOf(r)?.asked.rate },
  facts: { label: "核对完还留着的事实错误", group: "guard", better: -1, of: r => facts(r)?.length },
  wrong: { label: "答错的题", group: "guard", better: -1, of: r => r.exam && r.exam.answers.filter(a => a.marked?.mark === "wrong").length },
  unwanted: { label: "不该写的写了", group: "guard", better: -1, of: r => { const p = pointsOf(r); return p && scorePoints(p).no.written.length; } },
  repeated: { label: "一件事写在几页里", group: "guard", better: -1, of: r => { const p = pointsOf(r); return p && scorePoints(p).repeated.length; } },
  rules: { label: "断链和不合规矩的地方", group: "guard", better: -1, of: r => { const w = wikiOf(r); return w && checkShape(w).length; } },
  must: { label: "必写的写进了", group: "also", better: 1, unit: "%", of: r => { const m = pointsOf(r) && scorePoints(pointsOf(r)!).must; return m && m.total ? m.written / m.total : null; } },
  material: { label: "从材料出的题答对率", group: "also", better: 1, unit: "%", of: r => examOf(r)?.material.rate },
  none: { label: "没有答案的题说了不知道", group: "also", better: 1, unit: "%", of: r => examOf(r)?.none.rate },
  first: { label: "凭目录第一次选对", group: "also", better: 1, unit: "%", of: r => r.exam?.found && scoreFind(r.exam.found).first },
  top: { label: "凭目录前三个里有", group: "also", better: 1, unit: "%", of: r => r.exam?.found && scoreFind(r.exam.found).top },
  grouping: { label: "分组和人定的一致", group: "also", better: 1, unit: "%", of: r => { const p = pointsOf(r); return p && agreement(byPoint(p), givenGroups(p)); } },
  pages: { label: "页数", group: "cost", better: -1, of: r => wikiOf(r)?.pages.length },
  minutes: { label: "写完用的分钟", group: "cost", better: -1, of: r => r.zero?.minutes },
  tokens: { label: "写完用的 token", group: "cost", better: -1, of: r => r.zero?.tokens || null },
  reading: { label: "答一题用的 token", group: "cost", better: -1, of: r => perQuestion(r.exam) },
} satisfies Record<string, Measure>;
type Key = keyof typeof MEASURES;
const KEYS = Object.keys(MEASURES) as Key[];

/** `spread`: from the lowest to the highest of the runs; null with fewer than two. */
export type Figure = { values: number[]; mean: number | null; spread: number | null };
export type WikiReport = {
  configs: {
    config: string; runs: number; figures: Record<Key, Figure>;
    /** How far the runs put the same materials in the same folders. */
    stability: number | null;
    materials: { asked: number | null; reading: number | null };
    details: { unfinished: string[]; faults: Fault[]; facts: { page: string; quote: string; problem: string }[]; missing: string[]; unwanted: string[]; repeated: { id: string; pages: string[] }[]; wrong: { id: string; from: string; why: string }[] }[];
  }[];
  /** Each other configuration against the first. `improved`: the main figure rose by more than chance and nothing it must not harm got worse; null when that cannot be said. */
  compared: { config: string; to: string; figures: Record<Key, { difference: number | null; verdict: Verdict | null }>; improved: boolean | null }[];
  /** Questions meant to have no answer that somebody with the materials did answer: to be looked at before they count. */
  doubtful: string[];
};

const figure = (runs: WikiRun[], { of }: Measure): Figure => {
  const values = runs.map(of).filter(v => v !== null && v !== undefined);
  return { values, mean: meanOf(values), spread: values.length > 1 ? Math.max(...values) - Math.min(...values) : null };
};

/** A difference no larger than what the same configuration does from one run to the next is not one. */
function difference(a: Figure, b: Figure, better: 1 | -1): { difference: number | null; verdict: Verdict | null } {
  if (a.mean === null || b.mean === null) return { difference: null, verdict: null };
  const by = b.mean - a.mean, spread = Math.max(a.spread ?? -1, b.spread ?? -1);
  return { difference: by, verdict: spread < 0 ? "once" : !by && !spread ? "same" : Math.abs(by) <= spread ? "unclear" : by * better > 0 ? "better" : "worse" };
}

export function reportWiki(runs: readonly WikiRun[]): WikiReport {
  const names = [...new Set(runs.map(r => r.config))];
  const configs = names.map(config => {
    const mine = runs.filter(r => r.config === config), known = mine.map(wikiOf).filter(w => w !== null), reference = mine.filter(r => r.materials);
    return {
      config, runs: mine.length, figures: Object.fromEntries(KEYS.map(k => [k, figure(mine, MEASURES[k])])) as Record<Key, Figure>, stability: stability(known.map(byMaterial)),
      materials: { asked: meanOf(reference.map(r => scoreExam(r.materials!.answers).asked.rate).filter(v => v !== null)), reading: meanOf(reference.map(r => perQuestion(r.materials)).filter(v => v !== null)) },
      details: mine.map(r => {
        const wiki = wikiOf(r), points = scorePoints(pointsOf(r) ?? []);
        return {
          unfinished: r.unfinished, faults: wiki ? checkShape(wiki) : [], facts: (facts(r) ?? []).map(({ page, quote, problem }) => ({ page, quote, problem })),
          missing: points.must.missing, unwanted: points.no.written, repeated: points.repeated,
          wrong: (r.exam?.answers ?? []).filter(a => a.marked?.mark === "wrong").map(a => ({ id: a.id, from: a.from, why: a.marked!.why })),
        };
      }),
    };
  });
  const compared = configs.slice(1).map(c => {
    const figures = Object.fromEntries(KEYS.map(k => [k, difference(configs[0].figures[k], c.figures[k], MEASURES[k].better)])) as Record<Key, { difference: number | null; verdict: Verdict | null }>;
    const guards = KEYS.filter(k => MEASURES[k].group === "guard").map(k => figures[k].verdict), main = figures.asked.verdict;
    const unknown = main === null || main === "once" || guards.includes(null) || guards.includes("once") || [configs[0], c].some(x => x.details.some(d => d.unfinished.length));
    return { config: c.config, to: configs[0].config, figures, improved: guards.includes("worse") || main === "worse" ? false : unknown ? null : main === "better" };
  });
  const doubtful = new Set(runs.flatMap(r => r.materials?.answers ?? []).filter(a => a.from === "none" && a.marked?.mark === "wrong").map(a => a.id));
  return { configs, compared, doubtful: [...doubtful].sort() };
}

/** The figures as every evaluation has them (results.ts). */
export const wikiLines = ({ configs, compared }: WikiReport): Line[] => KEYS.map(key => {
  const { label, group, better, unit } = MEASURES[key] as Measure;
  return {
    key, label, group: GROUPS[group], unit: unit === "%" ? "share" as const : "number" as const, better: better > 0 ? "more" as const : "less" as const,
    setups: configs.map(({ figures: { [key]: f } }) => f.mean === null ? null : { mean: f.mean, low: Math.min(...f.values), high: Math.max(...f.values), runs: f.values.length }),
    compared: compared.map(({ figures: { [key]: d } }) => d.verdict && { diff: d.difference!, verdict: d.verdict }),
  };
}).filter(l => l.setups.some(Boolean));

// ---- As Markdown ----------------------------------------------------------------------------------

const VERDICTS: Record<Verdict, string> = { better: "变好", worse: "变差", same: "一样", unclear: "没分出来", once: "没分出来（各只跑了一次）" };
const GROUPS: Record<Measure["group"], string> = { main: "主分", guard: "不许变差的", also: "从哪来的", cost: "另外列出" };
/** Rows of a list that are shown; all of them are in the JSON. */
const SHOWN = 20;

const number = (k: Key, v: number | null) => v === null ? "没有" : (MEASURES[k] as Measure).unit === "%" ? `${(v * 100).toFixed(1)}%` : Number.isInteger(v) ? String(v) : v.toFixed(1);
const cell = (text: string) => text.replace(/\s+/g, " ").replaceAll("|", "\\|");
const table = (head: string[], rows: string[][]) => [head, head.map(() => "---"), ...rows].map(r => `| ${r.map(cell).join(" | ")} |`).join("\n");
const listed = (title: string, rows: string[]) => rows.length ? [`${title}（${rows.length}）：\n\n${rows.slice(0, SHOWN).map(r => `- ${truncate(r.replace(/\s+/g, " "), 200)}`).join("\n")}${rows.length > SHOWN ? `\n- 还有 ${rows.length - SHOWN} 条，见 JSON` : ""}`] : [];

export function wikiMarkdown({ configs, compared, doubtful }: WikiReport): string {
  const shown = (f: Figure, k: Key) => `${number(k, f.mean)}${f.spread === null ? "" : `（波动 ${number(k, f.spread)}）`}`;
  const groups = (Object.keys(GROUPS) as Measure["group"][]).map(g => `## ${GROUPS[g]}\n\n${table(["", ...configs.map(c => `${c.config}（${c.runs} 次）`), ...compared.map(c => `${c.config} 比 ${c.to}`)],
    KEYS.filter(k => MEASURES[k].group === g).map(k => [MEASURES[k].label, ...configs.map(c => shown(c.figures[k], k)), ...compared.map(({ figures: { [k]: d } }) => d.verdict ? VERDICTS[d.verdict] : "没有数")]))}`);
  const verdicts = compared.map(c => `**${c.config} 比 ${c.to}**：${c.improved ? "变好了，主分的涨幅超过波动，没有一项变差。" : c.improved === null ? "还说不了：有的只跑了一次、没有跑完，或者缺数。" : "没有变好。"}`);
  const reference = configs.filter(c => c.materials.asked !== null).map(c => `- ${c.config}：只看原始材料时真问题答对 ${number("asked", c.materials.asked)}，答一题用 ${number("reading", c.materials.reading)} token；只看 Wiki 时 ${number("asked", c.figures.asked.mean)}、${number("reading", c.figures.reading.mean)} token。`);
  const steady = configs.filter(c => c.stability !== null).map(c => `- ${c.config}：几次跑的分组一致程度 ${c.stability!.toFixed(2)}（1 是完全一样，0 是和乱分差不多）。`);
  return [
    "# Wiki 评测", ...verdicts, ...groups,
    ...reference.length ? [`## 参照\n\n${reference.join("\n")}`] : [], ...steady.length ? [`## 分组稳不稳\n\n${steady.join("\n")}`] : [],
    ...doubtful.length ? [`## 要先看一眼的题\n\n这些题按说材料里没有答案，只看材料的那一方却答了：${doubtful.join("、")}。`] : [],
    ...configs.flatMap(c => c.details.map((d, i) => [`## ${c.config} 第 ${i + 1} 次`, ...listed("没跑完的", d.unfinished), ...listed("不合规矩的", d.faults.map(f => `${f.at || "整个 Wiki"}：${f.why}`)),
      ...listed("留着的事实错误", d.facts.map(f => `${f.page}：“${f.quote}” ${f.problem}`)), ...listed("必写没写的", d.missing), ...listed("不该写的写了", d.unwanted),
      ...listed("一件事写在几页里", d.repeated.map(r => `${r.id}：${r.pages.join("、")}`)), ...listed("答错的题", d.wrong.map(w => `${w.id}：${w.why}`))]).filter(d => d.length > 1).map(d => d.join("\n\n"))),
  ].join("\n\n") + "\n";
}
