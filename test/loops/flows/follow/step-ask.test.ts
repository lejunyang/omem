import { rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { addMaterials } from "../../../../src/context/items/work/materials.ts";
import { stepViews, type StepInput } from "../../../../src/context/items/changes/change-step-store.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { recordRunStart } from "../../../../src/kernel/agent/run/run-scope.ts";
import { createRun, getRun, listRuns, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import { sweepStaleAsks } from "../../../../src/kernel/asks/ask-expiry.ts";
import { getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { saveDecisionPlan } from "../../../../src/kernel/asks/plans/manage.ts";
import { finishFollow, followAnchor, noteItemChange } from "../../../../src/loops/flows/follow/index.ts";
import { setItemListening } from "../../../../src/loops/intake/listen-items.ts";
import { testApp, testHome } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000 });
const apps: App[] = [];
afterEach(async () => {
  setDecisionFetchForTests(null);
  await new Promise<void>(r => setImmediate(r));
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
const owner = { who: "owner", step: "决定是否保留旧入口", done_when: "本人选定处理方式" } as const;
const read = { who: "me-read", step: "核对修复是否部署", done_when: "找到部署记录" } as const;
const write = { who: "me-write", step: "把示例单转为待复测", done_when: "查回状态为待复测" } as const;
const note = { action: "把示例单转为待复测", target: "项目 A 测试队列的单 A-17", expected: "查回 A-17 状态为待复测" };

type Body = { state: Record<string, string>; questions: Record<string, { type: string }> };
/** 主问题答 `main`（把握 `p`）；加的题按 `extra` 答是的把握。 */
function judge(main: string | null, p = 0.95, extra: Record<string, number> = {}) {
  const calls: Body[] = [];
  setDecisionFetchForTests(async (_url, init) => {
    const body = JSON.parse(String(init!.body)) as Body;
    calls.push(body);
    if (main === null) return Response.json({}, { status: 500 });
    return Response.json({ answers: Object.fromEntries(Object.entries(body.questions).map(([id, q]) => [id, q.type === "choice"
      ? { type: "choice", choice: main, probabilities: { [main]: p } } : { type: "noul", noul: extra[id] ?? 0.05 }])) });
  });
  return calls;
}

async function setup() {
  const app = await testApp(await testHome({ ai: { providers: [{ id: "demo", kind: "typesafe" }], decision: { provider: "demo", model: "first" } } }));
  apps.push(app);
  setKey(app.home, "demo", "test-key");
  const item = await upsertItem(app, undefined, { title: "项目 A · 退款" }, "user");
  const source = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_shop", title: "项目 A", lines: ["[2026-12-01 10:00] 小王: 修复部署了吗", "[2026-12-02 10:00] 小王: 还有一件事要定"], meta: { chatId: "oc_shop" } });
  const ref = `src:${source.id}#L1`;
  await addMaterials(app, item.id, [{ kind: "source", ref: source.id }], "owner");
  await setItemListening(app, item.id, true, { assist: "act" });
  const mark = async (id: string, status: string) => { await run(app.db, "update runs set status=? where id=?", status, id); if (status === "running") await recordRunStart(app, id); return getRun(app, id); };
  const batch = async () => mark((await createRun(app, { userId: "owner", kind: "item-follow", spaceId: item.spaceId, title: "跟进项目 A", input: { itemId: item.id, spaces: [item.spaceId], batch: { startedAt: (await followAnchor(app, item.id))!.startedAt,
    parts: [{ source: source.id, from: 1, to: 2, updatedAt: new Date().toISOString(), lines: [{ line: 1, text: "小王: 修复部署了吗" }, { line: 2, text: "小王: 还有一件事要定" }] }] } } })).id, "running");
  const change = (r: Run, steps: StepInput[], summary = "测试待核对部署状态", refs = [ref]) => noteItemChange(app, r.id, { item: item.id, type: "info", summary, steps, refs });
  const later = `src:${source.id}#L2`;
  const finish = async (r: Run) => { await finishFollow(app, r); await mark(r.id, "done"); };
  const takeover = async () => mark((await listRuns(app, { kind: "item-takeover", includeQuiet: true }))[0].id, "running");
  const report = (r: Run, id: string, extra: Record<string, unknown>) => callTool({ userId: "owner", app, runId: r.id, role: "assistant", actor: "agent", spaceId: item.spaceId, spaces: [item.spaceId], tools: new Set(["submit_item_step"]) },
    "submit_item_step", { step_id: id, result: "确认 A-17 仍是待修复", refs: [ref], ...extra });
  const add = (id: string, instructions: string, pick: string) => saveDecisionPlan({ app, userId: "owner", spaces: null }, { task: "step-ask", scope: "global", reason: "测试", add: [{ id, instructions, pick }] }, "user");
  return { app, item, ref, later, batch, change, finish, takeover, report, mark, add };
}

it("要本人定的步骤先判断：有把握该问才发卡，没把握、出错都只记在事项上", async () => {
  for (const [main, p, state] of [["ask", 0.95, "owner"], ["ask", 0.6, "noted"], ["record", 0.9, "noted"], [null, 0, "noted"]] as const) {
    const t = await setup(), calls = judge(main, p), r = await t.batch();
    const c = await t.change(r, [owner]);
    await t.finish(r);
    expect((await stepViews(t.app, c.id))[0].status, `${main} ${p}`).toBe(state);
    expect(await listAsks(t.app, { status: "pending" })).toHaveLength(state === "owner" ? 1 : 0);
    expect(calls[0].state).toMatchObject({ 这一步: expect.stringContaining(owner.step), 依据的原文: expect.stringContaining("修复部署了吗"), 起因: expect.stringContaining("测试待核对部署状态") });
    if (state === "noted") expect((await stepViews(t.app, c.id))[0].statusLabel).toBe("只记着，没来问");
  }
});

it("没配决策模型的实例照旧发卡", async () => {
  const t = await setup();
  t.app.config.ai.decision.provider = "";
  const r = await t.batch(), c = await t.change(r, [owner]);
  await t.finish(r);
  expect((await stepViews(t.app, c.id))[0].status).toBe("owner");
});

it("本人加的题答是，既能压下要问的，也能把不问的提上来", async () => {
  const t = await setup();
  await t.add("docs", "是不是在问要不要改本人的汇报文档？", "record");
  judge("ask", 0.95, { docs: 0.9 });
  let r = await t.batch(), c = await t.change(r, [owner]);
  await t.finish(r);
  expect((await stepViews(t.app, c.id))[0].status).toBe("noted");
  await t.add("money", "是不是要本人批预算？", "ask");
  judge("record", 0.95, { money: 0.9 });
  r = await t.batch(); c = await t.change(r, [{ ...owner, step: "批项目 A 的预算" }], "预算单等着批", [t.later]);
  await t.finish(r);
  expect((await stepViews(t.app, c.id))[0].status).toBe("owner");
  const taken = await all<{ scene: string; choice: string; taken: string }>(t.app.db, "select scene,choice,taken from decisions where scene='step-ask' order by at");
  expect(taken).toEqual([{ scene: "step-ask", choice: "ask", taken: "record" }, { scene: "step-ask", choice: "record", taken: "ask" }]);
});

it("替本人改外部系统的步骤，不值得问就存成建议；核对出来要本人选的也一样", async () => {
  const t = await setup();
  judge("record");
  const r = await t.batch(), c = await t.change(r, [read, write]);
  await t.finish(r);
  const work = await t.takeover();
  expect((await t.report(work, c.steps[0].id, { done: true, decision: { title: "要不要保留旧入口？", options: ["保留", "移除"] } })).isError).toBe(false);
  expect((await t.report(work, c.steps[1].id, { operation_note: note })).text).toContain("不发执行卡");
  expect(await listAsks(t.app, { status: "pending" })).toHaveLength(0);
  const [first, second] = await stepViews(t.app, c.id);
  expect(first).toMatchObject({ status: "done", result: expect.stringContaining("要定的：要不要保留旧入口？（保留 / 移除）") });
  expect(second).toMatchObject({ status: "suggested", result: expect.stringContaining(note.target) });
});

it("omem 自己的工作文件直接写，不判断也不问；关注只给建议时不写", async () => {
  const t = await setup(), calls = judge("ask");
  const operation = { tool: "write_file", args: { path: "project-a/退款台账", content: "# 退款台账\n\n- A-17：待复测" } };
  let r = await t.batch(), c = await t.change(r, [write]);
  await t.finish(r);
  const out = await t.report(await t.takeover(), c.steps[0].id, { operation });
  expect(out.isError, out.text).toBe(false);
  expect(out.text).toContain("不问本人");
  expect((await one<{ text: string }>(t.app.db, "select text from sources where kind='work'"))?.text).toContain("A-17：待复测");
  expect((await stepViews(t.app, c.id))[0].status).toBe("executed");
  expect(await listAsks(t.app, { status: "pending" })).toHaveLength(0);
  expect(calls).toHaveLength(0);
  const s = await setup();
  await setItemListening(s.app, s.item.id, true, { assist: "suggest" });
  r = await s.batch(); c = await s.change(r, [write]);
  await s.finish(r);
  expect((await s.report(await s.takeover(), c.steps[0].id, { operation })).isError).toBe(false);
  expect((await stepViews(s.app, c.id))[0].status).toBe("suggested");
  expect(await one(s.app.db, "select 1 from sources where kind='work'")).toBeUndefined();
});

it("三天没理的提问收起，步骤跟着改，下一次判断看得到它没人理；别的提问仍按 staleDays", async () => {
  const t = await setup();
  judge("ask");
  const r = await t.batch(), c = await t.change(r, [owner]);
  await t.finish(r);
  const ask = (await listAsks(t.app, { status: "pending" }))[0];
  expect((await sweepStaleAsks(t.app, Date.now() + 2 * 86400_000)).stale).toBe(0);
  expect((await sweepStaleAsks(t.app, Date.now() + 3.1 * 86400_000)).stale).toBe(1);
  expect(await getAsk(t.app, ask.id)).toMatchObject({ status: "cancelled", lapsed: "3 天没有人回答" });
  expect((await stepViews(t.app, c.id))[0]).toMatchObject({ status: "lapsed", statusLabel: "没等到回答，收起了", result: expect.stringContaining("3 天没有人回答") });
  const calls = judge("record"), next = await t.batch();
  await t.change(next, [{ ...owner, step: "再定一次旧入口" }], "又有人提旧入口", [t.later]);
  await t.finish(next);
  expect(calls[0].state.本人以往对这类提问的处理).toContain(`没理：${owner.step}`);
  t.app.config.asks = { staleDays: 0, offerDays: 3 };
  expect((await sweepStaleAsks(t.app, Date.now() + 30 * 86400_000)).stale).toBe(0);
});
