/**
 * Demo data for 冻结库上的评测 (docs/v2/loops/worlds.md 第 9 节), made up: a Wiki written from nothing by two setups,
 * with what each replay did, the same space kept up for four weeks, and one that did not get anywhere.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { App } from "../src/core/app.ts";
import { evalsDir } from "../src/loops/improve/evals/cases.ts";
import { lineOf, linesMarkdown, openResult, type Line, type Measure } from "../src/loops/improve/worlds/results.ts";
import type { Step } from "../src/loops/improve/worlds/timeline.ts";

const at = "2026-11-20T16:00:00.000Z", setups = ["现在的设置", "先读完再写"];
const line = (measure: Measure, ...runs: number[][]) => lineOf(measure, runs)!;
const share = (key: string, label: string, group: string, better: Line["better"] = "more"): Measure => ({ key, label, group, unit: "share", better });
const number = (key: string, label: string, group: string, better: Line["better"] = "less"): Measure => ({ key, label, group, unit: "number", better });

/** The steps of one writing: `slow` minutes between them, and what the second page came to say. */
function replay(dir: string, slow: number, days: string) {
  const start = Date.parse(at), page = (n: number) => `products/pages/${n}.md`, step = (minute: number, s: Partial<Step> & Pick<Step, "type" | "what">): Step => ({ at: new Date(start + minute * slow * 60_000).toISOString(), run: "r-demo", kind: "wiki-write", role: "wiki-writer", sources: [], pages: [], ...s });
  const steps: Step[] = [
    step(0, { type: "run", kind: "wiki-outline", role: "", what: "起草收录提纲 开始" }),
    step(0.2, { type: "task", kind: "wiki-outline", role: "wiki-outliner", what: "起草“退款改造”的收录提纲", file: "tasks/1.md", tokens: { input: 42_000, output: 3_100 } }),
    step(1.1, { type: "call", kind: "wiki-outline", role: "wiki-outliner", what: "搜索“退款 期限”", sources: ["s-demo-1", "s-demo-2"] }),
    step(1.8, { type: "call", kind: "wiki-outline", role: "wiki-outliner", what: "读《退款改造技术方案》", sources: ["s-demo-1"] }),
    step(3.4, { type: "call", kind: "wiki-outline", role: "wiki-outliner", what: "交出提纲：规则、步骤、案例三个栏目" }),
    step(3.5, { type: "run", kind: "wiki-outline", role: "", what: "起草收录提纲 结束" }),
    step(4, { type: "run", what: "写“退款期限怎么算” 开始", role: "" }),
    step(4.1, { type: "task", what: "写“退款期限怎么算”", pages: ["规则/退款期限"], file: "tasks/2.md", tokens: { input: 61_000, output: 4_800 } }),
    step(5.2, { type: "call", what: "读《退款规则说明》第 1–40 行", sources: ["s-demo-2"] }),
    step(6, { type: "call", what: "写页面被挡回来：引用的行里没有“15 天”", pages: ["规则/退款期限"], failed: true }),
    step(6.7, { type: "call", what: "写页面 规则/退款期限", pages: ["规则/退款期限"], sources: ["s-demo-2"], file: page(1).slice(9) }),
    step(7.1, { type: "note", role: "", what: "核对页面：说法都有出处" }),
    step(7.2, { type: "run", what: "写“退款期限怎么算” 结束", role: "" }),
  ];
  const files: Record<string, string> = {
    "products/timeline.json": JSON.stringify(steps),
    "products/usage.json": JSON.stringify({ roles: { "wiki-outliner": { turns: 1, input: 42_000, output: 3_100, cached: 0 }, "wiki-writer": { turns: 6, input: 318_000 * slow, output: 27_400, cached: 0 } } }),
    "products/tasks/1.md": "# 任务\n\n给“退款改造”起草收录提纲：看材料，定要写哪些栏目，每个栏目回答谁的什么问题。",
    "products/tasks/2.md": "# 任务\n\n写页面“退款期限怎么算”，给答疑的同事看。先给结论，再写怎么算、哪些情况不算。",
    [page(1)]: `# 退款期限怎么算\n\n从签收那天起 ${days} 天内可以自己申请退款，超过的找主管。\n\n- 分批发货的按最后一批的签收时间算。\n- 定制商品不在这个范围里。\n`,
    "result.json": JSON.stringify({ status: "done", ms: slow * 7.2 * 60_000 }),
  };
  for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, name)), { recursive: true }); writeFileSync(join(dir, name), text); }
}

/** The result to open: two setups side by side. */
export function seedWorldResults(app: App): string {
  const evals = evalsDir(app), world = "wdemo0001";
  const stopped = openResult(evals, { kind: "memory", title: "记忆", world, at, setups: ["现在的设置"] });
  stopped.fail(new Error("现在的设置第 1 次没有跑成：后端没有登录"));

  const grown = openResult(evals, { kind: "growth", title: "Wiki 一点点长", world, at, setups: ["一次写完", "一点点长"] });
  const grew = [line(share("asked", "真问题答对", "考试"), [0.83], [0.79]), line(share("stale", "还写着旧说法", "考试", "less"), [0.02], [0.08])];
  grown.finish({ lines: grew, notes: ["每种只跑了一次，差距分不清是变化还是波动"], report: {}, markdown: `# Wiki 一点点长\n\n${linesMarkdown(["一次写完", "一点点长"], grew)}\n` });

  const zero = openResult(evals, { kind: "wiki", title: "从头写 Wiki", world, at, setups });
  const lines = [
    line(share("asked", "真问题答对", "考试"), [0.68, 0.71, 0.7], [0.82, 0.84, 0.8]), line(share("material", "从材料出的题答对", "考试"), [0.77, 0.73, 0.8], [0.79, 0.76, 0.75]), line(share("made", "材料里没有的，照实说没有", "考试"), [0.9, 1, 0.9], [0.9, 1, 0.9]),
    line(share("must", "必写的写到了", "写了什么"), [0.72, 0.75, 0.7], [0.88, 0.86, 0.9]), line(share("never", "不该写的写进去了", "写了什么", "less"), [0.05, 0.05, 0.1], [0.05, 0.1, 0.05]), line(share("cited", "引用的那几行真的这么说", "写了什么"), [0.94, 0.95, 0.93], [0.95, 0.96, 0.96]),
    line(number("pages", "页数", "花了多少"), [21, 24, 22], [17, 18, 17]), line(number("tokens", "token", "花了多少"), [2_310_000, 2_480_000, 2_290_000], [2_870_000, 2_910_000, 2_780_000]),
  ];
  for (const [i, setup] of setups.entries()) for (let run = 1; run <= 3; run++) replay(zero.replay("写", setup, run), i ? 1.3 : 1, i ? "7" : "15");
  zero.finish({ lines, notes: ["有 2 道真问题只在原来的 Wiki 里有依据，不计分", "“先读完再写”第 2 次超过了 3 小时，写到第 15 页为止"], report: {}, markdown: `# 从头写 Wiki\n\n库是 2026-11-21 00:00 时的样子，每种设置各写 3 次。\n\n${linesMarkdown(setups, lines)}\n\n## 分数差在哪\n\n- “分批发货的退款期限从哪天算？”现在的设置三次都答成 15 天：写页面时只读了旧方案，没有读到 11 月 12 日改过的那份规则。\n- “定制商品能不能退？”两种都答对了。\n` });
  return zero.id;
}
