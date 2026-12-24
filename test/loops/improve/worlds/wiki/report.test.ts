import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Mark } from "../../../../../src/loops/improve/worlds/wiki/exam.ts";
import { readRun, reportWiki, wikiMarkdown, type RunDirs } from "../../../../../src/loops/improve/worlds/wiki/report.ts";

type Made = { right: number; no?: boolean; facts?: number; stopped?: { step: string; by: string; why: string }; materials?: Mark; status?: string; folder?: string };
const root = mkdtempSync(join(tmpdir(), "omem-wiki-report-"));
let n = 0;
const out = (output: unknown, status = "done") => {
  const dir = join(root, String(++n));
  mkdirSync(join(dir, "products"), { recursive: true });
  writeFileSync(join(dir, "result.json"), JSON.stringify({ status, ...(status !== "done" && { error: "超过 60 秒没有跑完" }), ms: 120_000, output }));
  writeFileSync(join(dir, "products", "usage.json"), JSON.stringify({ roles: { "wiki-writer": { turns: 2, input: 900, output: 100, cached: 0 } } }));
  return dir;
};
/** 十道真问题答对 `right` 道，一道没有答案的说了不知道。 */
function run(config: string, o: Made): RunDirs {
  const answers = (right: number, none: Mark) => [...Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, from: "asked", mark: (i < right ? "right" : "partly") as Mark })), { id: "n1", from: "none", mark: none }]
    .map(({ mark, ...a }) => ({ ...a, answer: "答", opened: [], ms: 1, tokens: { input: 90, output: 10, cached: null }, marked: { mark, why: `判成 ${mark}` } }));
  const pages = [1, 2, 3].map(i => ({ slug: `${o.folder ?? "a"}/${i}`, meta: { title: `第 ${i} 页`, kind: "guide" }, body: "", cites: [{ source: `s${i}`, from: 1, to: 1 }] }));
  const wiki = { spaceId: "project", sections: [], pages }, open = Array.from({ length: o.facts ?? 0 }, () => ({ quote: "三天|到账", kind: "cite", problem: "材料写的是七天", basis: "" }));
  const points = [{ id: "p1", claim: "一", cites: [], want: "must", confirmed: true, pages: ["a/1"], unsure: [] }, { id: "p2", claim: "二", cites: [], want: "no", confirmed: true, pages: o.no ? ["a/2"] : [], unsure: [] }];
  return {
    config, zero: out(o.status ? undefined : { stopped: o.stopped ?? null, pages: [{ slug: "a/1", check: { open: [...open, { quote: "", kind: "style", problem: "太长" }] } }], wiki }, o.status),
    exam: out({ reads: "wiki", answers: answers(o.right, "unknown"), found: [{ id: "a0", picked: ["a/1"], right: ["a/1"] }], points, wiki }),
    ...(o.materials && { materials: out({ reads: "materials", answers: answers(5, o.materials) }) }),
  };
}
const report = (...runs: RunDirs[]) => reportWiki(runs.map(readRun));

it("calls a difference one only when it is larger than what a configuration does from run to run", () => {
  const before = [run("旧", { right: 5 }), run("旧", { right: 7 })];
  const close = report(...before, run("新", { right: 7 }), run("新", { right: 8 }));
  expect(close.configs[0].figures.asked).toEqual({ values: [0.5, 0.7], mean: 0.6, spread: expect.closeTo(0.2) });
  expect(close.compared[0]).toMatchObject({ config: "新", to: "旧", improved: false, figures: { asked: { difference: expect.closeTo(0.15), verdict: "unclear" }, facts: { verdict: "same" } } });
  const far = report(...before, run("新", { right: 9 }), run("新", { right: 10 }));
  expect(far.compared[0]).toMatchObject({ improved: true, figures: { asked: { verdict: "better" } } });
  // 主分涨了，但不该写的写进去了，不算改好。
  const harmed = report(...before, run("新", { right: 9, no: true }), run("新", { right: 10, no: true }));
  expect(harmed.compared[0]).toMatchObject({ improved: false, figures: { unwanted: { difference: 1, verdict: "worse" } } });
  // 各跑一次，看不出差距是不是碰巧。
  expect(report(run("旧", { right: 2 }), run("新", { right: 9 })).compared[0]).toMatchObject({ improved: null, figures: { asked: { verdict: "once" } } });
});

it("says what did not go through, and does not judge by it", () => {
  const runs = [run("旧", { right: 5 }), run("旧", { right: 5 }), run("新", { right: 9, stopped: { step: "write", by: "time", why: "到时间了" } }), run("新", { right: 9, status: "timeout" })];
  const { configs, compared } = report(...runs);
  expect(configs[1].details.map(d => d.unfinished)).toEqual([["从 0 到 1停在 write：到时间了"], ["从 0 到 1没有跑完：超过 60 秒没有跑完"]]);
  expect(compared[0]).toMatchObject({ improved: null, figures: { asked: { verdict: "better" } } });
  // 写到给定的页数停下是照要求停的。
  expect(readRun(run("旧", { right: 5, stopped: { step: "write", by: "pages", why: "写到 5 页的上限" } })).unfinished).toEqual([]);
});

it("puts everything in one Markdown file", () => {
  const result = report(run("旧", { right: 5, facts: 1, materials: "wrong" }), run("旧", { right: 6, folder: "b" }), run("新", { right: 9 }));
  expect(result).toMatchObject({ doubtful: ["n1"], configs: [{ runs: 2, stability: 1, materials: { asked: 0.5, reading: 100 } }, { stability: null }] });
  const text = wikiMarkdown(result);
  expect(text).toContain("| 真问题答对率 | 55.0%（波动 10.0%） | 90.0% | 变好 |");
  expect(text).toContain("| 写完用的 token | 1000（波动 0） | 1000 | 一样 |");
  expect(text).toContain("- 旧：只看原始材料时真问题答对 50.0%，答一题用 100 token；只看 Wiki 时 55.0%、100 token。");
  expect(text).toContain("只看材料的那一方却答了：n1。");
  expect(text).toContain("## 旧 第 1 次\n\n不合规矩的（4）：\n\n- 整个 Wiki：有 0 个栏目，应当是 3 到 6 个");
  expect(text).toContain("留着的事实错误（1）：\n\n- a/1：“三天|到账” 材料写的是七天");
});
