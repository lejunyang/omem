import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import * as distill from "../../../../src/context/wiki/distill.ts";
import { generateWiki } from "../../../../src/context/wiki/generate.ts";
import { startSweep } from "../../../../src/context/wiki/outline/sweep.ts";
import { applyOutlineSet } from "../../../../src/context/wiki/outline/templates.ts";
import { pageExists, writePage } from "../../../../src/context/wiki/store.ts";
import { getGeneration, pageChecks, reportText, settleWikiRun } from "../../../../src/context/wiki/verify.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers as handlers, createRun, getRun, listRuns, ResumeRunAt, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

/** 假的角色：写作交 `BODY`，核对第一轮交 `findings`、之后没有意见，整页判断由 `gate` 决定，都经真实的工具层提交。 */
type Tool = (name: string, args: unknown) => Promise<{ text: string; isError?: boolean }>;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
const calls: runner.RoleRunInput[] = [];
const BODY = "周三和仓库电话沟通了一次，说好周五再看。";
let gate: (tool: Tool, call: runner.RoleRunInput) => Promise<unknown>, planPages: object[] = [], findings: object[] = [];
vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
  const spaces = [...new Set([input.spaceId!, ...(input.spaces ?? []), ...(input.alsoRead ?? [])])];
  const token = issueToolToken({ userId: await runUser(app, input.runId), runId: input.runId, actor: "agent", role: input.role, spaceId: input.spaceId!, spaces, tools: null, agentProfile: "strong", model: "model-x" });
  const tool: Tool = async (name, args) => callTool((await toolContextForToken(app, token))!, name, args as Record<string, unknown>);
  calls.push(input);
  try {
    if (input.role === "wiki-planner") expect(await tool("submit_plan", { pages: planPages })).not.toMatchObject({ isError: true });
    if (input.role === "wiki-writer") {
      const { slug, title, kind } = ((await getRun(app, input.runId!)).input as { brief: { slug: string; title: string; kind: string } }).brief;
      expect(await tool("write_page", { page: slug, title, kind, summary: "怎么处理", body: `${BODY}[退款说明](src:${source}#L1-L2)` })).not.toMatchObject({ isError: true });
    }
    if (input.role === "wiki-checker") expect(await tool("submit_page_check", { findings: findings.splice(0) })).not.toMatchObject({ isError: true });
    if (input.role === "wiki-gate") await gate(tool, input);
  } finally { await revokeToolToken(token); }
  return { text: "写好了", profileId: "fake", agent: "fake", ai: { profile: "fake" } } as never;
});

let app: App, source: string, events: string[] = [];
beforeEach(async () => {
  app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = ["strong", "small"].map(id => agentProfileSchema.parse({ id, transport: "acp", command: process.execPath, model: `model-${id}` }));
  app.config.agents.default = "strong";
  app.config.agents.groups = [{ id: "cheap", name: "省", items: [{ profile: "small" }] }] as never;
  await createSpace(app, { id: "shop", name: "示例商城" });
  source = (await upsertSource(app, { spaceId: "shop", kind: "doc", title: "退款说明", uri: "test:refund", text: "退款申请提交后由渠道处理。\n签收七天内可以自己申请退款。\n" } as never)).id;
  await writePage(app, "shop", "cases/old", { meta: { title: "退款没到账", summary: "多久到账", kind: "guide" }, body: "渠道处理要三个工作日[依据](omem://spaces/shop/sources/文档/退款说明.md#L1)，超过再去查渠道单号。" }, { actor: "user" });
  gate = tool => tool("submit_page_gate", { verdict: "drop", reason: "记的是一次沟通，过后不会再查", quote: "周三和仓库电话沟通了一次" });
  planPages = [];
});
afterEach(async () => { calls.length = 0; events = []; app.db.close(); await new Promise<void>(r => setImmediate(r)); });

const page = (slug: string, title: string, more = {}) => ({ slug, title, kind: "guide", question: `${title}怎么办`, outline: "照模板", entry_points: [], ...more });
const work = async (id: string) => {
  const r = await getRun(app, id);
  await run(app.db, "update runs set status = 'running' where id = ?", id);
  const output = await handlers.get(r.kind)!({ app, run: r, signal: new AbortController().signal, event: (type: string, data: { text?: string }) => { if (type === "status") events.push(data.text!); }, output: () => {} } as never);
  await run(app.db, "update runs set status = 'done', output = ? where id = ?", JSON.stringify({ ...(await getRun(app, id)).output, ...(output as object) }), id);
  await distill.settleWriteRun(app, await getRun(app, id));
  await settleWikiRun(app, await getRun(app, id));
  return getRun(app, id);
};
const queued = async () => (await listRuns(app, { kind: "wiki-write", status: "queued", limit: 100 } as never)).reverse();
/** 自动规划出这几页，写第一页。 */
const planned = async (...pages: object[]) => {
  planPages = pages;
  const plan = await work((await generateWiki(app, { spaceId: "shop", userId: "owner", auto: true }) as { id: string }).id);
  return { plan, write: await work((await queued())[0].id) };
};
const roles = () => calls.map(c => c.role);
const report = async (id: string) => { const g = (await getGeneration(app, id))!; return reportText(g, g.report!); };

