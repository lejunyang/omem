import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/core/app.ts";
import type { RoleName } from "../src/core/config.ts";

/**
 * The fake roles: each run's role and task are kept, and `act` decides which tools it calls (through the
 * real tool layer, under the run's token) before it answers.
 */
type Call = { role: RoleName; runId: string; task: string; addTools?: string[]; denyTools?: string[]; tools?: Set<string>; system?: string; investigationTools?: string[] };
const calls: Call[] = [];
let act: (app: App, call: Call, tool: (name: string, args: unknown) => Promise<string>) => Promise<void> = async () => {};
vi.mock("../src/agents/runner.ts", async (orig) => ({
  ...(await orig<typeof import("../src/agents/runner.ts")>()),
  runRole: vi.fn(async (app: App, input: Call & { spaceId: string; spaces?: string[] | null; alsoRead?: string[] }) => {
    const { callTool, issueToolToken, revokeToolToken, toolContextForToken } = await import("../src/agents/tools.ts");
    const { getRun } = await import("../src/agents/runs.ts");
    const kind = getRun(app, input.runId).kind;
    const prep = kind === "distill" ? (await orig<typeof import("../src/agents/runner.ts")>()).prepareRun(app, {
      ...input, actor: { role: input.role }, scene: { kind, chat: false },
    }) : undefined;
    const spaces = [...new Set([input.spaceId, ...(input.spaces ?? []), ...(input.alsoRead ?? [])])];
    const token = prep?.token ?? issueToolToken({ runId: input.runId, actor: "agent", role: input.role, spaceId: input.spaceId, spaces, tools: null, agentProfile: "strong", model: "model-x" });
    const ctx = toolContextForToken(app, token)!;
    const call = { ...input, tools: prep?.tools, system: prep?.system };
    calls.push(call);
    try { await act(app, call, async (name, args) => (await callTool(ctx, name, args)).text); }
    finally { revokeToolToken(token); }
    return { text: "好了", profileId: "fake", agent: "fake", ai: { profile: "fake" } };
  }),
}));

const { __testHandlers: handlers, createRun, getRun } = await import("../src/agents/runs.ts");
const { all, one, run } = await import("../src/core/db.ts");
const { createSpace } = await import("../src/core/spaces.ts");
const { createUser } = await import("../src/core/users.ts");
const { remember } = await import("../src/memory/store.ts");
const { recordCommand } = await import("../src/evals/tape.ts");
const { writePage } = await import("../src/wiki/store.ts");
const { agentProfileSchema } = await import("../src/core/config.ts");
const { search } = await import("../src/search/search.ts");
const { writeWorkFile, expireWorkFiles, fileWorkRecords, undoWorkRecords, processByDefault } = await import("../src/sources/work.ts");
const { definitionKey, dataActive, findDefinition, listDefinitions } = await import("../src/data/definitions.ts");
const distill = await import("../src/wiki/distill.ts");
const { scheduleOutcomeReview } = await import("../src/agents/outcome-review.ts");
const { sceneWords, toolSections } = await import("../src/agents/instruction-sections.ts");
const { testApp } = await import("./helpers.ts");
const { readFileSync } = await import("node:fs");

const apps: App[] = [];
const HOUR = 3600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
afterEach(() => { act = async () => {}; calls.length = 0; for (const app of apps.splice(0)) app.db.close(); });
const fresh = () => {
  const app = testApp();
  app.baseUrl = "http://127.0.0.1:1";
  apps.push(app);
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "strong", transport: "acp", command: process.execPath, model: "model-x" })];
  app.config.agents.default = "strong";
  Object.assign(app.config.replies.outcome.review, { fromHour: 0, toHour: 24 });
  createSpace(app, { id: "shop", name: "示例商城" });
  return app;
};
const handle = (app: App, kind: string, runId: string) => handlers.get(kind)!({ app, run: getRun(app, runId), signal: new AbortController().signal, event: () => {}, output: () => {} } as never);

/** A task the sweep already judged: its answering runs (in `space`), how it ended, how often corrected. */
function task(app: App, o: { id: string; space?: string; title?: string; corrections?: number; hours?: number; sweepRun?: string; type?: string }) {
  const answer = createRun(app, { kind: "ask", spaceId: o.space ?? "shop", title: o.title ?? "退款申请页 UV" });
  run(app.db, "update runs set status = 'done', created_at = ? where id = ?", ago(o.hours ?? 30), answer.id);
  run(app.db, "update reply_outcomes set at = ?, due_at = ?, label = ?, task_id = ?, swept_at = ?, missing = ? where run_id = ?", ago(o.hours ?? 30), ago((o.hours ?? 30) - 6), o.corrections ? "corrected" : "resolved", o.id, ago(1), o.corrections ? "用错了表" : null, answer.id);
  if (!one(app.db, "select 1 from reply_outcomes where run_id = ?", answer.id))
    run(app.db, "insert into reply_outcomes(run_id, at, due_at, label, task_id, swept_at, missing) values(?,?,?,?,?,?,?)", answer.id, ago(o.hours ?? 30), ago((o.hours ?? 30) - 6), o.corrections ? "corrected" : "resolved", o.id, ago(1), o.corrections ? "用错了表" : null);
  run(app.db, `insert into reply_tasks(id, place, first_at, last_at, title, topics, outcome, rounds, corrections, run_id, created_at, updated_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?)`, o.id, `c:${o.id}`, ago(o.hours ?? 30), ago(o.hours ?? 30), o.title ?? "退款申请页 UV", JSON.stringify([o.type ?? "退款"]), "done", 1, o.corrections ?? 0, o.sweepRun ?? null, ago(1), ago(1));
  return answer.id;
}

