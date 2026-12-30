import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import type { RoleName } from "../../../src/core/config.ts";

/**
 * The fake roles: each run's role and task are kept, and `act` decides which tools it calls (through the
 * real tool layer, under the run's token) before it answers.
 */
type Call = { role: RoleName; runId: string; task: string; addTools?: string[]; denyTools?: string[]; tools?: Set<string>; system?: string; investigationTools?: string[] };
const calls: Call[] = [];
let act: (app: App, call: Call, tool: (name: string, args: unknown) => Promise<string>) => Promise<void> = async () => {};
vi.mock("../../../src/kernel/agent/run/runner.ts", async (orig) => ({
  ...(await orig<typeof import("../../../src/kernel/agent/run/runner.ts")>()),
  runRole: vi.fn(async (app: App, input: Call & { spaceId: string; spaces?: string[] | null; alsoRead?: string[] }) => {
    const { callTool, issueToolToken, revokeToolToken, toolContextForToken } = await import("../../../src/agents/tools.ts");
    const { getRun } = await import("../../../src/kernel/agent/run/runs.ts");
    const kind = (await getRun(app, input.runId)).kind;
    const prep = kind === "distill" ? await (await orig<typeof import("../../../src/kernel/agent/run/runner.ts")>()).prepareRun(app, {
      ...input, actor: { role: input.role }, scene: { kind, chat: false },
    }) : undefined;
    const spaces = [...new Set([input.spaceId, ...(input.spaces ?? []), ...(input.alsoRead ?? [])])];
    const token = prep?.token ?? issueToolToken({ userId: "owner", runId: input.runId, actor: "agent", role: input.role, spaceId: input.spaceId, spaces, tools: null, agentProfile: "strong", model: "model-x" });
    const ctx = (await toolContextForToken(app, token))!;
    const call = { ...input, tools: prep?.tools, system: prep?.system };
    calls.push(call);
    try { await act(app, call, async (name, args) => (await callTool(ctx, name, args)).text); }
    finally { await revokeToolToken(token); }
    return { text: "好了", profileId: "fake", agent: "fake", ai: { profile: "fake" } };
  }),
}));

const { __testHandlers: handlers, createRun, getRun } = await import("../../../src/kernel/agent/run/runs.ts");
const { all, one, run } = await import("../../../src/core/db.ts");
const { createSpace } = await import("../../../src/core/spaces.ts");
const { createUser } = await import("../../../src/core/users.ts");
const { remember } = await import("../../../src/context/memory/store.ts");
const { recordCommand } = await import("../../../src/loops/improve/evals/tape.ts");
const { writePage } = await import("../../../src/context/wiki/store.ts");
const { agentProfileSchema } = await import("../../../src/core/config.ts");
const { search } = await import("../../../src/context/search/search.ts");
const { writeWorkFile, expireWorkFiles, fileWorkRecords, undoWorkRecords, processByDefault } = await import("../../../src/context/sources/work.ts");
const { definitionKey, dataActive, findDefinition, listDefinitions } = await import("../../../src/context/metrics/definitions.ts");
const distill = await import("../../../src/context/wiki/distill.ts");
const { scheduleOutcomeReview } = await import("../../../src/loops/improve/outcome-review.ts");
const { sceneWords, toolSections } = await import("../../../src/kernel/agent/prompt/instruction-sections.ts");
const { testApp } = await import("../../helpers.ts");
const { readFileSync } = await import("node:fs");
const { roleFile } = await import("../../../src/kernel/agent/role-catalog.ts");

const apps: App[] = [];
const HOUR = 3600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
afterEach(() => { act = async () => {}; calls.length = 0; for (const app of apps.splice(0)) app.db.close(); });
const fresh = async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  apps.push(app);
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "strong", transport: "acp", command: process.execPath, model: "model-x" })];
  app.config.agents.default = "strong";
  Object.assign(app.config.replies.outcome.review, { fromHour: 0, toHour: 24 });
  await createSpace(app, { id: "shop", name: "示例商城" });
  // 已经有页面的空间照常写；还没有页面的先等收录提纲（outline/distill-wait.test.ts）。
  for (const space of ["shop", "personal"]) await writePage(app, space, "about", { meta: { title: "关于", summary: "" }, body: "示例空间的说明。" }, { actor: "user" });
  await run(app.db, "delete from page_writes");
  return app;
};
const handle = async (app: App, kind: string, runId: string) => handlers.get(kind)!({ app, run: await getRun(app, runId), signal: new AbortController().signal, event: () => {}, output: () => {} } as never);

/** A task the sweep already judged: its answering runs (in `space`), how it ended, how often corrected. */
async function task(app: App, o: { id: string; space?: string; title?: string; corrections?: number; hours?: number; sweepRun?: string; type?: string }) {
  const answer = await createRun(app, { userId: "owner", kind: "ask", spaceId: o.space ?? "shop", title: o.title ?? "退款申请页 UV" });
  await run(app.db, "update runs set status = 'done', created_at = ? where id = ?", ago(o.hours ?? 30), answer.id);
  await run(app.db, "update reply_outcomes set at = ?, due_at = ?, label = ?, task_id = ?, swept_at = ?, missing = ? where run_id = ?", ago(o.hours ?? 30), ago((o.hours ?? 30) - 6), o.corrections ? "corrected" : "resolved", o.id, ago(1), o.corrections ? "用错了表" : null, answer.id);
  if (!await one(app.db, "select 1 from reply_outcomes where run_id = ?", answer.id))
    await run(app.db, "insert into reply_outcomes(run_id, at, due_at, label, task_id, swept_at, missing) values(?,?,?,?,?,?,?)", answer.id, ago(o.hours ?? 30), ago((o.hours ?? 30) - 6), o.corrections ? "corrected" : "resolved", o.id, ago(1), o.corrections ? "用错了表" : null);
  await run(app.db, `insert into reply_tasks(id, place, first_at, last_at, title, topics, outcome, rounds, corrections, run_id, created_at, updated_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?)`, o.id, `c:${o.id}`, ago(o.hours ?? 30), ago(o.hours ?? 30), o.title ?? "退款申请页 UV", JSON.stringify([o.type ?? "退款"]), "done", 1, o.corrections ?? 0, o.sweepRun ?? null, ago(1), ago(1));
  return answer.id;
}

