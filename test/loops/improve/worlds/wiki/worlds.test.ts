import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import "../../../../../src/main.ts";
import type { App } from "../../../../../src/core/app.ts";
import { one } from "../../../../../src/core/db.ts";
import { createSpace, relateSpaces } from "../../../../../src/core/spaces.ts";
import { importText } from "../../../../../src/context/sources/import.ts";
import { runInWorld, type Settings, type WorldJob } from "../../../../../src/loops/improve/worlds/host.ts";
import type { JobName } from "../../../../../src/loops/improve/worlds/inside.ts";
import type { Question } from "../../../../../src/loops/improve/worlds/wiki/exam.ts";
import { copyWiki, placeWiki } from "../../../../../src/loops/improve/worlds/wiki/copy.ts";
import { readRun, reportWiki } from "../../../../../src/loops/improve/worlds/wiki/report.ts";
import { sqliteOnly, testApp } from "../../../../helpers.ts";

// Two replays, each a whole omem of its own: one writes a Wiki from nothing, one is examined on it.
vi.setConfig({ testTimeout: 300_000 });
const settings: Settings = { agents: { default: "fake", roles: { "eval-judge": "fake" }, profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "wiki-world" } }] } };
const replay = async <N extends JobName>(job: Pick<WorldJob<N>, "home" | "name" | "params">) => {
  const out = join(mkdtempSync(join(tmpdir(), "omem-world-")), "out");
  return { out, result: await runInWorld<N>({ at: "2026-03-02T01:30:00.000Z", timeoutMs: 240_000, config: settings, ...job, out }) };
};
async function library(fill: (app: App) => void = () => {}) {
  const app = await testApp();
  for (const id of ["project", "materials"]) await createSpace(app, { id, name: id === "project" ? "项目 A" : "材料", kind: "project" });
  await relateSpaces(app, "project", "materials", { origin: "owner" });
  await importText(app, "materials", { uri: "README.md", text: "退款申请签收后 7 天内可以自己提。\n超过 7 天由主管批准。\n" });
  fill(app);
  const source = (await one<{ id: string }>(app.db, "select id from sources"))!.id;
  app.db.close();
  return { home: app.home, source };
}

describe.skipIf(sqliteOnly("冻结库是 SQLite 文件")).concurrent("a Wiki in a process of its own", () => {
  it("is written from nothing until nothing is waiting, by the way a person would go", async () => {
    const { out, result } = await replay({ home: (await library()).home, name: "wiki-zero", params: { spaceId: "project", userId: "owner", pages: 5 } });
    expect(result).toMatchObject({ status: "done", output: { stopped: { step: "write", by: "pages" }, left: ["steps/second"] } });
    const { outline, plan, pages, wiki } = result.output!;
    // 原始提议留着，样张也在里面。
    expect(outline!.sections.map(s => s.pages.map(p => p.slug))).toEqual([["cases/first", "cases/second"], ["rules/first", "rules/second"], ["steps/first", "steps/second"]]);
    expect(plan!.map(p => p.slug)).toEqual(["cases/second", "rules/second", "steps/second"]);
    expect(pages.flatMap(p => p.error ?? [])).toEqual([]);
    expect(pages.map(p => [p.slug, p.sample, p.status, p.published])).toEqual([["cases/first", true, "done", true], ["rules/first", true, "done", true], ["steps/first", true, "done", true],
      ["cases/second", false, "done", true], ["rules/second", false, "done", true], ["steps/second", false, "cancelled", false]]);
    // 提纲已指定中文栏目名，整理目录时保留它原来的路径和相对页链。
    expect(wiki.pages.map(p => p.slug)).toEqual(["cases/first", "cases/second", "rules/first", "rules/second", "steps/first"]);
    expect(readFileSync(join(out, "products", "pages", "project", "rules", "second.md"), "utf8")).toContain("例外由主管批准，期限见 [first](./first.md)");
    const run = readRun({ config: "现在的", zero: out });
    expect(run.unfinished).toEqual([]);
    expect(reportWiki([run]).configs[0].figures).toMatchObject({ pages: { mean: 5 }, facts: { mean: 0 } });
  });

  it("is examined by one who has nothing else to read, and the materials by one who has no Wiki", async () => {
    const { home, source } = await library(), cite = `src:${source}#L1-L1`;
    const questions: Question[] = [
      { id: "a1", question: "签收后几天内能自己退款？", answer: "7 天内", cites: [cite], from: "asked" },
      { id: "n1", question: "退款走哪家银行？", answer: "", cites: [], from: "none" },
    ];
    // 考的是别处写好的一份，放进一个没有页面的库里。
    const written = await testApp();
    await createSpace(written, { id: "project", name: "项目 A", kind: "project" });
    await placeWiki(written, { spaceId: "project", sections: [], pages: [{ slug: "cases/first", meta: { title: "退款", kind: "guide", summary: "多久能退" }, body: `签收后 7 天内可以自己提退款申请。[退款说明](${cite})`, cites: [] }] }, "owner");
    const wiki = await copyWiki(written, "project"), points = [{ id: "p1", claim: "签收 7 天内可以自己退款", cites: [cite], want: "must" as const, confirmed: true }, { id: "p2", claim: "超过期限由主管批准", cites: [cite], want: "must" as const, confirmed: true }];
    const [own, materials] = await Promise.all([
      replay({ home, name: "wiki-exam", params: { spaceId: "project", reads: "wiki", ai: { profile: "fake" }, questions, wiki, points } }),
      replay({ home, name: "wiki-exam", params: { spaceId: "project", reads: "materials", ai: { profile: "fake" }, questions } }),
    ]);
    expect(own.result).toMatchObject({ status: "done", output: { answers: [{ id: "a1", opened: ["cases/first"], marked: { mark: "right" } }, { id: "n1", marked: { mark: "unknown" } }],
      found: [{ id: "a1", picked: ["cases/first"], right: ["cases/first"] }], points: [{ id: "p1", pages: ["cases/first"] }, { id: "p2", pages: [] }] } });
    expect(own.result.output!.answers[0].answer).toMatch(/工具：list_pages、(omem_call、omem_help、)?read_page、search$/);
    expect(materials.result).toMatchObject({ status: "done", output: { answers: [{ id: "a1", opened: ["README.md"], marked: { mark: "right" } }, { id: "n1", marked: { mark: "unknown" } }] } });
    expect(materials.result.output!.answers[0].answer).toMatch(/工具：list_sources、.*read_source、scan、search、source_outline$/);
    const report = reportWiki([readRun({ config: "现在的", exam: own.out, materials: materials.out })]);
    expect(report.configs[0]).toMatchObject({ figures: { asked: { mean: 1 }, none: { mean: 1 }, must: { mean: 0.5 }, first: { mean: 1 } }, materials: { asked: 1 }, details: [{ unfinished: [], missing: ["p2"] }] });
  });
});