describe("沉淀：回扫只提名，写作交给 Wiki 角色", () => {
  it("回扫提名不写正文；只能提名这次交的件；同一件同一种再提替换上一次", async () => {
    const app = fresh();
    const sweep = createRun(app, { kind: "outcome-review", spaceId: "personal", title: "回扫" });
    task(app, { id: "rt1", sweepRun: sweep.id });
    task(app, { id: "rt2" });
    const { callTool, issueToolToken, toolContextForToken } = await import("../src/agents/tools.ts");
    const ctx = toolContextForToken(app, issueToolToken({ runId: sweep.id, actor: "agent", role: "outcome-reviewer", spaceId: "personal", spaces: ["personal", "shop"], tools: null }))!;
    const first = await callTool(ctx, "nominate_distill", { task: "rt1", kind: "case", conclusion: "退款页 UV 要按 user_id 去重，按设备去重会多三成", why: "查了三轮才对" });
    expect(first.text).toContain("待写");
    await callTool(ctx, "nominate_distill", { task: "rt1", kind: "case", conclusion: "退款页 UV 按 user_id 去重；设备去重偏高", why: "查了三轮" });
    expect(await callTool(ctx, "nominate_distill", { task: "rt2", kind: "knowledge", conclusion: "不是这次交的件" })).toMatchObject({ isError: true, text: expect.stringMatching(/不是这次回扫交的/) });
    const rows = all<{ task_id: string; status: string; space_id: string; conclusion: string; refs: string }>(app.db, "select * from distill_nominations");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ task_id: "rt1", status: "pending", space_id: "shop", conclusion: "退款页 UV 按 user_id 去重；设备去重偏高" });
    expect(JSON.parse(rows[0].refs).some((r: string) => r.startsWith("run:"))).toBe(true);
    // Nothing was written: no page, no memory.
    expect(one(app.db, "select count(*) n from page_writes")).toEqual({ n: 0 });
    expect(one(app.db, "select count(*) n from memories")).toEqual({ n: 0 });
    // A role other than the sweep and the item role cannot nominate.
    const other = createRun(app, { kind: "ask", spaceId: "personal", title: "问答" });
    const asker = toolContextForToken(app, issueToolToken({ runId: other.id, actor: "agent", role: "assistant", spaceId: "personal", spaces: ["personal"], tools: null }))!;
    expect(await callTool(asker, "nominate_distill", { task: "rt1", kind: "case", conclusion: "随便提一个试试" })).toMatchObject({ isError: true });
  });

  it("查法要求显式引用本次能读的运行；权限不足或运行不存在时不落库", async () => {
    const app = fresh();
    const sweep = createRun(app, { kind: "outcome-review", spaceId: "personal", title: "回扫" });
    const answer = task(app, { id: "rt1", sweepRun: sweep.id });
    createSpace(app, { id: "other", name: "项目 B" });
    const outside = createRun(app, { kind: "ask", spaceId: "other", title: "另一空间" });
    const { callTool, issueToolToken, toolContextForToken } = await import("../src/agents/tools.ts");
    const ctx = toolContextForToken(app, issueToolToken({ runId: sweep.id, actor: "agent", role: "outcome-reviewer", spaceId: "personal", spaces: ["personal", "shop"], tools: null }))!;
    const nomination = { task: "rt1", kind: "method", conclusion: "退款停在提交页 → 售后后台按订单号查 → 看 status=OPEN" };
    expect(await callTool(ctx, "nominate_distill", nomination)).toMatchObject({ isError: true, text: expect.stringContaining("实际执行查询的 run:<id>") });
    for (const id of ["r-missing", outside.id]) {
      expect(await callTool(ctx, "nominate_distill", { ...nomination, refs: [`run:${id}`] })).toMatchObject({ isError: true, text: expect.stringContaining("运行不存在或本次任务不能读取") });
    }
    expect(one(app.db, "select count(*) n from distill_nominations")).toEqual({ n: 0 });
    expect(await callTool(ctx, "nominate_distill", { ...nomination, refs: [`run:${answer}`], why: "先查了数小时，命令超时" })).toMatchObject({ isError: false, text: expect.stringContaining("待写") });
    const row = one<{ kind: string; why: string; refs: string }>(app.db, "select * from distill_nominations")!;
    expect(row).toMatchObject({ kind: "method", why: "先查了数小时，命令超时" });
    expect(JSON.parse(row.refs)).toEqual([`run:${answer}`]);
    // A method is written as entry points and signals, not the material: a member who cannot read the space,
    // or a personal-space origin, does not send it to the owner.
    createUser(app, { name: "小林", role: "member", spaces: ["other"] } as never);
    expect(await callTool(ctx, "nominate_distill", { ...nomination, refs: [`run:${answer}`] })).toMatchObject({ text: expect.stringContaining("待写") });
    const personal = task(app, { id: "rt-p", space: "personal", sweepRun: sweep.id });
    expect(await callTool(ctx, "nominate_distill", { ...nomination, task: "rt-p", refs: [`run:${personal}`] })).toMatchObject({ text: expect.stringContaining("待写") });
  });

  it("各类提名轮流成批：数据口径再多，也不会占满一天的批次", () => {
    const app = fresh();
    const exp = [0, 1, 2].map((i) => { task(app, { id: `re${i}` }); return distill.nominate(app, { kind: "experience", conclusion: `退款失败先核对售后单的第 ${i + 1} 种情况`, taskId: `re${i}`, origin: "backfill" }).id; });
    for (let i = 0; i < 40; i++) { task(app, { id: `rd${i}` }); distill.nominate(app, { kind: "data", conclusion: `退款表第 ${i + 1} 个字段的口径`, object: `refund_field_${i}`, taskId: `rd${i}`, origin: "backfill" }); }
    run(app.db, "update distill_nominations set created_at = ?", ago(30));
    // The larger group goes first while neither has been written.
    expect(distill.nextBatch(app)!.group).toBe("data");
    const batch = createRun(app, { kind: "distill", spaceId: "shop", title: "沉淀数据口径", input: { ids: [], group: "data" } });
    run(app.db, "update runs set status = 'done' where id = ?", batch.id);
    const next = distill.nextBatch(app)!;
    expect(next.group).toBe("experience");
    expect(next.ids.sort()).toEqual(exp.sort());
  });

  it("查法单独成批，只写技能，结论记录真实的技能名", async () => {
    const app = fresh();
    const method = [0, 1, 2].map(i => {
      const id = task(app, { id: `rt${i}` });
      return distill.nominate(app, { kind: "method", conclusion: `退款失败查售后后台的第 ${i + 1} 个字段`, taskId: `rt${i}`, refs: [`run:${id}`], origin: "backfill" }).id;
    });
    distill.nominate(app, { kind: "case", conclusion: "退款失败的排查过程", taskId: "rt0", origin: "backfill" });
    distill.nominate(app, { kind: "experience", conclusion: "退款需要先核对售后单", taskId: "rt1", origin: "backfill" });
    const [batch] = await distill.scheduleDistill(app);
    expect(batch.input).toMatchObject({ group: "method", ids: expect.arrayContaining(method) });
    expect(batch.input.ids).toHaveLength(3);
    act = async (_app, call, tool) => {
      expect(call.role).toBe("wiki-writer");
      expect([...call.tools!]).toEqual(expect.arrayContaining(["list_skills", "read_skill", "save_skill", "read_run", "settle_nominations"]));
      expect(call.tools!.has("write_page")).toBe(false);
      expect(call.tools!.has("remember")).toBe(false);
      expect(call.system).toContain("## 查法写进技能");
      expect(call.system).not.toContain("## 口径条目");
      expect(await tool("settle_nominations", { items: [{ id: method[0], decision: "written", result: ["skill:missing"] }] })).toContain("已存在的技能");
      const skill = { name: "refund-diagnosis", description: "怎么查退款失败", body: "退款失败时用订单号查售后后台。", change_effect: "下次先查售后单", change_reason: "这条入口已经核实" };
      expect(await tool("save_skill", { ...skill, attach: true })).toContain("不改档案");
      expect(await tool("save_skill", { ...skill, files: { "references/clues.md": "看 status=OPEN" } })).toContain("已保存技能 refund-diagnosis");
      await tool("settle_nominations", { items: [
        { id: method[0], decision: "written", result: ["skill:refund-diagnosis"] },
        { id: method[1], decision: "merged", result: ["skill:refund-diagnosis"] },
        { id: method[2], decision: "rejected", note: "录像里没查到结果" },
      ] });
    };
    expect(await handle(app, "distill", batch.id)).toMatchObject({ written: 1, merged: 1, rejected: 1 });
    const row = (id: string) => one<{ status: string; result: string }>(app.db, "select status, result from distill_nominations where id = ?", id);
    expect(row(method[0])).toEqual({ status: "written", result: '["skill:refund-diagnosis"]' });
    expect(row(method[1])).toEqual({ status: "merged", result: '["skill:refund-diagnosis"]' });
    expect(one(app.db, "select count(*) n from runs where kind = 'wiki-write'")).toEqual({ n: 0 });
    const { insights } = await import("../src/insights/insights.ts");
    const section = insights(app, "owner", { from: ago(24).slice(0, 10), to: ago(-24).slice(0, 10) }).sections.find(s => s.id === "distill")!;
    expect(section.metrics.find(m => m.key === "distill:written:method")?.value).toBe(1);
  });

  it("个人空间或私聊的材料要放进业务空间时留给本人；放进材料的人读不到的空间时留在原空间", () => {
    const app = fresh();
    createSpace(app, { id: "other", name: "别的业务" });
    const sweep = createRun(app, { kind: "outcome-review", spaceId: "personal", title: "回扫" });
    task(app, { id: "rt1", space: "personal", sweepRun: sweep.id });
    const a = distill.nominate(app, { kind: "knowledge", conclusion: "报销单超过 30 天走人工审核", space: "shop", taskId: "rt1", origin: "sweep" });
    expect(a.status).toBe("owner");
    expect(a.note).toContain("留给主人看");
    // A member's task: a space the member cannot read is not where it goes.
    const member = createUser(app, { name: "小王", role: "member", spaces: ["shop"] } as never);
    task(app, { id: "rt2", space: "shop", sweepRun: sweep.id });
    run(app.db, "update reply_tasks set asker = ? where id = 'rt2'", `user:${member.id}`);
    const b = distill.nominate(app, { kind: "knowledge", conclusion: "退款单号在订单详情页右上角", space: "other", taskId: "rt2", origin: "sweep" });
    expect(one(app.db, "select space_id from distill_nominations where id = ?", b.id)).toEqual({ space_id: "shop" });
  });

  it("同一空间同一类的提名攒成一批：页面由 wiki-planner 规划、wiki-write 写，写完提名指向页面", async () => {
    const app = fresh();
    createSpace(app, { id: "logs", name: "示例日志" });
    const evidence = createRun(app, { kind: "ask", spaceId: "logs", title: "核对售后单状态" });
    recordCommand(app, evidence.id, { command: "demo-cli", args: ["logs", "--since", "20m"], code: 0, stdout: "status=OPEN", stderr: "" });
    for (const [i, t] of ["退款失败排查", "退款失败排查", "退款单状态"].entries()) {
      task(app, { id: `rt${i}`, corrections: i === 0 ? 1 : 0, type: t });
      distill.nominate(app, { kind: "case", conclusion: `退款失败的第 ${i + 1} 种原因`, taskId: `rt${i}`, origin: "backfill", space: "shop", refs: [`run:${evidence.id}`] });
    }
    distill.nominate(app, { kind: "experience", conclusion: "查退款先看售后单", taskId: "rt0", origin: "backfill", space: "shop" });
    const [batch] = await distill.scheduleDistill(app);
    expect(batch.kind).toBe("distill");
    expect(batch.input).toMatchObject({ group: "page" });
    expect((batch.input.ids as string[]).length).toBe(3);
    // One at a time.
    expect(await distill.scheduleDistill(app)).toEqual([]);
    const ids = batch.input.ids as string[];
    act = async (_app, call, tool) => {
      if (call.role !== "wiki-planner") return;
      expect(call.addTools).toContain("settle_nominations");
      expect(call.tools!.has("save_skill")).toBe(false);
      expect(call.task).toContain("被纠正过");
      expect(await tool("read_run", { run_id: `run:${evidence.id}`, call: 1 })).toContain("status=OPEN");
      await tool("settle_nominations", { items: [
        { id: ids[0], decision: "page", page: "cases/退款失败" },
        { id: ids[1], decision: "page", page: "cases/退款失败" },
        { id: ids[2], decision: "rejected", note: "只对当时那一单有效" },
      ] });
      await tool("submit_plan", { pages: [{ slug: "cases/退款失败", title: "退款失败", kind: "case", question: "退款失败怎么查", outline: "按原因表", entry_points: [] }] });
    };
    const out = await handle(app, "distill", batch.id) as Record<string, unknown>;
    expect(calls.map((c) => c.role)).toEqual(["wiki-planner"]);
    expect(out).toMatchObject({ rejected: 1, writing: 2 });
    const write = all<{ id: string; kind: string; input: string }>(app.db, "select id, kind, input from runs where kind = 'wiki-write'");
    expect(write).toHaveLength(1);
    expect(JSON.parse(write[0].input)).toMatchObject({ distillEvidence: true, instructions: expect.stringContaining("用 read_run 核对") });
    expect(JSON.parse(write[0].input).distill.sort()).toEqual([ids[0], ids[1]].sort());
    expect(JSON.parse(write[0].input).readSpaces).toContain("logs");
    // The checked write finished: the nominations are written and point at the page.
    writePage(app, "shop", "cases/退款失败", { meta: { title: "退款失败", kind: "case" } as never, body: "正文" }, { runId: write[0].id });
    run(app.db, "update runs set status = 'done', output = ? where id = ?", JSON.stringify({ page: "cases/退款失败" }), write[0].id);
    distill.settleWriteRun(app, getRun(app, write[0].id));
    const done = all<{ status: string; result: string }>(app.db, "select status, result from distill_nominations where id in (?, ?)", ids[0], ids[1]);
    expect(done.map((d) => d.status)).toEqual(["written", "written"]);
    expect(JSON.parse(done[0].result)).toEqual(["page:shop/cases/退款失败"]);
    expect(one<{ note: string }>(app.db, "select note from distill_nominations where id = ?", ids[2])?.note).toBe("只对当时那一单有效");
    // The data page: what was nominated, what came of it, how often the page was read afterwards.
    run(app.db, "insert into page_reads(space_id, slug, day, n) values('shop', 'cases/退款失败', ?, 3)", new Date().toISOString().slice(0, 10));
    const { clearInsightsCache, insights } = await import("../src/insights/insights.ts");
    clearInsightsCache(app);
    const day = (d: number) => new Date(Date.now() + d * 86400_000).toISOString().slice(0, 10);
    const s = insights(app, "owner", { from: day(-1), to: day(1) }).sections.find((x) => x.id === "distill")!;
    const v = (key: string) => s.metrics.find((m) => m.key === key)?.value;
    expect(v("distill:nominated")).toBe(4);
    expect(v("distill:written:case")).toBe(2);
    expect(v("distill:rejected")).toBe(1);
    expect(v("distill:pending")).toBe(1);
    expect(v("distill:uses")).toBe(6);
    // Members see nothing of it.
    clearInsightsCache(app);
    expect(insights(app, "someone", { from: day(-1), to: day(1) }).sections.find((x) => x.id === "distill")?.metrics ?? []).toEqual([]);
  });

  it("经验交给 wiki-writer 记成经验记忆；没给结论的退回再等一次，两次都没有就留给本人", async () => {
    const app = fresh();
    for (const i of [0, 1, 2]) {
      task(app, { id: `rt${i}` });
      distill.nominate(app, { kind: "experience", conclusion: `第 ${i} 条做法`, taskId: `rt${i}`, origin: "backfill", space: "shop" });
    }
    const [batch] = await distill.scheduleDistill(app);
    const ids = batch.input.ids as string[];
    act = async (app, call, tool) => {
      expect(call.role).toBe("wiki-writer");
      expect(call.addTools).toEqual(expect.arrayContaining(["remember", "settle_nominations"]));
      expect(call.tools!.has("save_skill")).toBe(false);
      expect(call.system).not.toContain("## 查法写进技能");
      const m = remember(app, { spaceId: "shop", kind: "experience", content: "查退款先看售后单", runId: call.runId });
      expect(await tool("settle_nominations", { items: [{ id: ids[0], decision: "written", result: ["mem:nope"] }] })).toContain("不在空间");
      await tool("settle_nominations", { items: [{ id: ids[0], decision: "written", result: [`mem:${m.id}`] }, { id: ids[1], decision: "rejected", note: "已经有人记过" }] });
    };
    await handle(app, "distill", batch.id);
    const status = (id: string) => one<{ status: string; tries: number }>(app.db, "select status, tries from distill_nominations where id = ?", id);
    expect(status(ids[0])?.status).toBe("written");
    expect(status(ids[1])?.status).toBe("rejected");
    expect(status(ids[2])).toEqual({ status: "pending", tries: 1 });
    // Second time without a word: the owner's.
    const again = createRun(app, { kind: "distill", spaceId: "shop", title: "再来", input: { ids: [ids[2]], group: "experience" } });
    act = async () => {};
    await handle(app, "distill", again.id);
    expect(status(ids[2])?.status).toBe("owner");
  });

  it("被纠正过的件：当时写的记忆退回记忆复核，说明是回扫；只退一次", async () => {
    const app = fresh();
    const answer = task(app, { id: "rt1", corrections: 1 });
    const m = remember(app, { spaceId: "shop", kind: "fact", content: "退款页 UV 用订单表算", runId: answer });
    run(app.db, "update memories set reviewed_at = ?, created_by = 'agent' where id = ?", ago(2), m.id);
    const sweep = createRun(app, { kind: "outcome-review", spaceId: "personal", title: "回扫" });
    run(app.db, "update reply_tasks set run_id = ? where id = 'rt1'", sweep.id);
    const r = await distill.afterSweep(app, sweep.id);
    expect(r).toMatchObject({ tasks: 1, memories: 1 });
    const row = one<{ reviewed_at: string | null; review_note: string }>(app.db, "select reviewed_at, review_note from memories where id = ?", m.id)!;
    expect(row.reviewed_at).toBeNull();
    expect(row.review_note).toMatch(/^回扫 rt1：.*后来被纠正（用错了表）/);
    expect(one(app.db, "select nominated_at is not null done from reply_tasks where id = 'rt1'")).toEqual({ done: 1 });
    run(app.db, "update memories set reviewed_at = ? where id = ?", ago(0), m.id);
    expect((await distill.reviewCorrected(app, "rt1")).memories).toBe(0);
  });
});