describe("沉淀：回扫只提名，写作交给 Wiki 角色", () => {
  it("回扫提名不写正文；只能提名这次交的件；同一件同一种再提替换上一次", async () => {
    const app = await fresh();
    const sweep = await createRun(app, { userId: "owner", kind: "outcome-review", spaceId: "personal", title: "回扫" });
    await task(app, { id: "rt1", sweepRun: sweep.id });
    await task(app, { id: "rt2" });
    const { callTool, issueToolToken, toolContextForToken } = await import("../../../src/agents/tools.ts");
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: sweep.id, actor: "agent", role: "outcome-reviewer", spaceId: "personal", spaces: ["personal", "shop"], tools: null })))!;
    const first = await callTool(ctx, "nominate_distill", { task: "rt1", kind: "case", conclusion: "退款页 UV 要按 user_id 去重，按设备去重会多三成", why: "查了三轮才对", detail: "现象：退款页 UV 偏高；原因：按设备去重；检查：改按 user_id 去重后对比" });
    expect(first.text).toContain("待写");
    await callTool(ctx, "nominate_distill", { task: "rt1", kind: "case", conclusion: "退款页 UV 按 user_id 去重；设备去重偏高", why: "查了三轮", detail: "现象：退款页 UV 偏高；原因：按设备去重；检查：改按 user_id 去重后对比" });
    expect(await callTool(ctx, "nominate_distill", { task: "rt2", kind: "knowledge", conclusion: "不是这次交的件", detail: "现象：退款页 UV 偏高；原因：按设备去重；检查：改按 user_id 去重后对比" })).toMatchObject({ isError: true, text: expect.stringMatching(/不是这次回扫交的/) });
    const rows = await all<{ task_id: string; status: string; space_id: string; conclusion: string; refs: string }>(app.db, "select * from distill_nominations");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ task_id: "rt1", status: "pending", space_id: "shop", conclusion: "退款页 UV 按 user_id 去重；设备去重偏高" });
    expect(JSON.parse(rows[0].refs).some((r: string) => r.startsWith("run:"))).toBe(true);
    // Nothing was written: no page, no memory.
    expect(await one(app.db, "select count(*) n from page_writes")).toEqual({ n: 0 });
    expect(await one(app.db, "select count(*) n from memories")).toEqual({ n: 0 });
    // Only the sweep names a task.
    const other = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "问答" });
    const asker = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: other.id, actor: "agent", role: "assistant", spaceId: "personal", spaces: ["personal"], tools: null })))!;
    expect(await callTool(asker, "nominate_distill", { task: "rt1", kind: "case", conclusion: "随便提一个试试", detail: "现象：退款页 UV 偏高；原因：按设备去重；检查：改按 user_id 去重后对比" })).toMatchObject({ isError: true });
  });

  it("查法要求显式引用本次能读的运行；权限不足或运行不存在时不落库", async () => {
    const app = await fresh();
    const sweep = await createRun(app, { userId: "owner", kind: "outcome-review", spaceId: "personal", title: "回扫" });
    const answer = await task(app, { id: "rt1", sweepRun: sweep.id });
    await createSpace(app, { id: "other", name: "项目 B" });
    const outside = await createRun(app, { userId: "owner", kind: "ask", spaceId: "other", title: "另一空间" });
    const { callTool, issueToolToken, toolContextForToken } = await import("../../../src/agents/tools.ts");
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: sweep.id, actor: "agent", role: "outcome-reviewer", spaceId: "personal", spaces: ["personal", "shop"], tools: null })))!;
    const nomination = { task: "rt1", kind: "method", conclusion: "退款停在提交页 → 售后后台按订单号查 → 看 status=OPEN", detail: "现象：退款停在提交页；入口：售后后台按订单号查；信号：status=OPEN 表示还没提交成功" };
    expect(await callTool(ctx, "nominate_distill", nomination)).toMatchObject({ isError: true, text: expect.stringContaining("实际执行查询的 run:<id>") });
    for (const id of ["r-missing", outside.id]) {
      expect(await callTool(ctx, "nominate_distill", { ...nomination, refs: [`run:${id}`] })).toMatchObject({ isError: true, text: expect.stringContaining("运行不存在或本次任务不能读取") });
    }
    expect(await one(app.db, "select count(*) n from distill_nominations")).toEqual({ n: 0 });
    expect(await callTool(ctx, "nominate_distill", { ...nomination, refs: [`run:${answer}`], why: "先查了数小时，命令超时" })).toMatchObject({ isError: false, text: expect.stringContaining("待写") });
    const row = (await one<{ kind: string; why: string; refs: string }>(app.db, "select * from distill_nominations"))!;
    expect(row).toMatchObject({ kind: "method", why: "先查了数小时，命令超时" });
    expect(JSON.parse(row.refs)).toEqual([`run:${answer}`]);
    // A method is written as entry points and signals, not the material: a member who cannot read the space,
    // or a personal-space origin, does not send it to the owner.
    await createUser(app, { name: "小林", role: "member", spaces: ["other"] } as never);
    expect(await callTool(ctx, "nominate_distill", { ...nomination, refs: [`run:${answer}`] })).toMatchObject({ text: expect.stringContaining("待写") });
    const personal = await task(app, { id: "rt-p", space: "personal", sweepRun: sweep.id });
    expect(await callTool(ctx, "nominate_distill", { ...nomination, task: "rt-p", refs: [`run:${personal}`] })).toMatchObject({ text: expect.stringContaining("待写") });
  });

  it("页面批次和规划任务都按同空间近 30 天的查询次数排", async () => {
    const app = await fresh();
    const at = Date.now();
    const add = async (conclusion: string, topic: string, space = "shop") => {
      const source = await createRun(app, { userId: "owner", kind: "ask", spaceId: space, title: conclusion });
      return (await distill.nominate(app, { userId: "owner", origin: "run", runId: source.id, space, kind: "knowledge", conclusion, topic })).id;
    };
    for (const name of ["差旅费用报销", "库存管理办法", "盘点收货规则", "供货周期调整"]) await add(name, "a", "personal");
    await run(app.db, "update distill_nominations set created_at = ? where space_id = 'personal'", ago(72));
    const cold = await add("物流运费计算", "a"), once = await add("发票开具流程", "b"), hot = await add("退款到账时间", "c");
    const answer = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop", title: "售后" });
    for (const [i, q] of [...Array(5).fill("退款到账"), "发票开具", "物流运费"].entries())
      await run(app.db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,spaces,results) values(?,?,?,'owner','answer',?,?,1,'[]')",
        String(i), ago(i === 6 ? 31 * 24 : 1), answer.id, q, q);
    expect((await distill.nextBatch(app, at))?.ids).toEqual([hot, once, cold]);
    const batch = (await distill.scheduleDistill(app, at)).find(r => r.kind === "distill")!;
    await handle(app, "distill", batch.id);
    expect(calls.find(c => c.role === "wiki-planner")!.task).toMatch(/退款到账时间[\s\S]*发票开具流程[\s\S]*物流运费计算/);
  });

  it("回扫、没搜到的问题和指正各算一次，同分仍按主题排", async () => {
    const app = await fresh();
    const source = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop", title: "售后" });
    const scout = await createRun(app, { userId: "owner", kind: "miss-scout", spaceId: "shop", title: "没搜到的问题" });
    await run(app.db, "insert into distill_leads(id,kind,ref_id,space_id,created_at,run_id) values('miss','miss',?,'shop',?,?)", source.id, ago(1), scout.id);
    const common = { userId: "owner", kind: "knowledge", space: "shop" } as const;
    const cold = await distill.nominate(app, { ...common, origin: "run", runId: source.id, topic: "a", conclusion: "商品包装说明" });
    const sweep = await distill.nominate(app, { ...common, origin: "sweep", topic: "b", conclusion: "优惠券使用规则" });
    const miss = await distill.nominate(app, { ...common, origin: "scout", runId: scout.id, leads: ["miss"], topic: "c", conclusion: "发票开具时间" });
    const corrected = await distill.nominate(app, { ...common, origin: "run", runId: source.id, wrong: "日期有误", topic: "d", conclusion: "退款到账时间" });
    expect((await distill.nextBatch(app))?.ids).toEqual([sweep.id, miss.id, corrected.id, cold.id]);
  });

  it("没人问的页面提名不过期，排在有人问的后面", async () => {
    const app = await fresh();
    const at = Date.now();
    const add = async (kind: "case" | "experience" | "knowledge", conclusion: string, days: number) => {
      const { id } = await distill.nominate(app, { userId: "owner", origin: "ingest", space: "shop", kind, conclusion });
      await run(app.db, "update distill_nominations set created_at = ? where id = ?", ago(days * 24), id);
      return id;
    };
    const unasked = await add("case", "库存同步失败", 60);
    const asked = await add("knowledge", "退款到账时间", 31);
    const young = await add("knowledge", "发票开具流程", 29);
    const corrected = await add("knowledge", "运费险理赔条件", 31);
    await run(app.db, "update distill_nominations set corrected = 1 where id = ?", corrected);
    const answer = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop", title: "退款" });
    await run(app.db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,spaces,results) values('q',?,?,'owner','answer','退款到账','q',1,'[]')", ago(1), answer.id);
    const ids = (await distill.nextBatch(app, at))!.ids;
    expect(ids[0]).toBe(asked); // The one somebody asked about goes first.
    expect([...ids].sort()).toEqual([asked, unasked, young, corrected].sort());
    expect(await all(app.db, "select distinct status from distill_nominations")).toEqual([{ status: "pending" }]);
  });

  it("各类提名轮流成批：数据口径再多，也不会占满一天的批次", async () => {
    const app = await fresh();
    const exp = await seqMap([0, 1, 2], async (i) => { await task(app, { id: `re${i}` }); return (await distill.nominate(app, { userId: "owner", kind: "experience", conclusion: `退款失败先核对售后单的第 ${i + 1} 种情况`, taskId: `re${i}`, origin: "backfill" })).id; });
    for (let i = 0; i < 40; i++) { await task(app, { id: `rd${i}` }); await distill.nominate(app, { userId: "owner", kind: "data", conclusion: `退款表第 ${i + 1} 个字段的口径`, object: `refund_field_${i}`, taskId: `rd${i}`, origin: "backfill" }); }
    await run(app.db, "update distill_nominations set created_at = ?", ago(30));
    // The larger group goes first while neither has been written.
    expect((await distill.nextBatch(app))!.group).toBe("data");
    const batch = await createRun(app, { userId: "owner", kind: "distill", spaceId: "shop", title: "沉淀数据口径", input: { ids: [], group: "data" } });
    await run(app.db, "update runs set status = 'done' where id = ?", batch.id);
    const next = (await distill.nextBatch(app))!;
    expect(next.group).toBe("experience");
    expect(next.ids.sort()).toEqual(exp.sort());
  });

  it("查法单独成批，只写技能，结论记录真实的技能名", async () => {
    const app = await fresh();
    const method = await seqMap([0, 1, 2], async i => {
      const id = await task(app, { id: `rt${i}` });
      return (await distill.nominate(app, { userId: "owner", kind: "method", conclusion: `退款失败查售后后台的第 ${i + 1} 个字段`, taskId: `rt${i}`, refs: [`run:${id}`], origin: "backfill" })).id;
    });
    await distill.nominate(app, { userId: "owner", kind: "case", conclusion: "退款失败的排查过程", taskId: "rt0", origin: "backfill" });
    await distill.nominate(app, { userId: "owner", kind: "experience", conclusion: "退款需要先核对售后单", taskId: "rt1", origin: "backfill" });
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
    expect(await row(method[0])).toEqual({ status: "written", result: '["skill:refund-diagnosis"]' });
    expect(await row(method[1])).toEqual({ status: "merged", result: '["skill:refund-diagnosis"]' });
    expect(await one(app.db, "select count(*) n from runs where kind = 'wiki-write'")).toEqual({ n: 0 });
    const { insights } = await import("../../../src/loops/insights/insights.ts");
    const section = (await insights(app, "owner", { from: ago(24).slice(0, 10), to: ago(-24).slice(0, 10) })).sections.find(s => s.id === "distill")!;
    expect(section.metrics.find(m => m.key === "distill:written:method")?.value).toBe(1);
  });

  it("个人空间或私聊的材料要放进业务空间时，改写在材料所在的地方；放进材料的人读不到的空间时留在原空间", async () => {
    const app = await fresh();
    await createSpace(app, { id: "other", name: "别的业务" });
    const sweep = await createRun(app, { userId: "owner", kind: "outcome-review", spaceId: "personal", title: "回扫" });
    await task(app, { id: "rt1", space: "personal", sweepRun: sweep.id });
    const a = await distill.nominate(app, { userId: "owner", kind: "knowledge", conclusion: "报销单超过 30 天走人工审核", space: "shop", taskId: "rt1", origin: "sweep" });
    expect(a.status).toBe("pending");
    expect(a.note).toContain("会让更多人读到材料中的内容，改写在 personal");
    expect(await one(app.db, "select space_id from distill_nominations where id = ?", a.id)).toEqual({ space_id: "personal" });
    // What it was to change stays as it is: the draft says so, and it is written on its own where the material is.
    const c = await distill.nominate(app, { userId: "owner", kind: "case", conclusion: "报销单卡在人工审核", target: "page:shop/about", detail: "补一条人工审核的原因。", taskId: "rt1", origin: "sweep" });
    expect(await one(app.db, "select space_id, target, detail from distill_nominations where id = ?", c.id))
      .toEqual({ space_id: "personal", target: null, detail: expect.stringMatching(/^补一条人工审核的原因。\n\n（原来要改 page:shop\/about。/) });
    // Read in a business space, with evidence from one's own: neither the target space nor that one may show it to others.
    const own = await task(app, { id: "rt3", space: "personal" });
    await task(app, { id: "rt4", space: "shop" });
    const d = await distill.nominate(app, { userId: "owner", kind: "knowledge", conclusion: "报销单可以撤回重提", refs: [`run:${own}`], taskId: "rt4", origin: "sweep" });
    expect(await one(app.db, "select space_id, status from distill_nominations where id = ?", d.id)).toEqual({ space_id: "personal", status: "pending" });
    // A member's task: a space the member cannot read is not where it goes.
    const member = await createUser(app, { name: "小王", role: "member", spaces: ["shop"] } as never);
    await task(app, { id: "rt2", space: "shop", sweepRun: sweep.id });
    await run(app.db, "update reply_tasks set asker = ? where id = 'rt2'", `user:${member.id}`);
    const b = await distill.nominate(app, { userId: "owner", kind: "knowledge", conclusion: "退款单号在订单详情页右上角", space: "other", taskId: "rt2", origin: "sweep" });
    expect(await one(app.db, "select space_id from distill_nominations where id = ?", b.id)).toEqual({ space_id: "shop" });
  });

  it("同一空间同一类的提名攒成一批：页面由 wiki-planner 规划、wiki-write 写，写完提名指向页面", async () => {
    const app = await fresh();
    await createSpace(app, { id: "logs", name: "示例日志" });
    const evidence = await createRun(app, { userId: "owner", kind: "ask", spaceId: "logs", title: "核对售后单状态" });
    recordCommand(app, evidence.id, { command: "demo-cli", args: ["logs", "--since", "20m"], code: 0, stdout: "status=OPEN", stderr: "" });
    for (const [i, t] of ["退款失败排查", "退款失败排查", "退款单状态"].entries()) {
      await task(app, { id: `rt${i}`, corrections: i === 0 ? 1 : 0, type: t });
      await distill.nominate(app, { userId: "owner", kind: "case", conclusion: `退款失败的第 ${i + 1} 种原因`, taskId: `rt${i}`, origin: "backfill", space: "shop", refs: [`run:${evidence.id}`] });
    }
    await distill.nominate(app, { userId: "owner", kind: "experience", conclusion: "查退款先看售后单", taskId: "rt0", origin: "backfill", space: "shop" });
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
      for (const page of ["退款 A+/失败", "cases/退款 失败"]) expect(await tool("settle_nominations", { items: [{ id: ids[0], decision: "page", page }] })).toContain("不能有空格");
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
    const write = await all<{ id: string; kind: string; input: string }>(app.db, "select id, kind, input from runs where kind = 'wiki-write'");
    expect(write).toHaveLength(1);
    expect(JSON.parse(write[0].input)).toMatchObject({ distillEvidence: true, instructions: expect.stringContaining("用 read_run 核对") });
    expect(JSON.parse(write[0].input).distill.sort()).toEqual([ids[0], ids[1]].sort());
    expect(JSON.parse(write[0].input).readSpaces).toContain("logs");
    // The checked write finished: the nominations are written and point at the page.
    await writePage(app, "shop", "cases/退款失败", { meta: { title: "退款失败", kind: "case" } as never, body: "正文" }, { runId: write[0].id });
    await run(app.db, "update runs set status = 'done', output = ? where id = ?", JSON.stringify({ page: "shop/cases/退款失败", published: true, check: "passed" }), write[0].id);
    await distill.settleWriteRun(app, await getRun(app, write[0].id));
    const done = await all<{ status: string; result: string }>(app.db, "select status, result from distill_nominations where id in (?, ?)", ids[0], ids[1]);
    expect(done.map((d) => d.status)).toEqual(["written", "written"]);
    expect(JSON.parse(done[0].result)).toEqual(["page:shop/cases/退款失败"]);
    expect((await one<{ note: string }>(app.db, "select note from distill_nominations where id = ?", ids[2]))?.note).toBe("只对当时那一单有效");
    // The data page: what was nominated, what came of it, how often the page was read afterwards.
    await run(app.db, "insert into page_reads(space_id, slug, day, n) values('shop', 'cases/退款失败', ?, 3)", new Date().toISOString().slice(0, 10));
    const { clearInsightsCache, insights } = await import("../../../src/loops/insights/insights.ts");
    clearInsightsCache(app);
    const day = (d: number) => new Date(Date.now() + d * 86400_000).toISOString().slice(0, 10);
    const s = (await insights(app, "owner", { from: day(-1), to: day(1) })).sections.find((x) => x.id === "distill")!;
    const v = (key: string) => s.metrics.find((m) => m.key === key)?.value;
    expect(v("distill:nominated")).toBe(4);
    expect(v("distill:written:case")).toBe(2);
    expect(v("distill:rejected")).toBe(1);
    expect(v("distill:pending")).toBe(1);
    expect(v("distill:uses")).toBe(6);
    // Members see nothing of it.
    clearInsightsCache(app);
    expect((await insights(app, "someone", { from: day(-1), to: day(1) })).sections.find((x) => x.id === "distill")?.metrics ?? []).toEqual([]);
  });

  it("规划不能直接把页面标成已写，已有页面覆盖的提名可以合并", async () => {
    const app = await fresh();
    await writePage(app, "shop", "refund", { meta: { title: "退款", kind: "guide" }, body: "退款规则" }, { commit: false });
    const { id } = await distill.nominate(app, { userId: "owner", origin: "sweep", space: "shop", kind: "knowledge", conclusion: "退款原路返回" });
    const batch = await createRun(app, { userId: "owner", kind: "distill", spaceId: "shop", title: "规划", input: { group: "page", ids: [id] } });
    const item = { id, result: ["page:refund"], note: "现页已覆盖" };
    expect(await distill.settleNominations(app, batch.id, [{ ...item, decision: "written" }])).toContain("页面发布后由宿主记为已写");
    expect(await one(app.db, "select status, written_at from distill_nominations where id = ?", id)).toEqual({ status: "pending", written_at: null });
    await distill.settleNominations(app, batch.id, [{ ...item, decision: "merged" }]);
    expect(await one(app.db, "select status from distill_nominations where id = ?", id)).toEqual({ status: "merged" });
  });

  it.each([
    ["open", true, "merged"], ["unchecked", true, "merged"], ["off", true, "merged"],
    ["passed", false, "pending"], ["passed", true, "merged"],
  ] as const)("重启后按核对结果 %s 和发布状态 %s 结算已有页提名", async (check, published, status) => {
    const app = await fresh();
    const { id } = await distill.nominate(app, { userId: "owner", origin: "sweep", space: "shop", kind: "knowledge", conclusion: "退款原路返回" });
    const writer = await createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "shop", title: "补退款规则", input: { distill: [id], existed: true, brief: { slug: "refund" } } });
    await run(app.db, "update distill_nominations set write_run = ? where id = ?", writer.id, id);
    await run(app.db, "update runs set status = 'done', output = ? where id = ?", JSON.stringify({ page: "shop/refund", published, check }), writer.id);
    await distill.settleWrites(app);
    expect(await one(app.db, "select status, written_at, result from distill_nominations where id = ?", id)).toEqual({
      status, written_at: status === "merged" ? expect.any(String) : null, result: status === "merged" ? '["page:shop/refund"]' : "[]",
    });
  });

  it("一批的页数写满后，值得写的交回下一批先写；没排上的也不算没写成", async () => {
    const app = await fresh();
    app.config.wiki.distill.writing.pagesPerBatch = 1;
    const names = ["退款到账时间", "发票开具流程", "物流运费计算"];
    for (const [i, conclusion] of names.entries()) {
      await task(app, { id: `rt${i}` });
      await distill.nominate(app, { userId: "owner", kind: "knowledge", conclusion, taskId: `rt${i}`, origin: "backfill", space: "shop" });
    }
    const [batch] = await distill.scheduleDistill(app);
    const [first, second, third] = batch.input.ids as string[];
    act = async (_app, call, tool) => {
      expect(call.task).toContain("这批最多写 1 页");
      // With room left it is written now.
      expect(await tool("settle_nominations", { items: [{ id: second, decision: "later", page: "guide/b" }] })).toContain("这批还能写 1 页");
      const said = await tool("settle_nominations", { items: [
        { id: second, decision: "later", page: "guide/b", note: "依据核实过，缺发票类型" },
        { id: first, decision: "page", page: "guide/a" }, { id: third, decision: "page", page: "guide/c" }] });
      expect(said).toContain(`${second}：下一批先写，建议写进 guide/b`);
      await tool("submit_plan", { pages: ["a", "c"].map(x => ({ slug: `guide/${x}`, title: x, kind: "guide", question: "怎么办", outline: "按依据写", entry_points: [] })) });
    };
    await handle(app, "distill", batch.id);
    expect(await all(app.db, "select json_extract(input, '$.brief.slug') slug from runs where kind = 'wiki-write'")).toEqual([{ slug: "guide/a" }]);
    const row = (id: string) => one(app.db, "select status, tries, batch_run, note from distill_nominations where id = ?", id);
    expect(await row(second)).toEqual({ status: "pending", tries: 0, batch_run: null, note: "later:guide/b\n依据核实过，缺发票类型" });
    expect(await row(third)).toMatchObject({ status: "pending", tries: 0, batch_run: null, note: expect.stringMatching(/^later:guide\/c\n/) });
    // The next batch takes them before one that everybody asks about, and the planner is told what was found.
    await run(app.db, "update runs set status = 'done' where kind = 'distill'");
    const source = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop", title: "售后" });
    const asked = (await distill.nominate(app, { userId: "owner", origin: "run", runId: source.id, space: "shop", kind: "knowledge", conclusion: "优惠券叠加规则", topic: "a" })).id;
    await run(app.db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,spaces,results) values('q',?,?,'owner','answer','优惠券叠加','q',1,'[]')", ago(1), source.id);
    const next = (await distill.nextBatch(app))!;
    expect(next.ids.at(-1)).toBe(asked);
    expect([...next.ids.slice(0, 2)].sort()).toEqual([second, third].sort());
    act = async () => {};
    await handle(app, "distill", (await distill.startBatch(app, next, "owner")).id);
    expect(calls.at(-1)!.task).toContain("上一批已经看过，没排上：建议写进 guide/b；依据核实过，缺发票类型");
    // Left without a word this time: that does count.
    expect(await row(second)).toMatchObject({ status: "pending", tries: 1, note: "later:guide/b\n依据核实过，缺发票类型" });
  });

  it("经验交给 wiki-writer 记成经验记忆；没给结论的退回再等一次，两次都没有就等材料更新", async () => {
    const app = await fresh();
    for (const i of [0, 1, 2]) {
      await task(app, { id: `rt${i}` });
      await distill.nominate(app, { userId: "owner", kind: "experience", conclusion: `第 ${i} 条做法`, taskId: `rt${i}`, origin: "backfill", space: "shop" });
    }
    const [batch] = await distill.scheduleDistill(app);
    const ids = batch.input.ids as string[];
    act = async (app, call, tool) => {
      expect(call.role).toBe("wiki-writer");
      expect(call.addTools).toEqual(expect.arrayContaining(["remember", "settle_nominations"]));
      expect(call.tools!.has("save_skill")).toBe(false);
      expect(call.system).not.toContain("## 查法写进技能");
      const m = await remember(app, { spaceId: "shop", kind: "experience", content: "查退款先看售后单", runId: call.runId });
      expect(await tool("settle_nominations", { items: [{ id: ids[0], decision: "written", result: ["mem:nope"] }] })).toContain("不在空间");
      await tool("settle_nominations", { items: [{ id: ids[0], decision: "written", result: [`mem:${m.id}`] }, { id: ids[1], decision: "rejected", note: "已经有人记过" }] });
    };
    await handle(app, "distill", batch.id);
    const status = (id: string) => one<{ status: string; tries: number }>(app.db, "select status, tries from distill_nominations where id = ?", id);
    expect((await status(ids[0]))?.status).toBe("written");
    expect((await status(ids[1]))?.status).toBe("rejected");
    expect(await status(ids[2])).toEqual({ status: "pending", tries: 1 });
    // Second time without a word: until what it cites changes.
    const again = await createRun(app, { userId: "owner", kind: "distill", spaceId: "shop", title: "再来", input: { ids: [ids[2]], group: "experience" } });
    act = async () => {};
    await handle(app, "distill", again.id);
    expect((await status(ids[2]))?.status).toBe("insufficient");
  });

  it("被纠正过的件：当时写的记忆退回记忆复核，说明是回扫；只退一次", async () => {
    const app = await fresh();
    const answer = await task(app, { id: "rt1", corrections: 1 });
    const m = await remember(app, { spaceId: "shop", kind: "fact", content: "退款页 UV 用订单表算", runId: answer });
    await run(app.db, "update memories set reviewed_at = ?, created_by = 'agent' where id = ?", ago(2), m.id);
    const sweep = await createRun(app, { userId: "owner", kind: "outcome-review", spaceId: "personal", title: "回扫" });
    await run(app.db, "update reply_tasks set run_id = ? where id = 'rt1'", sweep.id);
    const r = await distill.afterSweep(app, sweep.id);
    expect(r).toMatchObject({ tasks: 1, memories: 1 });
    const row = (await one<{ reviewed_at: string | null; review_note: string }>(app.db, "select reviewed_at, review_note from memories where id = ?", m.id))!;
    expect(row.reviewed_at).toBeNull();
    expect(row.review_note).toMatch(/^回扫 rt1：.*后来被纠正（用错了表）/);
    expect(await one(app.db, "select nominated_at is not null done from reply_tasks where id = 'rt1'")).toEqual({ done: 1 });
    await run(app.db, "update memories set reviewed_at = ? where id = ?", ago(0), m.id);
    expect((await distill.reviewCorrected(app, "rt1", "owner")).memories).toBe(0);
  });
});

