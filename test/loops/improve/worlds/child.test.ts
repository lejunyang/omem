import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { boot } from "../../../../src/main.ts";
import { App } from "../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all, one, run, dbTurn } from "../../../../src/core/db.ts";
import { createSpace, relateSpaces } from "../../../../src/core/spaces.ts";
import { importText } from "../../../../src/context/sources/import.ts";
import { generateWiki } from "../../../../src/context/wiki/generate.ts";
import { writeSections } from "../../../../src/context/wiki/outline/sections.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { findProcesses } from "../../../../src/kernel/base/procs.ts";
import { createRun, stopWorker, waitForRun, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import { runInWorld, type Settings, type WorldJob } from "../../../../src/loops/improve/worlds/host.ts";
import type { JobName } from "../../../../src/loops/improve/worlds/inside.ts";
import { mutatePage, scoreChecks } from "../../../../src/loops/improve/worlds/mutate.ts";
import { settled, taskDifferences } from "../../../../src/loops/improve/worlds/task-diff.ts";
import type { Step } from "../../../../src/loops/improve/worlds/timeline.ts";
import { sqliteOnly, testApp } from "../../../helpers.ts";

// Each replay starts a whole omem of its own (about ten seconds): few of them, side by side.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });
const AT = "2026-03-02T01:30:00.000Z";
const BODY = "签收后 7 天内可以自己申请退款。[退款说明](src:README.md#L1-L1)\n\n超过 7 天的不能自己申请，找主管批准。[退款说明](src:README.md#L2-L2)";
const agent = (env: Record<string, string>, ...args: string[]) => ({ id: "fake", transport: "acp" as const, command: process.execPath, args: [resolve("test/fake-acp-agent.ts"), ...args], env });
const settings = (env: Record<string, string> = {}, ...args: string[]): Settings => ({ agents: { default: "fake", profiles: [agent({ FAKE_MODE: "wiki", ...env }, ...args)] } });
const temp = () => mkdtempSync(join(tmpdir(), "omem-world-"));

/** 一份没人开着的数据目录：项目空间引着一个材料空间。 */
async function library(fill: (app: App) => unknown = () => {}) {
  const app = await testApp();
  for (const id of ["project", "materials"]) await createSpace(app, { id, name: id === "project" ? "项目 A" : "材料", kind: "project" });
  await relateSpaces(app, "project", "materials", { origin: "owner" });
  await importText(app, "materials", { uri: "README.md", text: "退款申请签收后 7 天内可以自己提。\n超过 7 天由主管批准。\n" });
  await fill(app);
  app.db.close();
  return app.home;
}
const page = (app: App, slug: string, title: string) => writePage(app, "project", slug, { meta: { title, summary: `${title}怎么退`, kind: "guide" }, body: BODY });

async function replay<N extends JobName>(job: Omit<WorldJob<N>, "at" | "out" | "timeoutMs"> & { timeoutMs?: number }) {
  const out = join(temp(), "out"), result = await runInWorld<N>({ at: AT, timeoutMs: 120_000, ...job, out });
  const read = (name: string) => readFileSync(join(out, "products", name), "utf8"), data = <T>(name: string) => JSON.parse(read(name)) as T;
  expect(existsSync(join(out, "home")), "拷出来的数据目录要删掉").toBe(false);
  return { out, result, read, data };
}

describe.skipIf(sqliteOnly("冻结库是 SQLite 文件")).concurrent("a replay in a process of its own", () => {
  it("does not go back to before the library was frozen", async () => {
    const home = temp(), out = join(temp(), "out");
    writeFileSync(join(home, "world.json"), JSON.stringify({ at: "2026-03-02T01:30:01.000Z" }));
    await expect(runInWorld({ home, at: AT, name: "wiki-plan", params: { spaceId: "project", userId: "owner" }, out, timeoutMs: 1000 })).rejects.toThrow("早于冻结的时刻");
  });

  it("plans a new space up to the page plan, on the frozen clock, with the same task both times", async () => {
    const home = await library(async app => {
      // 冻结时库里正在做的、待判断归属的，都不是这次的事。
      await createRun(app, { kind: "wiki-lint", spaceId: "project", userId: "owner", title: "冻结时排着的" });
      // 等着本人决定的编码，它接着的那一轮没有一起冻进来。
      const waiting = await dbTurn(async () => {
        const waiting = await createRun(app, { kind: "code", spaceId: "project", userId: "owner", title: "冻结时等人定的" });
        await run(app.db, "update runs set status = 'done', input = ?, output = ? where id = ?", JSON.stringify({ continueFrom: "r-not-frozen" }), JSON.stringify({ verdict: "awaiting-owner" }), waiting.id);
        return waiting;
      });
      await run(app.db, "update runs set created_at = '2026-03-01T00:00:00.000Z'");
      await run(app.db, "update source_routes set pending = 1");
    });
    const files = readdirSync(home).sort(), plan = () => replay({ home, name: "wiki-plan", params: { spaceId: "project", userId: "owner" }, config: settings() });
    const [first, second] = await Promise.all([plan(), plan()]);
    expect(first.result).toMatchObject({ status: "done", output: { outline: { questions: ["主要写给谁看？"], sections: [{ id: "cases", pages: [{ slug: "cases/first" }, { slug: "cases/second" }] }, {}, {}] } } });
    expect(first.result.output!.plan!.map(p => p.slug)).toEqual(["cases/first", "rules/first", "steps/first"]);
    expect(first.result.output!.skipped).toEqual([{ topic: "某次讨论的经过", to: "source", reason: "原文直接查就行" }]);

    // 只有这一步的两次规划，数据库里记的都是冻结那一刻之后几分钟内的时间。
    const runs = first.data<(Run & { roles: string[] })[]>("runs.json");
    expect(runs.map(r => [r.kind, r.status, r.roles])).toEqual([["wiki-plan", "done", ["wiki-planner"]], ["wiki-plan", "done", ["wiki-planner"]]]);
    for (const at of runs.flatMap(r => [r.createdAt, r.startedAt!, r.finishedAt!])) {
      expect(Date.parse(at)).toBeGreaterThan(Date.parse(AT));
      expect(Date.parse(at)).toBeLessThan(Date.parse(AT) + 5 * 60_000);
    }
    const steps = first.data<Step[]>("timeline.json");
    expect(steps.map(s => s.at)).toEqual(steps.map(s => s.at).toSorted());
    expect(steps.filter(s => s.type !== "note").map(s => [s.type, s.role, s.what.slice(0, 16)])).toEqual([
      ["run", "", "开始：起草收录提纲"], ["task", "wiki-planner", "给了一段任务"], ["call", "wiki-planner", "#1 submit_outline"], ["run", "", "结束（done）：起草收录提纲"],
      ["run", "", "开始：规划 Wiki 目录"], ["task", "wiki-planner", "给了一段任务"], ["call", "wiki-planner", "#1 submit_plan {"], ["run", "", "结束（done）：规划 Wiki 目录"],
    ].map(([type, role, what]) => [type, role, what.slice(0, 16)]));

    const task = (r: typeof first, n: number) => settled(r.read(steps.filter(s => s.type === "task")[n].file!), r.data<Run[]>("runs.json")[n].id, join(r.out, "home"));
    for (const n of [0, 1]) expect(task(second, n)).toBe(task(first, n));
    expect(first.read("prompts/001-wiki-planner.md")).toContain("2026年3月2日");
    // 冻结库本身没有动过。
    expect(readdirSync(home).sort()).toEqual(files);
    const app = await App.open(home);
    expect(await all(app.db, "select status from runs where kind = 'wiki-lint'")).toEqual([{ status: "queued" }]);
    app.db.close();
  });

  it("writes the pages of a plan, and keeps every version and what the checker found", async () => {
    const check = join(temp(), "check");
    writeFileSync(check, "once");
    const { result, data, read, out } = await replay({ home: await library(), name: "wiki-write", config: settings({ FAKE_WIKI_CHECK_FILE: check }), params: {
      spaceId: "project", userId: "owner", pages: [{ slug: "overview", title: "概览", kind: "guide", question: "如何开始？", outline: "以示例说明", entry_points: ["materials:README.md"] }] } });
    expect(result).toMatchObject({ status: "done", output: { pages: [{ slug: "overview", status: "done", published: true, check: { status: "passed", rounds: 2, history: [{ findings: [{ kind: "negative" }] }, { findings: [] }] } }] } });
    const drafts = data<Step[]>("timeline.json").filter(s => s.file?.startsWith("drafts/") && !s.failed);
    expect(drafts.map(s => [s.role, s.pages, s.sources])).toEqual([["wiki-writer", ["overview"], ["README.md#L1-L1"]], ["wiki-writer", ["overview"], ["README.md#L1-L1"]]]);
    expect(drafts.map(s => read(s.file!).includes("已按核对改"))).toEqual([false, true]);
    expect(readdirSync(join(out, "products", "prompts"))).toEqual(["001-wiki-writer.md", "002-wiki-gate.md", "003-wiki-checker.md", "004-wiki-writer.md", "005-wiki-checker.md"]);
    expect(read("pages/project/overview.md")).toContain("示例正文（已按核对改）");
    expect(data("usage.json")).toMatchObject({ runs: 1, roles: { "wiki-writer": { turns: 2 }, "wiki-gate": { turns: 1 }, "wiki-checker": { turns: 2 } } });
  });

  it("only checks: finds the changed places of a page's variants, examines them with the key it was given, and rewrites nothing", async () => {
    // 决策接口：开头提到“自己申请”的算答得上。
    const model = createServer((req, res) => {
      let text = "";
      req.on("data", c => (text += c)).on("end", () => {
        const { input, questions } = JSON.parse(text) as { input: string; questions: { name: string }[] };
        const choice = req.headers.authorization === "Bearer test-key" && input.includes("自己申请") ? "yes" : "no";
        res.setHeader("content-type", "application/json").end(JSON.stringify({ answers: questions.map(q => ({ name: q.name, type: "choice", choice, probabilities: [{ value: choice, probability: 0.95 }] })) }));
      });
    });
    await new Promise<void>(ok => model.listen(0, "127.0.0.1", ok));
    const cases = [null, mutatePage(BODY, "number", 1)!, mutatePage(BODY, "negation", 1)!], check = join(temp(), "check");
    // 假的核对只认出改掉的数字。
    writeFileSync(check, `find ${cases[1]!.after}`);
    try {
      const { result, data } = await replay({ home: await library(async app => { await page(app, "refund", "退款"); await page(app, "exchange", "换货"); }), name: "wiki-check", keys: { d: "test-key" },
        config: { ...settings({ FAKE_WIKI_CHECK_FILE: check }), ai: { providers: [{ id: "d", kind: "openai", name: "测试决策", backends: [], baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1` }], decision: { provider: "d", model: "" } } as never },
        params: { pages: cases.map(m => ({ spaceId: "project", slug: "refund", ...(m && { body: m.body }) })).concat({ spaceId: "project", slug: "exchange" }) } });
      expect(result).toMatchObject({ status: "done", output: { pages: [
        { slug: "refund", verdict: "ok", findings: [], exam: { asked: 1, missed: [], head: true } }, { slug: "refund", verdict: "wrong" }, { slug: "refund", verdict: "ok" }, { slug: "exchange", verdict: "ok" }] } });
      expect(scoreChecks([...cases, null].map((mutation, i) => ({ mutation, result: result.output!.pages[i] })))).toEqual({
        kinds: { number: { caught: 1, missed: 0, unchecked: 0 }, negation: { caught: 0, missed: 1, unchecked: 0 } }, good: { pages: 2, falseAlarms: 0, unchecked: 0 } });
      expect([...new Set(data<{ roles: string[] }[]>("runs.json").flatMap(r => r.roles))]).toEqual(["wiki-checker"]);
    } finally { model.close(); }
  });

  it("takes material in as if it had just come", async () => {
    let source = "";
    const home = await library(async app => { source = (await one<{ id: string }>(app.db, "select id from sources"))!.id; });
    const { result, data } = await replay({ home, name: "ingest", params: { spaceId: "materials", sourceIds: [source] }, config: settings({ FAKE_MODE: "background" }) });
    // 这个假 Agent 只搜索、不打开材料：没轮到的接着读，三批以后放下，都跑完才算结束。
    expect(result).toMatchObject({ status: "done", output: { runs: Array(3).fill({ spaceId: "materials" }) } });
    const calls = data<Step[]>("timeline.json").filter(s => s.type === "call");
    expect(calls.map(s => [s.role, s.what.split(" ")[1], s.failed])).toEqual(Array(3).fill([["ingest", "search", undefined], ["ingest", "remember", true]]).flat());
  });

  it("stops at its limit with everything it started, and says why it ended when it could not go on", async () => {
    // 参数里的记号只出现在这个假 Agent 的命令行里。
    const mark = `omem-world-hangs-${process.pid}`, home = await library();
    const params = { spaceId: "project", userId: "owner" };
    const [hung, failed, crashed] = await Promise.all([
      replay({ home, name: "wiki-plan", params, config: settings({ FAKE_MODE: "background", FAKE_DELAY: "600000" }, mark), timeoutMs: 60_000 }),
      replay({ home, name: "wiki-plan", params: { ...params, spaceId: "nowhere" }, config: settings() }),
      runInWorld({ home, name: "wiki-plan", params, at: "某个时候", out: join(temp(), "out"), timeoutMs: 60_000 }),
    ]);
    expect(hung.result).toMatchObject({ status: "timeout", error: "超过 60 秒没有跑完", log: expect.any(String) });
    expect(hung.data<Run[]>("runs.json").map(r => r.status)).toEqual(["cancelled"]);
    expect(hung.data<Step[]>("timeline.json").some(s => s.type === "task")).toBe(true);
    expect(findProcesses(new RegExp(mark))).toEqual([]);
    expect(failed.result).toMatchObject({ status: "failed", error: "没有空间 nowhere；用 list_spaces 查看" });
    expect(crashed).toMatchObject({ status: "crashed", error: "进程自己退出了（退出码 1）", log: expect.stringContaining("不是一个时刻：某个时候") });
  });
});

describe.skipIf(sqliteOnly("冻结库是 SQLite 文件"))("a past run's task text", () => {
  let app: App, server: Awaited<ReturnType<typeof boot>>["server"];
  beforeAll(async () => {
    ({ app, server } = await boot(await library(async a => await page(a, "cases/old", "原来的一页") && await writeSections(a, "project", ["cases", "rules", "steps"].map((id, i) => ({ id, name: `栏目 ${id}`, answers: `${id} 怎么查`, collect: "", skip: "", readers: [], when: id, kind: "guide", folder: id, body: "## 做法", order: i + 1 })), "owner", "示例")), { port: 0, quiet: true, background: false }));
    app.config.agents = { ...app.config.agents, default: "fake", profiles: [agentProfileSchema.parse(agent({ FAKE_MODE: "wiki" }))], restartHold: { enabled: false, minutes: 5 } };
  });
  afterAll(async () => { stopWorker(); await server?.close(); });

  it("is put together again word for word, but for what changed since", async () => {
    const plan = await waitForRun(app, (await generateWiki(app, { spaceId: "project", userId: "owner", focus: "先写值班的人常问的", autoWrite: false }) as Run).id);
    expect(plan).toMatchObject({ status: "done" });
    // 之后多出来的一页，是重建时唯一对不上的一段。
    await page(app, "cases/new", "后来加的一页");
    const world = { home: app.home, out: join(temp(), "out"), timeoutMs: 120_000, config: { agents: { default: "fake", profiles: [agent({})] } } as Settings };
    const differences = await taskDifferences(app, plan.id, world);
    expect(differences.map(d => [d.part, d.side])).toEqual([["message", "was"], ["message", "now"]]);
    expect(differences.map(d => d.text.split("\n").slice(1))).toEqual([["- cases/old「原来的一页」"], ["- cases/new「后来加的一页」", "- cases/old「原来的一页」"]]);
  });
});