describe("沉淀：事项收尾提名", () => {
  it("收尾运行能提名它收尾的事项，挂着的工作文件作为依据带上；别的事项不行", async () => {
    const app = fresh();
    const { itemRoleTools } = await import("../src/items/item-role.ts");
    expect(itemRoleTools("item-settle", { checks: [] }).addTools).toContain("nominate_distill");
    expect(itemRoleTools("item-settle", { expiring: ["x"] } as never).addTools ?? []).not.toContain("nominate_distill");
    const { upsertItem } = await import("../src/items/store.ts");
    const item = upsertItem(app, undefined, { spaceId: "shop", kind: "todo", title: "退款改造上线后看数" }, "user");
    const other = upsertItem(app, undefined, { spaceId: "shop", kind: "todo", title: "别的事" }, "user");
    const file = writeWorkFile(app, { spaceId: "shop", path: "数据/查数/2026-11-28 退款改造.md", text: "明细", links: { item: item.id } });
    const settle = createRun(app, { kind: "item-settle", spaceId: "shop", title: "收尾", input: { task: "", checks: [{ id: item.id, latestMs: 0 }] } });
    expect(distill.nominatorOf(app, settle.id, { item: item.id })).toBe("item");
    expect(() => distill.nominatorOf(app, settle.id, { item: other.id })).toThrow(/不在这次收尾/);
    const r = distill.nominate(app, { kind: "experience", itemId: item.id, origin: "item", conclusion: "改版上线后先对比新旧两边同口径的提交率" });
    const row = one<{ space_id: string; existing: string; refs: string }>(app.db, "select space_id, existing, refs from distill_nominations where id = ?", r.id)!;
    expect(row.space_id).toBe("shop");
    expect(JSON.parse(row.existing).files).toEqual([file.id]);
    expect(JSON.parse(row.refs)).toContain(`item:${item.id}`);
  });
});