describe("沉淀：事项收尾提名", () => {
  it("收尾运行能提名它收尾的事项，挂着的工作文件作为依据带上；别的事项不行", async () => {
    const app = await fresh();
    const { itemRoleTools } = await import("../../../src/context/items/item-role.ts");
    expect(itemRoleTools("item-settle", { checks: [] }).addTools).toContain("nominate_distill");
    expect(itemRoleTools("item-settle", { expiring: ["x"] } as never).addTools ?? []).not.toContain("nominate_distill");
    const { upsertItem } = await import("../../../src/context/items/store.ts");
    const item = await upsertItem(app, undefined, { spaceId: "shop", kind: "todo", title: "退款改造上线后看数" }, "user");
    const other = await upsertItem(app, undefined, { spaceId: "shop", kind: "todo", title: "别的事" }, "user");
    const file = await writeWorkFile(app, { spaceId: "shop", path: "数据/查数/2026-11-28 退款改造.md", text: "明细", links: { item: item.id } });
    const settle = await createRun(app, { userId: "owner", kind: "item-settle", spaceId: "shop", title: "收尾", input: { task: "", checks: [{ id: item.id, latestMs: 0 }] } });
    expect(await distill.nominatorOf(app, settle.id, { item: item.id })).toBe("item");
    await expect(() => distill.nominatorOf(app, settle.id, { item: other.id })).rejects.toThrow(/不在这次收尾/);
    const r = await distill.nominate(app, { userId: "owner", kind: "experience", itemId: item.id, origin: "item", conclusion: "改版上线后先对比新旧两边同口径的提交率" });
    const row = (await one<{ space_id: string; existing: string; refs: string }>(app.db, "select space_id, existing, refs from distill_nominations where id = ?", r.id))!;
    expect(row.space_id).toBe("shop");
    expect(JSON.parse(row.existing).files).toEqual([file.id]);
    expect(JSON.parse(row.refs)).toContain(`item:${item.id}`);
  });
});