describe("新写的页先判该不该单独成页", () => {
  it("判的时候没有空位：回队列等，不当成判不出来放行", async () => {
    gate = async () => { throw new ResumeRunAt(Date.now()); };
    await expect(planned(page("cases/call", "周三的沟通", { who: "值班的人" }))).rejects.toBeInstanceOf(ResumeRunAt);
    expect(pageExists(app, "shop", "cases/call")).toBe(false);
  });

  it("不该有的不核对、不发布，理由进这批汇报；点“还是发布”后核对并发布", async () => {
    await applyOutlineSet(app, "shop", "团队项目", "owner");
    gate = tool => tool("submit_page_gate", { verdict: "drop", reason: "记的是一次沟通，栏目说明里写明不收", quote: "周三和仓库电话沟通了一次" });
    const { plan, write } = await planned(page("cases/call", "周三的沟通", { kind: "case", section: "cases", who: "值班的人" }));
    expect(roles()).toEqual(["wiki-planner", "wiki-writer", "wiki-gate"]);
    const asked = calls.at(-1)!;
    expect(asked).toMatchObject({ profileId: "small", ownAI: true });
    expect(asked.task).toContain("## 栏目说明\n\n### cases「");
    expect(asked.task).toContain("- cases/old「退款没到账」");
    expect(asked.task).toContain(BODY);
    expect(pageExists(app, "shop", "cases/call")).toBe(false);
    expect(write.output).toMatchObject({ published: false, gate: { verdict: "drop" }, draft: { slug: "cases/call" } });
    expect(await queued()).toEqual([]);
    expect(await report(plan.id)).toContain(`没有单独成页的 1 页：\n- [周三的沟通](#/runs/${write.id})：记的是一次沟通，栏目说明里写明不收`);
    expect(await report(plan.id)).not.toContain("没写成");

    calls.length = 0;
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const url = `/api/wiki/shop/drafts/${write.id}/publish`;
      const again = await server.inject({ method: "POST", url });
      expect(again.statusCode).toBe(200);
      expect((await work(again.json().id)).output).toMatchObject({ published: true, check: "passed" });
      expect((await server.inject({ method: "POST", url })).statusCode).toBe(409);
      expect((await server.inject({ method: "POST", url: `/api/wiki/shop/drafts/${plan.id}/publish` })).statusCode).toBe(404);
    } finally { await server.close(); }
    expect(roles()).toEqual(["wiki-checker"]);
    expect(pageExists(app, "shop", "cases/call")).toBe(true);
    expect((await pageChecks(app, "shop", "cases/call"))[0]).toMatchObject({ status: "passed", rounds: 1 });
  });

  it("已有页装得下的，把草稿交给那一页的一次修改", async () => {
    // 判的角色读那一页时引用是编号。
    gate = tool => tool("submit_page_gate", { verdict: "merge", page: "cases/old", reason: "那一页已经在讲多久到账", quote: `渠道处理要三个工作日[依据](src:${source}#L1)，超过再去查` });
    const { plan, write } = await planned(page("cases/slow", "到账很慢"));
    const [revision] = await queued();
    expect(revision).toMatchObject({ parentId: write.id, input: { brief: { slug: "cases/old" } } });
    expect(write.output.gate).toMatchObject({ verdict: "merge", page: "cases/old", mergeRun: revision.id });
    expect(await report(plan.id)).toContain("，并进 [[shop:cases/old|退款没到账]]：那一页已经在讲多久到账");
    calls.length = 0;
    await work(revision.id);
    expect(calls[0].task).toContain(BODY);
    expect(calls[0].task).toContain("那一页已经在讲多久到账");
    // 改旧页不再判。
    expect(roles()).toEqual(["wiki-writer", "wiki-checker"]);
    expect(pageExists(app, "shop", "cases/slow")).toBe(false);
  });

  it("说不出依据的结论退回，没有结论就照常核对发布", async () => {
    const refused: string[] = [];
    gate = async tool => {
      for (const args of [
        { verdict: "drop", reason: "不需要", quote: "这句话哪里都没有" }, { verdict: "drop", reason: "", quote: BODY },
        { verdict: "merge", reason: "重复", quote: BODY }, { verdict: "merge", page: "cases/none", reason: "重复", quote: BODY }, { verdict: "merge", page: "cases/call", reason: "重复", quote: BODY },
      ]) {
        const r = await tool("submit_page_gate", args);
        expect(r.isError).toBe(true);
        refused.push(r.text);
      }
    };
    const { write } = await planned(page("cases/call", "周三的沟通"));
    expect(refused[0]).toContain("交 keep");
    expect(refused[3]).toContain("page 里写并进哪一页");
    expect(write.output).toMatchObject({ published: true, check: "passed" });
    expect(events).toContain("没有判出这一页该不该单独成页，照常核对发布（角色没有交结论）");
  });

  it("角色超时照常核对发布；空间没有提纲也判，只是没有栏目说明", async () => {
    gate = async () => { throw new Error("等了太久没有回应"); };
    const { write } = await planned(page("cases/call", "周三的沟通"));
    expect(calls.find(c => c.role === "wiki-gate")!.task).not.toContain("栏目说明");
    expect(write.output).toMatchObject({ published: true, check: "passed" });
    expect(write.output).not.toHaveProperty("gate");
    expect(events.some(t => t.includes("照常核对发布（等了太久没有回应）"))).toBe(true);
    expect(roles()).toEqual(["wiki-planner", "wiki-writer", "wiki-gate", "wiki-checker"]);
  });

  it("该有的页接着核对发布，只判一次；没有用的段落由核对交回写作者", async () => {
    gate = tool => tool("submit_page_gate", { verdict: "keep", reason: "值班的人会来查" });
    findings = [{ quote: "周三和仓库电话沟通了一次", kind: "offtopic", problem: "去掉也不影响答案", basis: "这页要回答到账慢怎么办" }];
    const { write } = await planned(page("cases/call", "到账很慢"));
    expect(write.output).toMatchObject({ published: true, check: "passed", rounds: 2 });
    expect(roles()).toEqual(["wiki-planner", "wiki-writer", "wiki-gate", "wiki-checker", "wiki-writer", "wiki-checker"]);
    expect(calls[4].task).toContain("[offtopic] “周三和仓库电话沟通了一次”");
    expect(calls[4].task).toContain("- offtopic（对回答这页的问题没有用）：删掉");
  });

  it("人点名要写的、改旧页、样张和目录说明页都不判", async () => {
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const named = await server.inject({ method: "POST", url: "/api/wiki/shop/write", payload: page("cases/named", "点名写的") });
      await work(named.json().id);
      planPages = [page("cases/asked", "说了要写的")];
      await work((await server.inject({ method: "POST", url: "/api/wiki/shop/plan", payload: { focus: "写一页沟通记录" } })).json().id);
    } finally { await server.close(); }
    await work((await queued())[0].id);
    await work((await generateWiki(app, { spaceId: "shop", userId: "owner", pages: ["cases/old"], focus: "补上渠道单号怎么查" }) as { id: string }).id);
    await planned(page("cases/old", "退款没到账"));
    await planned(page("cases/index", "排查案例", { kind: "index" }));
    await work((await createRun(app, { kind: "wiki-write", spaceId: "shop", userId: "owner", title: "样张", input: { brief: page("cases/sample", "样张"), sample: true } })).id);
    expect(roles()).not.toContain("wiki-gate");
    for (const slug of ["cases/named", "cases/asked", "cases/index", "cases/sample"]) expect(pageExists(app, "shop", slug), slug).toBe(true);
  });
});