describe("沉淀：以前回扫过的件补提名", () => {
  it("回扫没有要扫的回答时排补提名：最新的先，每天有上限，看过的不再看", async () => {
    const app = fresh();
    for (let i = 0; i < 20; i++) task(app, { id: `rt${String(i).padStart(2, "0")}`, hours: 40 + i });
    // Not before the owner started this part of the backlog.
    expect(scheduleOutcomeReview(app)).toEqual([]);
    expect(distill.backfillProgress(app)).toEqual({ all: 20, done: 0, started: false });
    expect((await distill.backlogEstimate(app)).tasks).toEqual({ waiting: 20, runs: 2, days: 1 });
    distill.startBacklog(app, ["tasks"]);
    const [first] = scheduleOutcomeReview(app);
    expect(first.input.nominate).toHaveLength(distill.BACKFILL_BATCH);
    expect((first.input.nominate as string[])[0]).toBe("rt00");
    // One at a time, as the sweep.
    expect(scheduleOutcomeReview(app)).toEqual([]);
    act = async (_app, call, tool) => {
      expect(call.role).toBe("outcome-reviewer");
      expect(call.denyTools).toContain("review_reply_outcomes");
      expect(call.task).toContain("这次只提名");
      await tool("nominate_distill", { task: "rt03", kind: "knowledge", conclusion: "退款单状态的含义" });
    };
    const out = await handle(app, "outcome-review", first.id) as Record<string, unknown>;
    expect(out).toMatchObject({ tasks: distill.BACKFILL_BATCH, nominated: 1 });
    run(app.db, "update runs set status = 'done' where kind = 'outcome-review'");
    expect(one(app.db, "select origin from distill_nominations")).toEqual({ origin: "backfill" });
    // The rest next, nothing twice.
    const [second] = scheduleOutcomeReview(app);
    expect(second.input.nominate).toEqual(["rt15", "rt16", "rt17", "rt18", "rt19"]);
    expect(distill.backfillProgress(app)).toEqual({ all: 20, done: 15, started: true });
    // The day's share.
    run(app.db, "update runs set status = 'done' where kind = 'outcome-review'");
    for (let i = 0; i < distill.BACKFILL_RUNS_PER_DAY; i++) createRun(app, { kind: "outcome-review", spaceId: "personal", title: "x", input: { nominate: [] } });
    run(app.db, "update runs set status = 'done' where kind = 'outcome-review'");
    expect(scheduleOutcomeReview(app)).toEqual([]);
  });

  it("回扫一直有回答要扫时，补提名和回扫轮流排，直到当天的份额用完", () => {
    const app = fresh();
    for (let i = 0; i < 40; i++) task(app, { id: `rt${String(i).padStart(2, "0")}`, hours: 40 + i });
    distill.startBacklog(app, ["tasks"]);
    // An answer still waiting for the sweep.
    const waiting = createRun(app, { kind: "ask", spaceId: "shop", title: "新的回答" });
    run(app.db, "update runs set status = 'done', created_at = ? where id = ?", ago(30), waiting.id);
    run(app.db, "update reply_outcomes set at = ?, due_at = ?, swept_at = null where run_id = ?", ago(30), ago(24), waiting.id);
    if (!one(app.db, "select 1 from reply_outcomes where run_id = ?", waiting.id))
      run(app.db, "insert into reply_outcomes(run_id, at, due_at) values(?,?,?)", waiting.id, ago(30), ago(24));
    const kinds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const [next] = scheduleOutcomeReview(app);
      kinds.push(next.input.nominate ? "backfill" : "sweep");
      run(app.db, "update runs set status = 'done' where id = ?", next.id);
    }
    expect(kinds).toEqual(["sweep", "backfill", "sweep", "backfill"]);
  });

  it("重新补扫的件只补以前没提名过的类别", async () => {
    const app = fresh();
    const answer = task(app, { id: "rt1", hours: 40 });
    distill.nominate(app, { kind: "knowledge", conclusion: "退款单状态的含义", taskId: "rt1", origin: "backfill", runId: "r-old" });
    // Put back into the backfill (as after a new kind of nomination was added).
    run(app.db, "update reply_tasks set nominated_at = null where id = 'rt1'");
    expect(distill.backfillTask(app, ["rt1"])).toContain("以前已提名过：知识点");
    expect(() => distill.nominate(app, { kind: "knowledge", conclusion: "退款单状态的含义（再提）", taskId: "rt1", origin: "backfill", runId: "r-new" })).toThrow(/以前已经提名过「知识点」/);
    const method = distill.nominate(app, { kind: "method", conclusion: "退款失败先查售后后台的单据状态", taskId: "rt1", origin: "backfill", runId: "r-new", refs: [`run:${answer}`] });
    expect(method.status).toBe("pending");
    // The same run may still replace what it nominated.
    expect(distill.nominate(app, { kind: "method", conclusion: "退款失败先查售后后台的单据状态和时间", taskId: "rt1", origin: "backfill", runId: "r-new", refs: [`run:${answer}`] }).id).toBe(method.id);
  });
});

