import { expect, it } from "vitest";
import { callTool } from "../../../src/agents/tools.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { upsertSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { collectNightly, defaultSet, deleteCase, getCase, listCases, loadFrozen, resolveSet } from "../../../src/loops/improve/evals/cases.ts";
import { collecting } from "../../../src/loops/improve/evals/knowledge/leads.ts";
import { testApp, pastAsk, at } from "./eval-fixture.ts";
import type { App } from "../../../src/core/app.ts";

const hint = { reason: "another-source", question: "上次的退款结果能从哪里续查？", gap: "搜索没找到已经留存的付款批次" };
const userId = "owner";
async function ask(app: App, runId: string, patch: Record<string, unknown> = {}) {
  const ctx = { app, runId, userId, spaceId: "personal", spaces: ["personal"], actor: "agent" as const, role: "assistant" as const, tools: null };
  return callTool(ctx, "collect_eval_case", { nomination: hint, ...patch });
}
const state = (app: App, id: string, status: string) => run(app.db, "update runs set status=? where id=?", status, id);
const toggle = (app: App, enabled: boolean) => upsertSchedule(app, { id: "eval-collect", kind: "eval-collect", cron: "50 4 * * *", enabled });
async function task(app: App, ids: string[], outcome: string) {
  const when = at(-120);
  await run(app.db, `insert into reply_tasks (id,place,first_at,last_at,outcome,rounds,corrections,supplements,created_at,updated_at)
    values('task','chat',?,?,?,?,1,1,?,?)`, at(-180), when, outcome, ids.length, when, when);
  for (const [i, id] of ids.entries()) await run(app.db, "update reply_outcomes set at=?,due_at=?,task_id='task' where run_id=?",
    at(-170 + i), when, id);
}

it("本人在本轮只提名，不能自定标准或指向别人的运行。关自动收题后不再提名", async () => {
  const app = await testApp();
  const original = await pastAsk(app, "付款失败怎么办？", "这条答案不应该进入候选题。", { minutesAgo: 10 });
  await state(app, original.runId, "running");
  await toggle(app, false);
  expect((await ask(app, original.runId)).isError).toBe(true);
  await toggle(app, true);
  expect(await collecting(app)).toBe(true);
  expect((await ask(app, original.runId, { run: "other" })).isError).toBe(true);
  expect((await ask(app, original.runId, { reference: "给自己打分" })).isError).toBe(true);
  const r = await ask(app, original.runId);
  expect(r.isError, r.text).toBe(false);
  await ask(app, original.runId);
  expect(await all(app.db, "select id from eval_leads")).toHaveLength(1);
  expect((await collectNightly(app)).added).toHaveLength(0);
  await state(app, original.runId, "done");
  expect((await collectNightly(app)).added).toHaveLength(0);
  await toggle(app, false);
  expect((await collectNightly(app, { now: new Date(at(90)) })).added).toHaveLength(0);
  await toggle(app, true);
  const [id] = (await collectNightly(app, { now: new Date(at(90)) })).added;
  const c = await getCase(app, id, userId);
  expect(c).toMatchObject({ kind: "knowledge", baseRunId: original.runId, original: { answer: "" }, reference: "", rubric: [], signal: "another-source" });
  expect(JSON.stringify(c)).not.toContain("这条答案不应该");
  expect(loadFrozen(app, c.id).tape).toEqual([]);
  expect(await defaultSet(app, userId)).toEqual([]);
  await expect(resolveSet(app, [c.id], userId)).rejects.toThrow("独立检索");
  expect((await ask(app, original.runId)).isError).toBe(true);
});