describe("沉淀写的新页", () => {
  const nominated = async (slug: string) => {
    const from = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop", title: "问退款" });
    const { id } = await distill.nominate(app, { userId: "owner", origin: "run", runId: from.id, space: "shop", kind: "knowledge", conclusion: "退款三个工作日到账" });
    const write = await createRun(app, { kind: "wiki-write", spaceId: "shop", userId: "owner", title: "沉淀", input: { brief: page(slug, "多久到账"), gate: true, distill: [id], readSpaces: ["shop"] } });
    await run(app.db, "update distill_nominations set write_run = ? where id = ?", write.id, id);
    return { write: await work(write.id), row: async () => (await one<{ status: string; note: string; result: string; write_run: string }>(app.db, "select status, note, result, write_run from distill_nominations where id = ?", id))! };
  };

  it("判了不该有的，提名就此结束，不再重写；还是发布之后算写成", async () => {
    const { write, row } = await nominated("cases/days");
    expect(await row()).toMatchObject({ status: "rejected", note: "没有单独成页：记的是一次沟通，过后不会再查" });
    expect(await queued()).toEqual([]);
    const { publishHeld } = await import("../../../../src/context/wiki/outline/gate.ts");
    await work((await publishHeld(app, "shop", write.id, "owner")).id);
    expect(await row()).toMatchObject({ status: "written", result: '["page:shop/cases/days"]' });
  });

  it("并进已有页的，等那次修改发布了才算并进去", async () => {
    gate = tool => tool("submit_page_gate", { verdict: "merge", page: "[[shop:cases/old]]", reason: "那一页在讲多久到账", quote: "渠道处理要三个工作日" });
    const { row } = await nominated("cases/days");
    const [revision] = await queued();
    expect(await row()).toMatchObject({ status: "pending", write_run: revision.id });
    await work(revision.id);
    expect(await row()).toMatchObject({ status: "merged", result: '["page:shop/cases/old"]' });
  });
});