describe("沉淀：以前回扫过的件补提名", () => {
  it("回扫没有要扫的回答时排补提名：最新的先，每天有上限，看过的不再看", async () => {
    const app = await fresh();
    for (let i = 0; i < 20; i++) await task(app, { id: `rt${String(i).padStart(2, "0")}`, hours: 40 + i });
    // Not before the owner started this part of the backlog.
    expect(await scheduleOutcomeReview(app)).toEqual([]);
    expect(await distill.backfillProgress(app)).toEqual({ all: 20, done: 0, started: false });
    expect((await distill.backlogEstimate(app)).tasks).toEqual({ waiting: 20, runs: 2, days: 1 });
    await distill.startBacklog(app, ["tasks"]);
    const [first] = await scheduleOutcomeReview(app);
    expect(first.input.nominate).toHaveLength(distill.BACKFILL_BATCH);
    expect((first.input.nominate as string[])[0]).toBe("rt00");
    // One at a time, as the sweep.
    expect(await scheduleOutcomeReview(app)).toEqual([]);
    act = async (_app, call, tool) => {
      expect(call.role).toBe("outcome-reviewer");
      expect(call.denyTools).toContain("review_reply_outcomes");
      expect(call.task).toContain("这次只提名");
      await tool("nominate_distill", { task: "rt03", kind: "knowledge", conclusion: "退款单状态的含义", detail: "OPEN 未提交、PENDING 审核中、DONE 已退款，按退款单表的 status 字段看" });
    };
    const out = await handle(app, "outcome-review", first.id) as Record<string, unknown>;
    expect(out).toMatchObject({ tasks: distill.BACKFILL_BATCH, nominated: 1 });
    await run(app.db, "update runs set status = 'done' where kind = 'outcome-review'");
    expect(await one(app.db, "select origin from distill_nominations")).toEqual({ origin: "backfill" });
    // The rest next, nothing twice.
    const [second] = await scheduleOutcomeReview(app);
    expect(second.input.nominate).toEqual(["rt15", "rt16", "rt17", "rt18", "rt19"]);
    expect(await distill.backfillProgress(app)).toEqual({ all: 20, done: 15, started: true });
    // The day's share.
    await run(app.db, "update runs set status = 'done' where kind = 'outcome-review'");
    for (let i = 0; i < distill.BACKFILL_RUNS_PER_DAY; i++) await createRun(app, { userId: "owner", kind: "outcome-review", spaceId: "personal", title: "x", input: { nominate: [] } });
    await run(app.db, "update runs set status = 'done' where kind = 'outcome-review'");
    expect(await scheduleOutcomeReview(app)).toEqual([]);
  });

  it("回扫一直有回答要扫时，补提名和回扫轮流排，直到当天的份额用完", async () => {
    const app = await fresh();
    for (let i = 0; i < 40; i++) await task(app, { id: `rt${String(i).padStart(2, "0")}`, hours: 40 + i });
    await distill.startBacklog(app, ["tasks"]);
    // An answer still waiting for the sweep.
    const waiting = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop", title: "新的回答" });
    await run(app.db, "update runs set status = 'done', created_at = ? where id = ?", ago(30), waiting.id);
    await run(app.db, "update reply_outcomes set at = ?, due_at = ?, swept_at = null where run_id = ?", ago(30), ago(24), waiting.id);
    if (!await one(app.db, "select 1 from reply_outcomes where run_id = ?", waiting.id))
      await run(app.db, "insert into reply_outcomes(run_id, at, due_at) values(?,?,?)", waiting.id, ago(30), ago(24));
    const kinds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const [next] = await scheduleOutcomeReview(app);
      kinds.push(next.input.nominate ? "backfill" : "sweep");
      await run(app.db, "update runs set status = 'done' where id = ?", next.id);
    }
    expect(kinds).toEqual(["sweep", "backfill", "sweep", "backfill"]);
  });

  it("重新补扫的件只补以前没提名过的类别", async () => {
    const app = await fresh();
    const answer = await task(app, { id: "rt1", hours: 40 });
    await distill.nominate(app, { userId: "owner", kind: "knowledge", conclusion: "退款单状态的含义", taskId: "rt1", origin: "backfill", runId: "r-old" });
    // Put back into the backfill (as after a new kind of nomination was added).
    await run(app.db, "update reply_tasks set nominated_at = null where id = 'rt1'");
    expect(await distill.backfillTask(app, ["rt1"])).toContain("以前已提名过：知识点");
    await expect(() => distill.nominate(app, { userId: "owner", kind: "knowledge", conclusion: "退款单状态的含义（再提）", taskId: "rt1", origin: "backfill", runId: "r-new" })).rejects.toThrow(/以前已经提名过「知识点」/);
    const method = await distill.nominate(app, { userId: "owner", kind: "method", conclusion: "退款失败先查售后后台的单据状态", taskId: "rt1", origin: "backfill", runId: "r-new", refs: [`run:${answer}`] });
    expect(method.status).toBe("pending");
    // The same run may still replace what it nominated.
    expect((await distill.nominate(app, { userId: "owner", kind: "method", conclusion: "退款失败先查售后后台的单据状态和时间", taskId: "rt1", origin: "backfill", runId: "r-new", refs: [`run:${answer}`] })).id).toBe(method.id);
  });
});

