import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import "../../../../../src/main.ts";
import type { App } from "../../../../../src/core/app.ts";
import { one } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { importText } from "../../../../../src/context/sources/import.ts";
import { remember } from "../../../../../src/context/memory/store.ts";
import { writeSections } from "../../../../../src/context/wiki/outline/sections.ts";
import { writePage } from "../../../../../src/context/wiki/store.ts";
import type { Settings } from "../../../../../src/loops/improve/worlds/host.ts";
import type { Material } from "../../../../../src/loops/improve/worlds/intake.ts";
import { readResult } from "../../../../../src/loops/improve/worlds/results.ts";
import type { UpdateCase } from "../../../../../src/loops/improve/worlds/wiki/changes.ts";
import type { Question } from "../../../../../src/loops/improve/worlds/wiki/exam.ts";
import { runGrowth } from "../../../../../src/loops/improve/worlds/wiki/growth.ts";
import { runUpdates } from "../../../../../src/loops/improve/worlds/wiki/suite.ts";
import { runWorth } from "../../../../../src/loops/improve/worlds/wiki/worth.ts";
import { sqliteOnly, testApp } from "../../../../helpers.ts";

// Every replay is a whole omem of its own; the agent is test/kernel/agent/fake-acp/wiki-world.ts.
vi.setConfig({ testTimeout: 400_000 });
const config: Settings = { agents: { default: "fake", roles: { "eval-judge": "fake" }, profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "wiki-world" } }] } };
const at = "2026-03-02T01:30:00.000Z", RULES = "退款申请签收后 7 天内可以自己提。\n超过 7 天由主管批准。\n";
const base = () => ({ at, evals: mkdtempSync(join(tmpdir(), "omem-evals-")), world: null, setups: [{ name: "现在的设置", config }], runs: 1, parallel: 2, timeoutMs: 180_000 });
const doc = (uri: string, text: string): Material => ({ uri, title: uri, kind: "doc", text });

async function library(fill: (app: App, source: string) => unknown = () => {}) {
  const app = await testApp();
  await createSpace(app, { id: "project", name: "项目 A", kind: "project" });
  await importText(app, "project", { uri: "README.md", text: RULES });
  const source = (await one<{ id: string }>(app.db, "select id from sources"))!.id;
  await writeSections(app, "project", ["cases", "rules", "steps"].map((id, i) => ({ id, name: `栏目 ${id}`, answers: `${id} 怎么查`, collect: "", skip: "", readers: [], when: id, kind: "guide", folder: id, sample: `${id}/first`, order: i, body: "写清退款时限、适用条件和例外。" })), "owner", "测试");
  const page = (slug: string, title: string, body: string) => writePage(app, "project", slug, { meta: { title, kind: "guide", summary: title }, body: `${body}[退款说明](src:${source}#L1-L1)` });
  await page("cases/first", "买家自己退款", "签收后 7 天内可以自己提退款申请。");
  await page("steps/first", "提交申请的步骤", "打开订单，选申请退款，写明原因后提交。");
  await fill(app, source);
  app.db.close();
  return { home: app.home, source };
}