describe("找出不必单独成页的已发布的页", () => {
  const add = (slug: string, title: string, section?: string, kind = "guide") =>
    writePage(app, "shop", slug, { meta: { title, summary: `${title}怎么办`, kind, section }, body: `${title}的处理步骤。` }, { actor: "user", commit: false });
  const batches: string[][] = [];
  /** 每页都交结论：标题里带“重复”的并进旧页，带“漏”的不交。 */
  const judge = async (tool: Tool, call: runner.RoleRunInput) => {
    const pages = [...call.task.split("## 要判的页")[1].matchAll(/^- (\S+?)「(.+?)」/gm)].map(m => ({ slug: m[1], title: m[2] }));
    batches.push(pages.map(p => p.slug));
    for (const { slug, title } of pages) {
      if (title.includes("漏")) continue;
      const r = await tool("submit_page_gate", title.includes("重复") ? { slug, verdict: "merge", page: "cases/old", reason: "和旧页讲的是同一件事", quote: `${title}的处理步骤` } : { slug, verdict: "keep", reason: "有人会来查" });
      expect(r.isError, r.text).toBeFalsy();
    }
  };
  beforeEach(() => { batches.length = 0; gate = judge; });

  it("按栏目分批判，只出清单，页面不改", async () => {
    await applyOutlineSet(app, "shop", "团队项目", "owner");
    await add("cases/a", "退款重复", "cases"); await add("cases/b", "发票", "cases"); await add("rules/a", "几天内能退", "rules"); await add("notes/a", "漏判的一页");
    await add("index", "首页", undefined, "index"); await add("people/lin", "小林", undefined, "person");
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const started = await server.inject({ method: "POST", url: "/api/wiki/shop/gate" });
      expect(started.statusCode).toBe(200);
      expect((await server.inject({ method: "POST", url: "/api/wiki/shop/gate" })).statusCode).toBe(409);
      const r = await work(started.json().id);
      expect(batches).toEqual([["rules/a"], ["cases/a", "cases/b"], ["cases/old"], ["notes/a"]]);
      expect(calls[0].task).toContain("都在栏目「");
      expect(calls[1].task).toContain("## 栏目说明\n\n### cases「");
      expect(calls[0]).toMatchObject({ role: "wiki-gate", profileId: "small" });
      expect(r.output).toMatchObject({ left: 0, items: [{ slug: "cases/a", title: "退款重复", verdict: "merge", page: "cases/old", reason: "和旧页讲的是同一件事" }] });
      expect(r.output.summary).toContain("看了 4 页，其中 1 页可以不单独成页");
      expect(r.output.summary).toContain("另有 1 页这次没有判出来");
    } finally { await server.close(); }
    expect(pageExists(app, "shop", "cases/a")).toBe(true);
    expect(await queued()).toEqual([]);
  });

  it("一次最多看 60 页，说明还剩多少，再来一次接着看，看完一圈从头来", async () => {
    for (let i = 0; i < 64; i++) await add(`cases/p${String(i).padStart(2, "0")}`, `第 ${i} 种情况`);
    const first = await work((await startSweep(app, "shop", "owner")).id);
    expect(Math.max(...batches.map(b => b.length))).toBe(10);
    expect(batches.flat()).toHaveLength(60);
    expect(first.output).toMatchObject({ left: 5, items: [] });
    expect(first.output.summary).toContain("还有 5 页没看");
    batches.length = 0;
    expect((await work((await startSweep(app, "shop", "owner")).id)).output).toMatchObject({ left: 0 });
    expect(batches.flat()).toEqual(["cases/p59", "cases/p60", "cases/p61", "cases/p62", "cases/p63"]);
    batches.length = 0;
    await work((await startSweep(app, "shop", "owner")).id);
    expect(batches.flat()).toHaveLength(60);
  });

  it("一批都没有结论时算失败", async () => {
    gate = async () => { throw new Error("没有可用的 AI"); };
    await expect(work((await startSweep(app, "shop", "owner")).id)).rejects.toThrow("没有可用的 AI");
  });
});