describe("数据口径条目", () => {
  it("同一件事发现两张新表时分开提名，换引号和大小写仍归到原条", async () => {
    const app = await fresh();
    await task(app, { id: "rt1" });
    const offer = (object: string) => distill.nominate(app, { userId: "owner", kind: "data", taskId: "rt1", origin: "backfill", object, conclusion: "按订单号去重统计" });
    const a = await offer("Sales.Orders"), b = await offer("archive.orders");
    expect(a.id).not.toBe(b.id);
    expect((await offer("`SALES`.`ORDERS`")).id).toBe(a.id);
  });

  it("表的完整名称不区分大小写，短名和业务别名只能列候选，条目和目录不能追加", async () => {
    const app = await fresh();
    expect(definitionKey("db.Refund_Orders")).toBe("db.refund_orders");
    expect(definitionKey("「refund_orders」")).toBe("refund_orders");
    expect(definitionKey("v1.2")).toBe("v1.2");
    const firstVersion = await writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/refund_orders.md", text: "# db.refund_orders\n\n- 系统：数仓\n- 种类：表\n- 别名：退款单表\n- 最近确认：2026-11-20\n" });
    await expect(() => writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/DB.REFUND_ORDERS.md", text: "# DB.REFUND_ORDERS\n- 种类：表\n" })).rejects.toThrow(/已经有口径条目.*refund_orders/);
    expect(await findDefinition(app, ["shop"], "退款单表", "owner")).toBeNull();
    await expect(() => writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/refund_orders.md", text: "补一句", mode: "append" })).rejects.toThrow(/不追加/);
    await expect(() => writeWorkFile(app, { spaceId: "shop", path: "数据/数源目录.md".replace("数源", "数据源"), text: "## 11 月 27 日核验补充", mode: "append" })).rejects.toThrow(/不追加/);
    // Dropping an alias cannot by itself re-confirm the facts. A substantive revision still replaces the same entry.
    const next = { base: firstVersion.revision, spaceId: "shop", path: "数据/口径/数仓/refund_orders.md", text: "# db.refund_orders\n\n- 系统：数仓\n- 种类：表\n- 最近确认：2026-12-01\n" };
    await expect(writeWorkFile(app, next)).rejects.toThrow("保留原来的最近确认");
    await writeWorkFile(app, { ...next, text: next.text + "\n## 怎么查\n按退款单号去重。" });
    const [d] = await listDefinitions(app, ["shop"], "owner");
    expect(d).toMatchObject({ system: "数仓", object: "db.refund_orders", kind: "表", lastConfirmed: "2026-12-01", uses: 0 });
    expect((await findDefinition(app, ["shop"], "DB.Refund_Orders", "owner"))?.id).toBe(d.id);
  });

  it("只有查过数或建过目录的空间才有口径的说明；查数记录和整理读到的定义先进核查线索，核查后带草稿提名，写作复核", async () => {
    const app = await fresh();
    expect(await dataActive(app, ["shop"])).toBe(false);
    const common = readFileSync(roleFile("_common"), "utf8");
    const tools = new Set(["write_file", "search"]);
    expect(toolSections(common, tools, true, sceneWords({ chat: true }, tools))).not.toContain("查数前看口径");
    const answer = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop", title: "退款申请 UV" });
    await run(app.db, "insert into data_queries(id, task_id, run_id, space_id, question, definition, sources, result, at, updated_at) values('dq1', null, ?, 'shop', '上周退款申请 UV', '按 user_id 去重', '[\"埋点平台 refund_apply\"]', '1284', ?, ?)", answer.id, ago(30), ago(30));
    expect(await dataActive(app, ["shop"])).toBe(true);
    expect(await dataActive(app, ["personal"])).toBe(false);
    expect(toolSections(common, tools, true, sceneWords({ chat: true, data: true }, tools))).toContain("查数前看口径");
    // A lookup recorded before nominating first ran here waits for the owner's go.
    await run(app.db, "update data_queries set at = '2026-01-01T00:00:00.000Z' where id = 'dq1'");
    // A nomination the host once made of a lookup, one each, goes back to the leads.
    await run(app.db, `insert into data_queries(id, task_id, run_id, space_id, question, definition, sources, result, at, updated_at) values('dq0', null, ?, 'shop', '退款单数', '', '["数仓 refund_orders"]', '', ?, ?)`, answer.id, ago(50), ago(50));
    await distill.nominate(app, { userId: "owner", kind: "data", origin: "queries", queryId: "dq0", space: "shop", conclusion: "退款单数；口径：无", object: "数仓 refund_orders" });
    expect(await distill.queueLeads(app)).toBe(0);
    expect(await one(app.db, "select count(*) n from distill_nominations")).toEqual({ n: 0 });
    expect((await distill.backlogEstimate(app)).lookups).toEqual({ waiting: 2, batches: 1 });
    await distill.startBacklog(app, ["lookups"]);
    expect(await distill.queueLeads(app)).toBe(2);
    expect(await distill.queueLeads(app)).toBe(0);
    await run(app.db, `insert into distill_leads(id,kind,ref_id,space_id,object,created_at) values
      ('other-file','file','file-ref','shop','工作文件',?),('other-miss','miss','miss-ref','shop','检索线索',?)`, ago(1), ago(1));
    expect((await distill.backlogEstimate(app)).lookups).toEqual({ waiting: 2, batches: 1 });
    await run(app.db, "delete from distill_leads where id in ('other-file','other-miss')");
    // A lookup recorded after the change is the sweep's to nominate: not a lead.
    await run(app.db, `insert into data_queries(id, task_id, run_id, space_id, question, definition, sources, result, at, updated_at) values('dq2', null, ?, 'shop', '今天退款数', '', '[]', '', ?, ?)`, answer.id, new Date(Date.now() + 1000).toISOString(), new Date().toISOString());
    // A definition 整理 left as a finding before it nominated them itself: its lead is still looked into, no new one is queued.
    const doc = await writeWorkFile(app, { spaceId: "shop", path: "notes/埋点说明.md", text: "# 埋点说明\n\nrefund_apply：用户点“申请退款”时上报，user_id 必填。\n" });
    await run(app.db, `insert into source_findings(id, source_id, kind, topic, summary, refs, "by", created_at, updated_at) values('sf1', ?, 'definition', 'refund_apply', 'refund_apply 在点申请退款时上报', ?, 'ingest', ?, ?)`, doc.id, JSON.stringify([`src:${doc.id}#L3-L3`]), ago(2), ago(2));
    expect(await distill.queueLeads(app)).toBe(0);
    await run(app.db, "insert into distill_leads(id, kind, ref_id, space_id, object, created_at) values('dl-old', 'finding', 'sf1', 'shop', 'refund_apply', ?)", ago(2));
    const leads = await all<{ id: string; kind: string; ref_id: string }>(app.db, "select id, kind, ref_id from distill_leads order by kind, ref_id");
    expect(leads.map((l) => `${l.kind}:${l.ref_id}`)).toEqual(["finding:sf1", "query:dq0", "query:dq1"]);
    // An entry already there for one object.
    await writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/refund_orders.md", text: "# db.refund_orders\n\n- 系统：数仓\n- 种类：表\n- 最近确认：2026-11-20\n" });
    const entry = (await findDefinition(app, ["shop"], "db.refund_orders", "owner"))!;
    // The check: one at a time, with the leads, the entries and what each lead was.
    const [check] = await distill.scheduleDistill(app);
    expect(check.kind).toBe("distill-scout");
    expect((await distill.scheduleScout(app)).length).toBe(0);
    const id = (kind: string, ref: string) => leads.find((l) => l.kind === kind && l.ref_id === ref)!.id;
    act = async (_app, call, tool) => {
      expect(call.role).toBe("distill-scout");
      expect(call.task).toContain(`src:${entry.id}`);
      expect(call.task).toContain("上周退款申请 UV");
      expect(call.task).toContain(`run:${answer.id}`);
      expect(call.task).toContain("refund_apply 在点申请退款时上报");
      // A new object for something that has an entry is refused with the entry to change.
      expect(await tool("nominate_distill", { kind: "data", object: "DB.REFUND_ORDERS", conclusion: "退款单表按状态计数", detail: "退款单数按 status != CANCELLED 计数，按 refund_id 去重", leads: [id("query", "dq0")] })).toContain(`target 填 src:${entry.id}`);
      expect(await tool("nominate_distill", { kind: "data", object: "refund_apply", conclusion: "refund_apply 是申请退款的点击事件", detail: "系统：埋点平台；种类：事件；点“申请退款”时上报；UV 按 user_id 去重", refs: [`src:${doc.id}#L3-L3`] })).toContain("leads 写");
      expect(await tool("nominate_distill", { kind: "data", object: "refund_apply", conclusion: "refund_apply 是申请退款的点击事件", detail: "系统：埋点平台；种类：事件；点“申请退款”时上报；UV 按 user_id 去重", refs: [`src:${doc.id}#L3-L3`], leads: [id("finding", "sf1"), id("query", "dq1")] })).toContain("待写");
      expect(await tool("settle_leads", { leads: [{ id: id("query", "dq0"), outcome: "covered", note: `src:${entry.id} 已写清` }] })).toContain("这次的线索都有结论了");
    };
    expect(await handle(app, "distill-scout", check.id)).toMatchObject({ leads: 3, nominated: 2, covered: 1 });
    const nom = (await one<{ id: string; origin: string; object: string; detail: string; target: string | null }>(app.db, "select id, origin, object, detail, target from distill_nominations"))!;
    expect(nom).toMatchObject({ origin: "scout", object: "refund_apply", target: null });
    expect(await one(app.db, "select count(*) n from distill_leads where nomination = ?", nom.id)).toEqual({ n: 2 });
    await run(app.db, "update runs set status = 'done' where id = ?", check.id);
    // The data batch goes to the writer with the draft to check, and the catalog's dated sections to fold in.
    await writeWorkFile(app, { spaceId: "shop", path: "数据/数据源目录.md", text: "# 目录\n\n## 埋点平台\n\n## 11 月 27 日取数核验补充\n- refund_apply 按 user_id\n" });
    await run(app.db, "update distill_nominations set created_at = ?", ago(72));
    const [batch] = (await distill.scheduleDistill(app)).filter((r) => r.kind === "distill");
    expect(batch.input.group).toBe("data");
    act = async (_app, call, tool) => {
      expect(call.role).toBe("wiki-writer");
      expect(call.task).toContain("你复核");
      expect(call.task).toContain("提名的一方写的草稿");
      expect(call.task).toContain("按日期追加的补充");
      expect(call.tools!.has("save_skill")).toBe(false);
      expect(call.task).toContain("11 月 27 日取数核验补充");
      const r = await tool("write_file", { path: "数据/口径/埋点平台/refund_apply.md", content: "# refund_apply\n\n- 系统：埋点平台\n- 种类：事件\n- 最近确认：2026-12-03\n" });
      const fid = /src:(\S+?)（/.exec(r)![1];
      await tool("settle_nominations", { items: [{ id: (batch.input.ids as string[])[0], decision: "written", result: [`src:${fid}`] }] });
    };
    await handle(app, "distill", batch.id);
    expect(await one(app.db, "select status from distill_nominations")).toEqual({ status: "written" });
    // An entry is a result: searched.
    expect((await search(app, "refund_apply", { userId: "owner", spaces: ["shop"] })).some((h) => h.title?.includes("refund_apply"))).toBe(true);
  });

  it("核查没给结论的线索再等一次，两次都没有就放下", async () => {
    const app = await fresh();
    await distill.startBacklog(app, ["lookups"]);
    const answer = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop", title: "x" });
    await run(app.db, `insert into data_queries(id, task_id, run_id, space_id, question, definition, sources, result, at, updated_at) values('dq1', null, ?, 'shop', '退款数', '', '[]', '', ?, ?)`, answer.id, ago(30), ago(30));
    await distill.queueLeads(app);
    for (let i = 0; i < 2; i++) {
      const [check] = await distill.scheduleScout(app);
      expect(check.kind).toBe("distill-scout");
      await handle(app, "distill-scout", check.id);
      await run(app.db, "update runs set status = 'done' where id = ?", check.id);
    }
    await distill.settleScouts(app);
    expect(await one(app.db, "select outcome, tries from distill_leads")).toEqual({ outcome: "skipped", tries: 2 });
    expect(await distill.scheduleScout(app)).toEqual([]);
  });
});

describe("日常运行发现缺的或过时的就提名", () => {
  it("要改的那一份必须存在；已有条目的对象不能当新的提；同一份的提名并成一条；一次运行有上限", async () => {
    const app = await fresh();
    const { callTool, issueToolToken, toolContextForToken } = await import("../../../src/agents/tools.ts");
    const entry = await writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/refund_orders.md", text: "# db.refund_orders\n\n- 系统：数仓\n- 种类：表\n- 最近确认：2026-11-20\n" });
    const ask = async (title: string) => {
      const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop", title });
      return { id: r.id, ctx: (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: r.id, actor: "agent", role: "assistant", spaceId: "shop", spaces: ["shop"], tools: null })))! };
    };
    const a = await ask("退款单数");
    const draft = "status 新增 PARTIAL（部分退款），计数时要算进已退款；按 refund_id 去重";
    expect((await callTool(a.ctx, "nominate_distill", { kind: "data", conclusion: "退款单数", detail: draft })).text).toContain("object");
    expect((await callTool(a.ctx, "nominate_distill", { kind: "data", object: "DB.Refund_Orders", conclusion: "退款单多了部分退款", detail: draft })).text).toContain(`target 填 src:${entry.id}`);
    expect((await callTool(a.ctx, "nominate_distill", { kind: "data", target: "src:nope", conclusion: "退款单多了部分退款", detail: draft })).text).toContain("没有工作文件");
    expect((await callTool(a.ctx, "nominate_distill", { kind: "case", target: `src:${entry.id}`, conclusion: "退款单多了部分退款", detail: draft })).text).toContain("page:");
    expect((await callTool(a.ctx, "nominate_distill", { kind: "knowledge", target: "page:guides/退款", conclusion: "退款流程", detail: draft })).text).toContain("没有页面");
    expect((await callTool(a.ctx, "nominate_distill", { kind: "data", target: `src:${entry.id}`, conclusion: "退款单多了部分退款", detail: "太短" })).text).toContain("detail");
    expect((await callTool(a.ctx, "nominate_distill", { kind: "data", target: `src:${entry.id}`, conclusion: "退款单多了部分退款", detail: draft })).text).toContain("待写");
    const row = (await one<{ origin: string; target: string; detail: string; refs: string; space_id: string }>(app.db, "select origin, target, detail, refs, space_id from distill_nominations"))!;
    expect(row).toMatchObject({ origin: "run", target: `src:${entry.id}`, detail: draft, space_id: "shop" });
    expect(JSON.parse(row.refs)).toContain(`run:${a.id}`);
    // Another run on the same entry: one nomination with both drafts and both runs.
    const b = await ask("退款单数又问");
    expect((await callTool(b.ctx, "nominate_distill", { kind: "data", target: `src:${entry.id}`, conclusion: "PARTIAL 也算已退款", detail: "PARTIAL 的金额按 refund_amount 算，不按订单金额" })).text).toContain("待写");
    const merged = await all<{ detail: string; refs: string }>(app.db, "select detail, refs from distill_nominations");
    expect(merged).toHaveLength(1);
    expect(merged[0].detail).toContain("另一次提名");
    expect(merged[0].detail).toContain(draft);
    expect(JSON.parse(merged[0].refs)).toEqual(expect.arrayContaining([`run:${a.id}`, `run:${b.id}`]));
    // A work file that is not an entry, as kind file; and the cap of one everyday run.
    const plan = await writeWorkFile(app, { spaceId: "shop", path: "plans/退款改造.md", text: "# 退款改造\n\n- 第一步：改状态机\n" });
    const c = await ask("很多");
    for (let i = 0; i < 5; i++) expect((await callTool(c.ctx, "nominate_distill", { kind: "data", object: `obj_${i}`, conclusion: `对象 ${i}`, detail: `obj_${i} 是一张示例表，按 id 去重，字段 a 表示状态` })).text).toContain("待写");
    expect((await callTool(c.ctx, "nominate_distill", { kind: "file", target: `src:${plan.id}`, conclusion: "计划过时", detail: "第一步已完成，改成第二步：迁移历史退款单" })).text).toContain("已经提名了 5 条");
    expect((await callTool(b.ctx, "nominate_distill", { kind: "file", target: `src:${plan.id}`, conclusion: "计划过时", detail: "第一步已完成，改成第二步：迁移历史退款单" })).text).toContain("待写");
  });
});