describe.skipIf(sqliteOnly("冻结库是 SQLite 文件")).concurrent("a Wiki that is kept up", () => {
  it("is checked where it cites what changed, gets the pages nominated on the way, and is held against the change", async () => {
    const { home, source } = await library(app => app.db.prepare(`insert into page_corrections(id, space_id, slug, wrong, "right", "by", at, updated_at) values('wc1', 'project', 'cases/first', '主管不用管', '主管要登记', 'owner', '2026-01-01', '2026-01-01')`).run());
    const cases: UpdateCase[] = [{ id: "u1", what: "fact", claims: [{ id: "u1.1", was: "7 天内可以自己退款", now: "10 天内可以自己退款", cites: [`src:${source}#L1-L1`] }],
      materials: [{ ...doc("README.md", RULES.replaceAll("7 天", "10 天")), kind: "note" }, doc("例外.md", "大促期间不能自己退款，由主管登记。")] }];
    const { report, dir } = await runUpdates({ ...base(), home, spaceId: "project", userId: "owner", cases });
    expect(report.runs[0][0]).toMatchObject([{ id: "u1", unfinished: null, checked: [{ slug: "cases/first", how: "changed" }, { slug: "steps/first", how: "confirmed" }], created: ["rules/third"], aside: [],
      claims: [{ had: ["cases/first"], still: [], put: "place", at: ["cases/first"] }], relapsed: [{ wrong: "主管不用管", pages: ["rules/third"] }] }]);
    const result = readResult(join(dir, "..", ".."), report.runs.length ? dir.split(/[\\/]/).at(-1)! : "");
    expect(result).toMatchObject({ kind: "update", error: null, setups: ["现在的设置"], replays: [{ what: "更新 u1", status: "done" }, { what: "判更新 u1", status: "done" }] });
    expect(result.lines.find(l => l.key === "gone")?.setups).toEqual([{ mean: 1, low: 1, high: 1, runs: 1 }]);
    expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("指正过的又写回来了，在 rules/third：主管不用管");
    // 原来的库没动。
    expect(existsSync(join(home, "world.json"))).toBe(false);
  });

  it("grows a week at a time and is written all at once, from the same material and under the same exam", async () => {
    const { home, source } = await library(), questions: Question[] = [{ id: "a1", question: "签收后几天内能自己退款？", answer: "10 天内", cites: [`src:${source}#L1-L1`], from: "asked" }];
    const weeks = [{ at: "2026-03-08T23:59:00.000Z", materials: [doc("README.md", RULES)] }, { at: "2026-03-15T23:59:00.000Z", materials: [doc("README.md", RULES.replaceAll("7 天", "10 天")), doc("例外.md", "大促期间不能自己退款，由主管登记。")] }];
    const { trends, report, notes, dir } = await runGrowth({ ...base(), home, space: { id: "project", name: "项目 A", kind: "project" }, userId: "owner", weeks, ai: { profile: "fake" }, questions, uris: { [source]: "README.md" },
      points: [{ id: "p1", claim: "大促期间由主管登记", cites: [`src:${source}#L2-L2`], want: "must", confirmed: true }] });
    expect(notes).toEqual([]);
    expect(trends).toMatchObject([[{ came: 1, pages: 6, created: 6, rewritten: 0 }, { came: 2, pages: 7, created: 1, moved: expect.any(Number) }]]);
    expect(trends[0][1].rewritten).toBeGreaterThan(0);
    // 一点点长的那份把旧期限改过来了；假 Agent 一次写完时总是写 7 天。
    expect(report.configs.map(c => [c.config, c.figures.asked.mean, c.figures.must.mean])).toEqual([["一次写完", 0, expect.any(Number)], ["一点点长", 1, 1]]);
    expect(readdirSync(dir).filter(f => f.startsWith("work-"))).toEqual([]);
    expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("| 2026-03-15 | 2 | 7 |");
  });

  it("answers the same questions with what was made of the materials and without it", async () => {
    // 记忆里的期限是旧的：带上它，答的就是旧的。
    const { home, source } = await library((app, id) => remember(app, { spaceId: "project", kind: "agreement", content: "签收后 9 天内可以自己退款。", sourceRefs: [`src:${id}#L1-L1`] }));
    const questions: Question[] = [{ id: "a1", question: "签收后几天内能自己退款？", answer: "7 天内", cites: [`src:${source}#L1-L1`], from: "asked", at: "2026-02-20T00:00:00.000Z" }, { id: "n1", question: "退款走哪家银行？", answer: "", cites: [], from: "none" }];
    const { report, lines, notes } = await runWorth({ ...base(), home, spaceId: "project", ai: { profile: "fake" }, questions, conditions: ["wiki", "memories"] });
    const tools = report.runs.map(runs => runs[0]!.answers[0].answer!.split("工具：")[1]);
    expect([/read_page/, /read_source/, /recall/].map(t => tools.map(x => t.test(x)))).toEqual([[true, false], [true, true], [false, true]]);
    expect(lines.find(l => l.key === "asked")?.setups).toHaveLength(2);
    expect(notes).toEqual(["有 1 道真问题是冻结之前问的，之后写的页面里可能已经有它的答案，加了 Wiki 的两列会偏高"]);
  });
});