describe("数据口径条目", () => {
  it("同一个对象一份：大小写、库名前缀、别名都算同一个；条目和目录不能追加", () => {
    const app = fresh();
    expect(definitionKey("db.Refund_Orders")).toBe("refund_orders");
    expect(definitionKey("「refund_orders」")).toBe("refund_orders");
    expect(definitionKey("v1.2")).toBe("v1.2");
    writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/refund_orders.md", text: "# refund_orders\n\n- 系统：数仓\n- 种类：表\n- 别名：退款单表\n- 最近确认：2026-11-20\n" });
    expect(() => writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/DB.REFUND_ORDERS.md", text: "# DB.REFUND_ORDERS\n" })).toThrow(/已经有口径条目.*refund_orders/);
    expect(() => writeWorkFile(app, { spaceId: "shop", path: "数据/口径/报表/退款单.md", text: "# 退款单表\n" })).toThrow(/已经有口径条目/);
    expect(() => writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/refund_orders.md", text: "补一句", mode: "append" })).toThrow(/不追加/);
    expect(() => writeWorkFile(app, { spaceId: "shop", path: "数据/数源目录.md".replace("数源", "数据源"), text: "## 11 月 27 日核验补充", mode: "append" })).toThrow(/不追加/);
    // Rewriting the same entry is fine.
    writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/refund_orders.md", text: "# refund_orders\n\n- 系统：数仓\n- 种类：表\n- 最近确认：2026-12-01\n" });
    const [d] = listDefinitions(app, ["shop"]);
    expect(d).toMatchObject({ system: "数仓", object: "refund_orders", kind: "表", lastConfirmed: "2026-12-01", uses: 0 });
    expect(findDefinition(app, ["shop"], "Refund_Orders")?.id).toBe(d.id);
  });

  it("只有查过数或建过目录的空间才有口径的说明；查数记录和口径整理结果自动成为数据提名", async () => {
    const app = fresh();
    expect(dataActive(app, ["shop"])).toBe(false);
    const common = readFileSync(new URL("../roles/_common.md", import.meta.url), "utf8");
    const tools = new Set(["write_file", "search"]);
    expect(toolSections(common, tools, true, sceneWords({ chat: true }, tools))).not.toContain("查数前看口径");
    run(app.db, "insert into data_queries(id, task_id, run_id, space_id, question, definition, sources, result, at, updated_at) values('dq1', null, 'r1', 'shop', '上周退款申请 UV', '按 user_id 去重', '[\"埋点平台 refund_apply\"]', '1284', ?, ?)", ago(30), ago(30));
    expect(dataActive(app, ["shop"])).toBe(true);
    expect(dataActive(app, ["personal"])).toBe(false);
    expect(toolSections(common, tools, true, sceneWords({ chat: true, data: true }, tools))).toContain("查数前看口径");
    // A lookup recorded before nominating first ran here waits for the owner's go; a new one does not.
    run(app.db, "update data_queries set at = '2026-01-01T00:00:00.000Z' where id = 'dq1'");
    expect(distill.nominateQueries(app)).toBe(0);
    expect((await distill.backlogEstimate(app)).lookups).toEqual({ waiting: 1, batches: 1 });
    distill.startBacklog(app, ["lookups"]);
    expect(distill.nominateQueries(app)).toBe(1);
    expect(distill.nominateQueries(app)).toBe(0);
    expect(one(app.db, "select kind, origin, space_id, query_id from distill_nominations")).toEqual({ kind: "data", origin: "queries", space_id: "shop", query_id: "dq1" });
    // The data batch goes to the writer, with the catalog's dated sections to fold in.
    writeWorkFile(app, { spaceId: "shop", path: "数据/数据源目录.md", text: "# 目录\n\n## 埋点平台\n\n## 11 月 27 日取数核验补充\n- refund_apply 按 user_id\n" });
    run(app.db, "update distill_nominations set created_at = ?", ago(72));
    const [batch] = await distill.scheduleDistill(app);
    expect(batch.input.group).toBe("data");
    act = async (_app, call, tool) => {
      expect(call.role).toBe("wiki-writer");
      expect(call.task).toContain("按日期追加的补充");
      expect(call.tools!.has("save_skill")).toBe(false);
      expect(call.task).toContain("11 月 27 日取数核验补充");
      const r = await tool("write_file", { path: "数据/口径/埋点平台/refund_apply.md", content: "# refund_apply\n\n- 系统：埋点平台\n- 种类：事件\n- 最近确认：2026-12-03\n" });
      const id = /src:(\S+?)（/.exec(r)![1];
      await tool("settle_nominations", { items: [{ id: (batch.input.ids as string[])[0], decision: "written", result: [`src:${id}`] }] });
    };
    await handle(app, "distill", batch.id);
    expect(one(app.db, "select status from distill_nominations")).toEqual({ status: "written" });
    // An entry is a result: searched.
    expect((await search(app, "refund_apply", { spaces: ["shop"] })).some((h) => h.title?.includes("refund_apply"))).toBe(true);
  });
});

describe("工作文件：成果和过程记录", () => {
  it("过程记录不进普通检索，能按 id 打开、能被引用；没被引用的过期，被引用的不过期", async () => {
    const app = fresh();
    expect(processByDefault("数据/查数/2026-11-20 退款.md", 100)).toBe(true);
    expect(processByDefault("weekly/2026-11-20.md", 60_000)).toBe(true);
    expect(processByDefault("weekly/2026-11-20.md", 2_000)).toBe(false);
    expect(processByDefault("报告/退款改造复盘.md", 80_000)).toBe(false);
    const log = writeWorkFile(app, { spaceId: "shop", path: "数据/查数/2026-11-20 退款明细.md", text: "退款明细 共 1284 个 UID 浮光掠影" });
    const report = writeWorkFile(app, { spaceId: "shop", path: "报告/退款改造.md", text: "退款改造的结论 浮光掠影" });
    expect(log.process).toBe(true);
    expect(report.process).toBe(false);
    expect(log.expiresAt).not.toBeNull();
    expect(report.expiresAt).toBeNull();
    const hits = await search(app, "浮光掠影", { spaces: ["shop"] });
    expect(hits.map((h) => h.sourceId ?? h.id)).not.toContain(log.id);
    expect(hits.length).toBeGreaterThan(0);
    expect((await search(app, "浮光掠影", { spaces: ["shop"], includeIgnored: true })).some((h) => (h.sourceId ?? h.id) === log.id)).toBe(true);
    // Said otherwise by its writer: a result after all, searched, no expiry of its own.
    const kept = writeWorkFile(app, { spaceId: "shop", path: "数据/查数/2026-11-21 汇总.md", text: "汇总", process: false });
    expect(kept.process).toBe(false);
    expect(one(app.db, "select attention from sources where id = ?", kept.id)).toEqual({ attention: null });
    // The owner's own level is never overwritten.
    run(app.db, "update sources set attention = 'focus', attention_by = 'owner' where id = ?", log.id);
    writeWorkFile(app, { spaceId: "shop", path: "数据/查数/2026-11-20 退款明细.md", text: "退款明细 第二版" });
    expect(one(app.db, "select attention, attention_by from sources where id = ?", log.id)).toEqual({ attention: "focus", attention_by: "owner" });
    // Expiry: a cited one is kept.
    const other = writeWorkFile(app, { spaceId: "shop", path: "数据/采集/2026-11-01.md", text: "采集" });
    run(app.db, "insert into source_cites(source_id, ref, kind, at) values(?, 'page:shop/x', 'page', ?)", log.id, ago(1));
    const later = new Date(Date.now() + 40 * 86400_000).toISOString();
    expect(expireWorkFiles(app, later)).toBe(1);
    expect(one(app.db, "select deleted_at is not null gone from sources where id = ?", other.id)).toEqual({ gone: 1 });
    expect(one(app.db, "select deleted_at is null alive, json_extract(meta, '$.expiresAt') exp from sources where id = ?", log.id)).toEqual({ alive: 1, exp: null });
  });

  it("已有的工作文件归一次类：先看、再改、能整个退回；本人定过级别的不动，跑两次不重复", async () => {
    const app = fresh();
    const ids = [
      writeWorkFile(app, { spaceId: "shop", path: "报告/a.md", text: "成果" }).id,
      writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/t.md", text: "# t\n" }).id,
      writeWorkFile(app, { spaceId: "shop", path: "logs/2026-11-20.md", text: "x".repeat(60_000) }).id,
      writeWorkFile(app, { spaceId: "shop", path: "logs/2026-11-21.md", text: "y".repeat(60_000) }).id,
    ];
    // As files written before process records existed: no level, no flag.
    run(app.db, "update sources set attention = null, attention_by = null, meta = json_remove(meta, '$.process', '$.keep', '$.expiresAt') where kind = 'work'");
    run(app.db, "update sources set attention = 'normal', attention_by = 'owner' where id = ?", ids[3]);
    const preview = fileWorkRecords(app);
    expect(preview).toMatchObject({ files: 4, process: 2, ownLevel: 1, changed: 1 });
    expect(one(app.db, "select attention from sources where id = ?", ids[2])).toEqual({ attention: null });
    expect(fileWorkRecords(app, { apply: true })).toMatchObject({ changed: 1 });
    expect(one(app.db, "select attention, attention_by, json_extract(meta, '$.process') p from sources where id = ?", ids[2])).toEqual({ attention: "ignore", attention_by: "rule", p: 1 });
    expect(fileWorkRecords(app, { apply: true })).toMatchObject({ changed: 0, already: 1 });
    expect(one(app.db, "select attention from sources where id = ?", ids[3])).toEqual({ attention: "normal" });
    expect(undoWorkRecords(app)).toMatchObject({ undone: 1 });
    expect(one(app.db, "select attention, json_extract(meta, '$.process') p, json_extract(meta, '$.expiresAt') e from sources where id = ?", ids[2])).toEqual({ attention: null, p: null, e: null });
    expect(undoWorkRecords(app)).toMatchObject({ undone: 0, rows: 0 });
    // On the patrol: once per data directory.
    const { fileWorkRecordsOnce } = await import("../src/sources/work.ts");
    expect(fileWorkRecordsOnce(app, false)).toBeNull();
    expect(one(app.db, "select attention from sources where id = ?", ids[2])).toEqual({ attention: null });
    expect(fileWorkRecordsOnce(app, true)).toMatchObject({ changed: 1 });
    expect(fileWorkRecordsOnce(app, true)).toBeNull();
  });
});