describe("工作文件：成果和过程记录", () => {
  it("过程记录不进普通检索，能按 id 打开、能被引用；没被引用的过期，被引用的不过期", async () => {
    const app = await fresh();
    expect(processByDefault("数据/查数/2026-11-20 退款.md", 100)).toBe(true);
    expect(processByDefault("weekly/2026-11-20.md", 60_000)).toBe(true);
    expect(processByDefault("weekly/2026-11-20.md", 2_000)).toBe(false);
    expect(processByDefault("报告/退款改造复盘.md", 80_000)).toBe(false);
    const log = await writeWorkFile(app, { spaceId: "shop", path: "数据/查数/2026-11-20 退款明细.md", text: "退款明细 共 1284 个 UID 浮光掠影" });
    const report = await writeWorkFile(app, { spaceId: "shop", path: "报告/退款改造.md", text: "退款改造的结论 浮光掠影" });
    expect(log.process).toBe(true);
    expect(report.process).toBe(false);
    expect(log.expiresAt).not.toBeNull();
    expect(report.expiresAt).toBeNull();
    const hits = await search(app, "浮光掠影", { userId: "owner", spaces: ["shop"] });
    expect(hits.map((h) => h.sourceId ?? h.id)).not.toContain(log.id);
    expect(hits.length).toBeGreaterThan(0);
    expect((await search(app, "浮光掠影", { userId: "owner", spaces: ["shop"], includeIgnored: true })).some((h) => (h.sourceId ?? h.id) === log.id)).toBe(true);
    // Said otherwise by its writer: a result after all, searched, no expiry of its own.
    const kept = await writeWorkFile(app, { spaceId: "shop", path: "数据/查数/2026-11-21 汇总.md", text: "汇总", process: false });
    expect(kept.process).toBe(false);
    expect(await one(app.db, "select attention from sources where id = ?", kept.id)).toEqual({ attention: null });
    // The owner's own level is never overwritten.
    await run(app.db, "update sources set attention = 'focus', attention_by = 'owner' where id = ?", log.id);
    await writeWorkFile(app, { base: log.revision, spaceId: "shop", path: "数据/查数/2026-11-20 退款明细.md", text: "退款明细 第二版" });
    expect(await one(app.db, "select attention, attention_by from sources where id = ?", log.id)).toEqual({ attention: "focus", attention_by: "owner" });
    // Expiry: a cited one is kept.
    const other = await writeWorkFile(app, { spaceId: "shop", path: "数据/采集/2026-11-01.md", text: "采集" });
    await run(app.db, "insert into source_cites(source_id, ref, kind, at) values(?, 'page:shop/x', 'page', ?)", log.id, ago(1));
    const later = new Date(Date.now() + 40 * 86400_000).toISOString();
    expect(await expireWorkFiles(app, later)).toBe(1);
    expect(await one(app.db, "select deleted_at is not null gone from sources where id = ?", other.id)).toEqual({ gone: 1 });
    expect(await one(app.db, "select deleted_at is null alive, json_extract(meta, '$.expiresAt') exp from sources where id = ?", log.id)).toEqual({ alive: 1, exp: null });
  });

  it("已有的工作文件归一次类：先看、再改、能整个退回；本人定过级别的不动，跑两次不重复", async () => {
    const app = await fresh();
    const ids = [
      (await writeWorkFile(app, { spaceId: "shop", path: "报告/a.md", text: "成果" })).id,
      (await writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/t.md", text: "# t\n" })).id,
      (await writeWorkFile(app, { spaceId: "shop", path: "logs/2026-11-20.md", text: "x".repeat(60_000) })).id,
      (await writeWorkFile(app, { spaceId: "shop", path: "logs/2026-11-21.md", text: "y".repeat(60_000) })).id,
    ];
    // As files written before process records existed: no level, no flag.
    await run(app.db, "update sources set attention = null, attention_by = null, meta = json_remove(meta, '$.process', '$.keep', '$.expiresAt') where kind = 'work'");
    await run(app.db, "update sources set attention = 'normal', attention_by = 'owner' where id = ?", ids[3]);
    const preview = await fileWorkRecords(app);
    expect(preview).toMatchObject({ files: 4, process: 2, ownLevel: 1, changed: 1 });
    expect(await one(app.db, "select attention from sources where id = ?", ids[2])).toEqual({ attention: null });
    expect(await fileWorkRecords(app, { apply: true })).toMatchObject({ changed: 1 });
    expect(await one(app.db, "select attention, attention_by, json_extract(meta, '$.process') p from sources where id = ?", ids[2])).toEqual({ attention: "ignore", attention_by: "rule", p: 1 });
    expect(await fileWorkRecords(app, { apply: true })).toMatchObject({ changed: 0, already: 1 });
    expect(await one(app.db, "select attention from sources where id = ?", ids[3])).toEqual({ attention: "normal" });
    expect(await undoWorkRecords(app)).toMatchObject({ undone: 1 });
    expect(await one(app.db, "select attention, json_extract(meta, '$.process') p, json_extract(meta, '$.expiresAt') e from sources where id = ?", ids[2])).toEqual({ attention: null, p: null, e: null });
    expect(await undoWorkRecords(app)).toMatchObject({ undone: 0, rows: 0 });
    // On the patrol: once per data directory.
    const { fileWorkRecordsOnce } = await import("../../../src/context/sources/work.ts");
    expect(await fileWorkRecordsOnce(app, false)).toBeNull();
    expect(await one(app.db, "select attention from sources where id = ?", ids[2])).toEqual({ attention: null });
    expect(await fileWorkRecordsOnce(app, true)).toMatchObject({ changed: 1 });
    expect(await fileWorkRecordsOnce(app, true)).toBeNull();
  });
});

describe("核查以前写的工作文件", () => {
  it("已有的工作文件一次排进核查：几份并排跑，一份能提几条；运行失败不算没结论，失败太多次才放下", async () => {
    const app = await fresh();
    const plan = await writeWorkFile(app, { spaceId: "shop", path: "plans/退款改造.md", text: "# 退款改造\n\n- 第一步：改状态机（负责人小王）\n- 退款单表 refund_orders 按 refund_id 去重\n" });
    for (let i = 0; i < 20; i++) await writeWorkFile(app, { spaceId: "shop", path: `oncall/2026-11-${String(i + 1).padStart(2, "0")} 值班.md`, text: `# 值班 ${i}\n\n没有告警。\n` });
    await distill.queueLeads(app);
    expect(await one(app.db, "select count(*) n from distill_leads where kind = 'file'")).toEqual({ n: 21 });
    // Written after: a run that knows what it is wrote it, not a lead.
    await writeWorkFile(app, { spaceId: "shop", path: "plans/新计划.md", text: "# 新计划\n" });
    expect(await distill.queueLeads(app)).toBe(0);
    // Side by side, so many leads each.
    const runs = await distill.scheduleScout(app);
    const spec = distill.SCOUTS.find((s) => s.kind === "file-scout")!;
    expect(runs.map((r) => r.kind)).toEqual(Array(3).fill("file-scout"));
    expect((runs[0].input.leads as string[]).length).toBe(spec.batch);
    expect(await distill.scheduleScout(app)).toEqual([]);
    const leadOf = async (src: string) => (await one<{ id: string; run_id: string }>(app.db, "select id, run_id from distill_leads where kind = 'file' and ref_id = ?", src))!;
    const planLead = await leadOf(plan.id);
    const mine = runs.find((r) => r.id === planLead.run_id)!;
    act = async (_app, call, tool) => {
      expect(call.role).toBe("file-scout");
      expect(call.task).toContain(`src:${plan.id} plans/退款改造.md`);
      // One file, two nominations: the plan itself, and a definition it holds.
      expect(await tool("nominate_distill", { kind: "file", target: `src:${plan.id}`, conclusion: "第一步已做完", detail: "第一步改状态机已上线，计划改成第二步：迁移历史退款单", refs: [`src:${plan.id}#L3-L3`], leads: [planLead.id] })).toContain("待写");
      expect(await tool("nominate_distill", { kind: "data", object: "refund_orders", conclusion: "退款单表按 refund_id 去重", detail: "系统：数仓；种类：表；按 refund_id 去重，一单多次退款各算一条", refs: [`src:${plan.id}#L4-L4`], leads: [planLead.id] })).toContain("待写");
      const rest = (await all<{ id: string }>(app.db, "select id from distill_leads where run_id = ? and outcome is null", mine.id)).map((l) => ({ id: l.id, outcome: "nothing", note: "值班流水，没有告警，没什么要留" }));
      expect(await tool("settle_leads", { leads: rest })).toContain("这次的线索都有结论了");
    };
    const size = (mine.input.leads as string[]).length;
    expect(await handle(app, "file-scout", mine.id)).toMatchObject({ leads: size, nominated: 1, nothing: size - 1 });
    expect(await all(app.db, "select kind, origin from distill_nominations order by kind")).toEqual([{ kind: "data", origin: "scout" }, { kind: "file", origin: "scout" }]);
    // The other two broke off: their leads wait again without counting as said nothing.
    for (const r of runs.filter((r) => r !== mine)) await run(app.db, "update runs set status = 'failed' where id = ?", r.id);
    await run(app.db, "update runs set status = 'done' where id = ?", mine.id);
    await distill.settleScouts(app);
    expect(await one(app.db, "select count(*) n, max(tries) tries, max(failures) failures from distill_leads where outcome is null and run_id is null")).toEqual({ n: 21 - size, tries: 0, failures: 1 });
    // Failing again and again gives up.
    const failed = runs.find((r) => r !== mine)!.id;
    for (let i = 0; i < 4; i++) {
      await run(app.db, "update distill_leads set run_id = ? where outcome is null", failed);
      await distill.settleScouts(app);
    }
    expect(await one(app.db, "select count(*) n, max(note) note from distill_leads where outcome = 'skipped'")).toEqual({ n: 21 - size, note: "核查运行失败了 5 次" });
  });
});