it("一次提名、一次纠正和两轮追问等整个任务结束才归并。重复回扫及删除不重收", async () => {
  const app = await testApp();
  const a = await pastAsk(app, "上次的报表呢？", "没找到", { minutesAgo: 170 });
  const ids = [a.runId];
  for (let i = 0; i < 3; i++) ids.push((await pastAsk(app, "补充条件 " + i, "答复 " + i, { minutesAgo: 165 - i, conv: a.conv })).runId);
  await task(app, ids, "unfinished");
  await state(app, a.runId, "running");
  const r = await ask(app, a.runId);
  expect(r.isError, r.text).toBe(false);
  await state(app, a.runId, "done");
  expect((await collectNightly(app)).added).toEqual([]);
  await run(app.db, "update reply_tasks set outcome='done' where id='task'");
  const [id] = (await collectNightly(app)).added;
  const candidate = await getCase(app, id, userId);
  expect(candidate.turns.map(t => t.runId)).toEqual(ids);
  expect(candidate.turns.every(t => t.original.answer === "")).toBe(true);
  expect((await collectNightly(app)).added).toEqual([]);
  expect(await listCases(app, { userId })).toHaveLength(1);
  expect(await all(app.db, "select 1 from eval_leads where state='candidate'")).toHaveLength(1);
  await deleteCase(app, id, userId);
  expect((await collectNightly(app)).added).toEqual([]);
  expect(await one(app.db, "select 1 from eval_leads where state<>'dismissed' or question<>'' or gap<>''")).toBeUndefined();
});

it("自动回扫只从已经完成且仍可读的补充和纠正建立候选，不用模型也能手工标注", async () => {
  const app = await testApp();
  const a = await pastAsk(app, "上次的报表呢？", "已处理", { minutesAgo: 160 });
  await task(app, [a.runId], "done");
  const result = await collectNightly(app);
  expect(result.added).toHaveLength(1);
  expect((await getCase(app, result.added[0], userId)).kind).toBe("knowledge");
  expect(await all(app.db, "select 1 from eval_expectations")).toHaveLength(0);
});

it("诊断题包先预览，每题核对原运行和材料版本，重复导入不覆盖也不增加任何已核实的题", async () => {
  const app = await testApp();
  const { importDiagnostics } = await import("../../../src/loops/improve/evals/knowledge/diagnostics.ts");
  const { readLabel } = await import("../../../src/loops/improve/evals/knowledge/expectations.ts");
  const { oldSource } = await import("./eval-fixture.ts");
  const original = await pastAsk(app, "上次申领的发票在哪？", "上次的回答不会当作预期。");
  const another = await pastAsk(app, "申领窗口到几点？", "上次的回答");
  const id = await oldSource(app, "office.md", "申领指南", "申请后凭回执领取发票。");
  const { hash } = (await one<{ hash: string }>(app.db, "select hash from sources where id=?", id))!;
  const first = { key: "D1", query: "发票怎样领", run: original.runId, label: "领取方式", target: { kind: "source" as const, id }, origin: "opened" as const, hash };
  const pack = { version: 1 as const, purpose: "debug" as const, cases: [first, { ...first, key: "D2", run: another.runId, hash: "0".repeat(64) }] };
  const { addSourceNote } = await import("../../../src/context/sources/intake/attention.ts");
  await addSourceNote(app, { sourceId: id, by: "owner", kind: "outdated", note: "另有新版" });
  const preview = (await importDiagnostics(app, userId, { pack })).results;
  expect(preview.map(r => r.status)).toEqual(["available", "changed"]);
  expect(preview[0]).toMatchObject({ notice: "带“已过时”标记" });
  expect(JSON.stringify(preview)).not.toContain("另有新版");
  expect(await listCases(app, { userId })).toHaveLength(0);
  const [saved, changed] = (await importDiagnostics(app, userId, { pack, apply: true })).results;
  expect(changed.status).toBe("changed");
  expect(saved).toMatchObject({ status: "draft", notice: "带“已过时”标记" });
  expect(await readLabel(app, userId, saved.status === "draft" ? saved.revision : "")).toMatchObject({ origin: "opened", diagnostic: true, state: "draft" });
  expect((await importDiagnostics(app, userId, { pack, apply: true })).results[0].status).toBe("existing");
  expect(await listCases(app, { userId })).toHaveLength(1);
  expect(await all(app.db, "select 1 from eval_expectations")).toHaveLength(1);
  expect(await all(app.db, "select 1 from eval_cohorts")).toHaveLength(0);
});
