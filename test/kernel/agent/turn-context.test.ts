import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createRun, runEvents, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { resolveTurn } from "../../../src/kernel/agent/session/turn-context.ts";
import { addLocalMaterials, removeMaterials } from "../../../src/context/items/work/materials.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { settleChange } from "../../../src/loops/flows/follow/index.ts";
import { addChange } from "../../../src/context/items/changes/changes.ts";
import { defineMetric } from "../../../src/context/metrics/metrics.ts";
import { one, run, dbTurn } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";

describe("当轮事项", async () => {
  const home = mkdtempSync(join(tmpdir(), "turn-context-"));
  const prompts = join(home, "prompts");
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "echo", profiles: [{ id: "echo", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_PROMPT_LOG: prompts } }] },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => { await releaseAll(); await server.close(); });
  const ask = (body: Record<string, unknown>) => fetch(app.baseUrl + "/api/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "进展如何？", ...body }) });

  it("只把打分结果当线索，已关联事项按最近活动选", async () => {
    const thread = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const r = await createRun(app, { userId: "owner", kind: "ask", title: "讨论", input: { conversationId: thread.id }, notBefore: new Date(Date.now() + 60_000).toISOString() });
    const first = await upsertItem(app, undefined, { title: "核对退款运费 PAY-1234" });
    const second = await upsertItem(app, undefined, { title: "核对退款规则" });
    await addMessage(app, thread.id, "user", "PAY-1234 核对退款运费");
    const resolve = async () => (await resolveTurn(app, r.id, thread, [], "owner")).context;
    expect((await resolve()).item).toBeUndefined();
    expect((await resolve()).candidates.map(c => c.itemId)).toContain(first.id);
    for (const i of [first, second]) await addLocalMaterials(app, i.id, [{ kind: "conversation", ref: thread.id }], "owner");
    await run(app.db, "update items set updated_at='2000-01-01' where id=?", first.id);
    expect(await resolve()).toMatchObject({ item: { id: second.id, via: "linked" }, candidates: [{ itemId: first.id, reason: "这个会话也挂在它上面" }] });
  });

  it("只读事项记在会话侧；从事项移除会话后清除显式绑定", async () => {
    const user = await createUser(app, { name: "示例成员" });
    const space = await createSpace(app, { id: "sample", name: "示例项目" });
    await addMember(app, space.id, user.id, "reader");
    const item = await upsertItem(app, undefined, { title: "项目验收", kind: "line", spaceId: space.id, userId: user.id });
    const response = await fetch(app.baseUrl + "/api/ask", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + await createApiToken(app, user.id, "测试") }, body: JSON.stringify({ itemId: item.id, text: "进展如何？" }) });
    expect(response.status).toBe(200);
    const q = await response.json();
    const r = await waitForRun(app, q.runId);
    expect(r.output.turnContext).toMatchObject({ item: { id: item.id } });
    expect(await one(app.db, "select 1 from item_materials where item_id=?", item.id)).toBeUndefined();

    const mine = await upsertItem(app, undefined, { title: "单独一条线", kind: "line" });
    const first = await (await ask({ itemId: mine.id })).json();
    await waitForRun(app, first.runId);
    await removeMaterials(app, mine.id, ["conversation:" + first.conversationId], "owner");
    const next = await (await ask({ conversationId: first.conversationId })).json();
    expect((await waitForRun(app, next.runId)).output.turnContext).not.toHaveProperty("item");
  });

  it("从旧工作会话所对应的交办材料识别事项", async () => {
    const root = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
    const child = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal", parentId: root.id });
    const parked = (conversationId: string) => createRun(app, { kind: "ask", title: "交办", userId: "owner", input: { conversationId }, notBefore: new Date(Date.now() + 60_000).toISOString() });
    const assignment = await parked(root.id);
    await run(app.db, "update runs set output=? where id=?", JSON.stringify({ agentWork: { workConversationId: child.id } }), assignment.id);
    const item = await upsertItem(app, undefined, { title: "交付检查" });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: assignment.id }], "owner");
    expect((await resolveTurn(app, (await parked(child.id)).id, child, [], "owner")).context.item).toEqual({ id: item.id, title: item.title, via: "explicit" });
  });

  it("本人当轮的新事项、关键变化和进展默认归线，空 parent、候选和后台保留原行为", async () => {
    const line = await upsertItem(app, undefined, { title: "配送改造", kind: "line" });
    const q = await (await ask({ itemId: line.id })).json();
    const r = await waitForRun(app, q.runId);
    const ctx = { app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner" };
    const create = async (runId: string, args: Record<string, unknown>) => {
      const result = await callTool({ ...ctx, runId }, "upsert_item", args);
      expect(result.isError, result.text).toBe(false);
      return (await one<{ parent_id: string | null }>(app.db, "select parent_id from items where title=?", String(args.title)))!.parent_id;
    };
    expect(await create(r.id, { title: "补上配送验收" })).toBe(line.id);
    expect(await create(r.id, { title: "独立的提醒", parent: null })).toBeNull();
    expect(await create(r.id, { title: "新的工作线", kind: "line" })).toBeNull();
    const note = await callTool(ctx, "upsert_item", { note: "配送验收已定", change_type: "decision" });
    expect(note.isError, note.text).toBe(false);
    expect(await one(app.db, "select item_id from item_changes where summary='配送验收已定'")).toEqual({ item_id: line.id });
    expect(await one(app.db, "select item_id from item_events where text='配送验收已定'")).toEqual({ item_id: line.id });
    const m = await defineMetric(app, { name: "配送耗时", baseline: 10, query: "配送记录" });
    const metric = await callTool(ctx, "metric_record", { metric: m.id, points: [{ value: 20 }] });
    expect(metric.isError, metric.text).toBe(false);
    expect(await one(app.db, "select item_id from item_changes where origin='metric'")).toEqual({ item_id: line.id });
    const guessed = await (await ask({ text: "配送改造，配送验收如何了？" })).json();
    const g = await waitForRun(app, guessed.runId);
    expect(g.output.turnContext).not.toHaveProperty("item");
    expect(await create(g.id, { title: "候选线索旁的新事项" })).toBeNull();
    const background = await dbTurn(async () => {
      const background = await createRun(app, { userId: "owner", kind: "agent", title: "后台", input: {}, notBefore: new Date(Date.now() + 60_000).toISOString() });
      await run(app.db, "update runs set output=? where id=?", JSON.stringify(r.output), background.id);
      return background;
    });
    const bg = await callTool({ ...ctx, runId: background.id, approved: true }, "upsert_item", { title: "后台事项" });
    expect(bg.isError, bg.text).toBe(false);
    expect(await one(app.db, "select parent_id from items where title='后台事项'")).toEqual({ parent_id: null });
  });

  it("从工作线提问时读取现状、下一步、待定变化、当前越过门槛的指标和关注", async () => {
    const line = await upsertItem(app, undefined, { kind: "line", title: "退款联调" });
    const at = new Date().toISOString();
    await run(app.db, "update items set now=? where id=?", JSON.stringify({ text: "退款接口已联通，正在核对运费。", at, people: [], weeks: [] }), line.id);
    await run(app.db, "insert into item_next(id,item_id,text,created_at,updated_at) values(?,?,?,?,?)", "next-demo", line.id, "核对部分退款的运费", at, at);
    const change = await addChange(app, { itemId: line.id, summary: "部分退款是否退运费", type: "scope", origin: "owner" });
    await run(app.db, "update item_changes set status='asked' where id=?", change);
    await addChange(app, { itemId: line.id, summary: "测试订单已完成退款", type: "result", origin: "owner" });
    const m = await defineMetric(app, { name: "重试次数", itemId: line.id, baseline: 10, query: "退款记录" });
    await run(app.db, "insert into metric_points(metric_id,at,value,created_at) values(?,?,?,?)", m.id, at, 15, at);
    await saveContext(app, { kind: "item", itemId: line.id, name: "退款验收", note: "跟进运费口径。" });
    const q = await (await ask({ itemId: line.id })).json();
    const r = await waitForRun(app, q.runId);
    expect(r.status).toBe("done");
    const prompt = JSON.parse(readFileSync(prompts, "utf8").trim().split("\n").at(-1)!) as string;
    for (const text of ["正在核对运费", "下一步 · 核对", "[范围] 部分退款", "[结果] 测试订单", "越过门槛 · 重试次数：15", "跟进运费口径。", `read_item(${line.id})`]) expect(prompt).toContain(text);
  });

  it("否决改期后在同一工作线追问，材料明确标出否决结果", async () => {
    const line = await upsertItem(app, undefined, { kind: "line", title: "项目验收" });
    await saveContext(app, { kind: "item", itemId: line.id, name: "验收进展" });
    const at = new Date().toISOString();
    await run(app.db, "insert into item_changes(id,item_id,at,type,summary,due,refs,run_id,updated_at) values('deadline-demo',?,?,'deadline','验收延期到周五','2026-12-04','[]','demo',?)", line.id, at, at);
    // A background run can append another prompt before either wait returns.
    const askedPrompt = (text: string) => readFileSync(prompts, "utf8").trim().split("\n").map(l => JSON.parse(l) as string).findLast(p => p.includes(text));
    const question = "验收是否改期了？";
    const q = await (await ask({ itemId: line.id, text: question })).json();
    await waitForRun(app, q.runId);
    expect(askedPrompt(question)).toMatch(/近期变化（改期待定） · .*? \[截止\] 验收延期到周五/);
    await run(app.db, "update item_changes set status='asked' where id='deadline-demo'");
    await settleChange(app, line.id, "deadline-demo", "dismiss", "owner");
    const follow = await (await ask({ conversationId: q.conversationId, text: "最新安排是什么？" })).json();
    await waitForRun(app, follow.runId);
    expect(askedPrompt("最新安排是什么？")).toMatch(/近期变化（已否决） · .*? \[截止\] 验收延期到周五/);
  });

  it("提问入口拒绝别人的事项，新会话持续记住入口事项", async () => {
    const user = await createUser(app, { name: "成员甲" });
    const other = await upsertItem(app, undefined, { title: "成员的事项", userId: user.id });
    expect((await ask({ itemId: other.id })).status).toBe(403);
    const line = await upsertItem(app, undefined, { title: "退款改造", kind: "line" });
    await writePage(app, "personal", "state/work", { meta: { title: "工作近况" }, body: "## 摘要\n\n全局周报摘要" }, { actor: "user" });
    const latest = () => JSON.parse(readFileSync(prompts, "utf8").trim().split("\n").at(-1)!) as string;
    const first = await (await ask({ itemId: line.id })).json();
    const r = await waitForRun(app, first.runId);
    expect(r.status).toBe("done");
    expect(r.output.turnContext).toMatchObject({ item: { id: line.id, via: "explicit" } });
    expect(latest()).toContain("# 这一轮在说的事\n工作线《退款改造》 · 进行中");
    expect(latest()).not.toContain("全局周报摘要");
    const second = await (await ask({ conversationId: first.conversationId })).json();
    expect((await waitForRun(app, second.runId)).output.turnContext).toMatchObject({ item: { id: line.id } });
    expect(latest()).not.toContain("# 这一轮在说的事");
    // Each person's turns are counted on their own session (agents/person-sessions.ts).
    await run(app.db, "update conversation_sessions set turns=20 where conversation_id=?", first.conversationId);
    const refresh = await (await ask({ conversationId: first.conversationId })).json();
    await waitForRun(app, refresh.runId);
    expect(latest()).toContain("# 这一轮在说的事");
    app.config.sessions.turnContextChars = 256;
    await run(app.db, "update items set now=? where id=?", JSON.stringify({ at: "2026-11-21T00:00:00Z", text: "已完成联调".repeat(100), people: [], weeks: [] }), line.id);
    const third = await (await ask({ conversationId: first.conversationId })).json();
    await waitForRun(app, third.runId);
    expect(latest()).toContain("已完成联调");
    const event = (await runEvents(app, third.runId)).find(e => e.type === "focus")!;
    expect(event.data).toMatchObject({ blocks: expect.arrayContaining([{ name: "标题", chars: "# 这一轮在说的事".length }]), chars: expect.any(Number) });
    expect((event.data as { chars: number }).chars).toBeLessThanOrEqual(256);
    const otherThread = await (await ask({ text: "独立问题" })).json();
    await waitForRun(app, otherThread.runId);
    expect(latest()).toContain("全局周报摘要");
    expect(latest()).not.toContain("# 这一轮在说的事");
  });
});
