import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { seqFind } from "../../../src/core/seq.ts";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { answerAsk, getAsk, listAsks, showSuggestions } from "../../../src/kernel/asks/asks.ts";
import { commandGate } from "../../../src/kernel/agent/commands/command-gate.ts";
import { retryRun } from "../../../src/kernel/agent/run/retry.ts";
import { recordRunStart } from "../../../src/kernel/agent/run/run-scope.ts";
import { createRun, getRun, listRuns, setRunOutput, startWorker, stopWorker, waitForRun, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { conversationMessages } from "../../../src/kernel/agent/session/threads.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { setItemListening } from "../../../src/loops/intake/listen-items.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { itemContext } from "../../../src/loops/intake/listen.ts";
import type { App } from "../../../src/core/app.ts";
import { commandRuleSchema } from "../../../src/core/config.ts";
import { one, run } from "../../../src/core/db.ts";
import { finishFollow, followAnchor, noteItemChange } from "../../../src/loops/flows/follow/index.ts";
import { checkDueChangeSteps, queueChangeSteps, runApprovedItemStep, runTakeover, TAKEOVERS_PER_DAY } from "../../../src/loops/flows/takeover.ts";
import { lineTimeline } from "../../../src/context/items/changes/changes.ts";
import type { StepInput } from "../../../src/context/items/changes/change-step-store.ts";
import { stepViews } from "../../../src/context/items/changes/change-step-store.ts";
import { addMaterials } from "../../../src/context/items/work/materials.ts";
import { pendingActions } from "../../../src/context/items/pending.ts";
import { buildToday } from "../../../src/context/items/today.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { appendToSource } from "../../../src/context/sources/store.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

vi.setConfig({ testTimeout: 60_000 });
const apps: App[] = [];
afterEach(async () => {
  await releaseAll();
  setLarkClient(null);
  await new Promise(r => setImmediate(r));
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
const read = { who: "me-read", step: "核对修复是否部署", done_when: "找到部署记录" } as const;
const write = { who: "me-write", step: "向项目群告知部署结果", done_when: "在原群发出核对结论" } as const;
const owner = { who: "owner", step: "决定是否保留旧入口", done_when: "本人选定处理方式" } as const;
const operation = { tool: "lark_send", args: { chat_id: "oc_shop", text: "已核对，退款修复已部署。" } };
const operationNote = { action: "把示例单转为待复测", target: "项目 A 测试队列的单 A-17", expected: "查回 A-17 状态为待复测" };
const explain = { operation_note: operationNote, result: "确认修复已部署到测试环境，A-17 仍是待修复" };
const commandRule = (args: string, action: "allow" | "deny" | "approve") => commandRuleSchema.parse({ command: "samplectl", args, action });

async function setup(assist?: "off" | "suggest" | "act") {
  const app = await testApp(); apps.push(app);
  // 这里一批接一批地接手；攒到一起的间隔在 loops/flows/follow/pace.test.ts 里测。
  app.config.flows.follow.gapMinutes = 0;
  const item = await upsertItem(app, undefined, { title: "项目 A · 退款" }, "user");
  const source = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_shop", title: "项目 A", lines: ["测试在问修复是否已部署"], meta: { chatId: "oc_shop" } });
  const ref = `src:${source.id}#L1`;
  await addMaterials(app, item.id, [{ kind: "source", ref: source.id }], "owner");
  await setItemListening(app, item.id, true, assist ? { assist } : undefined);
  const mark = async (id: string, status: string) => { await run(app.db, "update runs set status=? where id=?", status, id); if (status === "running") await recordRunStart(app, id); return getRun(app, id); };
  const batch = async () => mark((await createRun(app, { userId: "owner", kind: "item-follow", spaceId: item.spaceId, title: "跟进项目 A", input: { itemId: item.id, spaces: [item.spaceId], batch: { startedAt: (await followAnchor(app, item.id))!.startedAt,
    parts: [{ source: source.id, from: 1, to: 1, updatedAt: new Date().toISOString(), lines: [{ line: 1, text: "测试在问修复是否已部署" }] }] } } })).id, "running");
  const note = (r: Run, steps: StepInput[], summary = "测试待核对部署状态", type: "info" | "result" | "scope" = "info") => noteItemChange(app, r.id, { item: item.id, type, summary, steps, refs: [ref] });
  const finish = async (r: Run) => { await finishFollow(app, r); await mark(r.id, "done"); };
  const takeovers = async () => (await listRuns(app, { kind: "item-takeover", includeQuiet: true })).filter(r => r.input.itemTakeover);
  const report = (r: Run, id: string, extra: Record<string, unknown> = {}) => callTool({ userId: "owner", app, runId: r.id, role: "assistant", actor: "agent", spaceId: item.spaceId, spaces: [item.spaceId], tools: new Set(["submit_item_step"]) }, "submit_item_step", { step_id: id, result: "部署记录已核对", refs: [ref], ...extra });
  const work = (r: Run) => runTakeover({ app, run: r, signal: new AbortController().signal, event: () => {}, output: () => {} });
  return { app, item, ref, mark, batch, note, finish, takeovers, report, work };
}

it("一批立即接手一次，只读结果写回；本人步骤只进待处理和今天，其他人步骤只回查一次", async () => {
  const t = await setup();
  const r = await t.batch();
  const c = await t.note(r, [read, owner]);
  const due = new Date(Date.now() + 60_000);
  const other = await t.note(r, [{ who: "other" , step: "补测试报告", done_when: "报告在测试记录中可见", waiting_for: "小王", check_at: due.toISOString() }], "还缺一份测试报告");
  const more = await t.note(r, [read], "看部署时间", "result");
  await t.finish(r);
  expect(await t.takeovers()).toHaveLength(1);
  const inspection = await t.mark((await t.takeovers())[0].id, "running");
  expect(inspection.input.itemTakeover).toMatchObject({ steps: [c.steps[0].id, more.steps[0].id].sort() });
  const ask = (await listAsks(t.app, { runId: r.id }))[0];
  expect(ask.shownAt).toBeNull();
  // No card of its own, also after the follow run ends (the fallback that shows a run's suggestions), and it says why and where from.
  await showSuggestions(t.app, r.id);
  expect((await getAsk(t.app, ask.id)).shownAt).toBeNull();
  expect(ask.question).toContain("起因：测试待核对部署状态");
  expect(ask.question).toContain(`出处：[原文1](${t.ref})`);
  expect(ask.question).not.toMatch(/(^|\s)src:/m);
  expect(await pendingActions(t.app, "owner")).toEqual(expect.arrayContaining([expect.objectContaining({ title: owner.step, askId: ask.id })]));
  expect((await buildToday(t.app, undefined, "owner"))?.question).toContain(owner.step);
  expect((await t.report(inspection, c.steps[0].id, { done: true })).isError).toBe(false);
  expect((await stepViews(t.app, c.id))[0]).toMatchObject({ status: "done", refs: [t.ref] });
  expect((await lineTimeline(t.app, t.item.id)).find(x => x.id === c.id)?.detail).toContain("部署记录已核对");
  expect(await listAsks(t.app, { runId: inspection.id })).toHaveLength(0);
  expect((await t.report(inspection, more.steps[0].id, { done: true, decision: { title: "要不要保留旧入口？", options: ["保留", "移除"] } })).isError).toBe(false);
  expect((await t.report(inspection, more.steps[0].id, { done: true })).isError).toBe(true);
  expect(await listAsks(t.app, { runId: inspection.id })).toHaveLength(1);
  await t.mark(inspection.id, "done");
  await checkDueChangeSteps(t.app, new Date(+due + 1));
  expect(await t.takeovers()).toHaveLength(2);
  const recheck = await t.mark((await t.takeovers()).find(x => x.id !== inspection.id)!.id, "running");
  expect((await t.report(recheck, other.steps[0].id, { operation, done: false })).isError).toBe(false);
  expect((await stepViews(t.app, other.id))[0]).toMatchObject({ status: "checked", checkAt: due.toISOString() });
  await t.mark(recheck.id, "done");
  await checkDueChangeSteps(t.app, new Date(+due + 60000));
  expect(await t.takeovers()).toHaveLength(2);
});

it("off 不接手、suggest 只存写入建议，未定范围不推进", async () => {
  for (const mode of ["off", "suggest"] as const) {
    const t = await setup(mode), r = await t.batch();
    const c = await t.note(r, [read, write]);
    const cli = await t.note(r, [write], "测试单待更新", "result");
    await t.note(r, [write], "小王提议多做一项", "scope");
    await t.finish(r);
    expect(await t.takeovers()).toHaveLength(mode === "off" ? 0 : 1);
    if (mode === "off") continue;
    const next = await t.mark((await t.takeovers())[0].id, "running");
    expect(next.input.itemTakeover).toMatchObject({ steps: [...c.steps, ...cli.steps].map(s => s.id).sort() });
    expect((await t.report(next, c.steps[1].id, { operation })).text).toContain("前置核对");
    expect((await t.report(next, c.steps[0].id, { done: true })).isError).toBe(false);
    expect((await t.report(next, c.steps[1].id, { operation })).isError).toBe(false);
    expect((await stepViews(t.app, c.id))[1].status).toBe("suggested");
    expect((await t.report(next, cli.steps[0].id, explain)).isError).toBe(false);
    expect((await stepViews(t.app, cli.id))[0]).toMatchObject({ status: "suggested", result: expect.stringContaining(operationNote.target) });
    expect(await listAsks(t.app, { runId: next.id })).toHaveLength(0);
  }
});

it("只重放同意的原参数，确认已包含这一次工具审批，拒绝不启动", async () => {
  const t = await setup("act"); await setItemListening(t.app, t.item.id, true, { reply: "auto" });
  const send = vi.fn(async () => ({ code: 0, data: { message_id: "om_demo" } }));
  setLarkClient({ im: { message: { create: send } } });
  Object.assign(testLarkConfig(t.app), { enabled: true, appId: "cli_demo" });
  const undo = registerChannel(t.app, { id: "lark", provider: "lark", label: "飞书", maxLength: 4000, caps: {}, send: async () => null, direct: () => null,
    inChat: async () => true, chat: async () => ({ name: "项目 A", kind: "group" }) });
  t.app.config.approvals.tools = ["lark_send"];
  t.app.config.approvals.waitSeconds = 0;
  const r = await t.batch();
  const allow = await t.note(r, [write]);
  const decline = await t.note(r, [write], "不要回复过期进展", "result");
  await t.finish(r);
  const inspection = await t.mark((await t.takeovers())[0].id, "running");
  for (const c of [allow, decline]) expect((await t.report(inspection, c.steps[0].id, { operation })).isError).toBe(false);
  const find = async (c: typeof allow) => (await seqFind(await listAsks(t.app, { runId: inspection.id }), async a => a.id === (await one<{ ask_id: string }>(t.app.db, "select ask_id from item_change_steps where id=?", c.steps[0].id))?.ask_id))!;
  const proposal = await find(allow);
  expect(proposal.question).toContain(operation.args.text);
  expect(proposal.options.map(o => o.label)).toEqual(["执行", "不执行"]);
  expect(send).not.toHaveBeenCalled();
  await answerAsk(t.app, (await find(decline)).id, { choice: 1, by: "owner" });
  expect(await t.takeovers()).toHaveLength(1);
  await expect(answerAsk(t.app, proposal.id, { choice: 0, by: "member" })).rejects.toThrow("只有事项本人");
  await answerAsk(t.app, proposal.id, { choice: 0, by: "owner" });
  const execution = await t.mark((await t.takeovers()).find(x => x.id !== inspection.id)!.id, "running");
  expect(execution.lane).toBe(inspection.lane);
  expect(execution.input.threadId).toBe(inspection.input.threadId);
  expect((await t.work(execution)).text).toContain("已发送");
  await t.mark(execution.id, "done");
  await t.work(await t.mark(execution.id, "running"));
  expect(send).toHaveBeenCalledTimes(1);
  expect(await listAsks(t.app, { runId: execution.id })).toHaveLength(0);
  undo();
  expect(JSON.stringify(send.mock.calls)).toContain(operation.args.text);
  expect((await stepViews(t.app, allow.id))[0].result).toContain("已发送");
});

it("按事项限额、去重，范围内有人正在做时不排，事项关闭或关注暂停后不排", async () => {
  const t = await setup(); const r = await t.batch(); const c = await t.note(r, [read]);
  expect((await t.note(r, [read])).id).toBe(c.id);
  const busy = await t.mark((await createRun(t.app, { userId: "owner", kind: "agent", spaceId: "personal", title: "正在核对部署", input: { itemId: t.item.id } })).id, "running");
  await t.finish(r);
  expect(await t.takeovers()).toHaveLength(0);
  await t.mark(busy.id, "done");
  for (let i = 0; i < TAKEOVERS_PER_DAY; i++) await t.mark((await createRun(t.app, { userId: "owner", kind: "item-takeover", spaceId: "personal", lane: `item-takeover:${t.item.id}`, title: "当天已接手", input: { itemTakeover: { phase: "inspect" } } })).id, "done");
  expect(await queueChangeSteps(t.app, r.id)).toBeUndefined();
  const tomorrow = new Date(Date.now() + 86400_000);
  await setItemListening(t.app, t.item.id, false);
  expect(await queueChangeSteps(t.app, r.id, tomorrow)).toBeUndefined();
  await setItemListening(t.app, t.item.id, true);
  expect(await queueChangeSteps(t.app, r.id, tomorrow)).toBeDefined();
  const second = await t.batch(); await t.note(second, [read], "又一项修复", "result");
  await upsertItem(t.app, t.item.id, { status: "done" }, "user");
  await t.finish(second);
  expect(await queueChangeSteps(t.app, second.id, tomorrow)).toBeUndefined();
});

it("复核先看到本人在群里的新话，当前调用不发卡", async () => {
  const t = await setup(); const r = await t.batch(); const c = await t.note(r, [read]); await t.finish(r);
  const next = await t.mark((await t.takeovers())[0].id, "running");
  await run(t.app.db, "insert into lark_messages(message_id,chat_id,sender_kind,content,create_ms) values('om_owner','oc_shop','owner','我已经处理了',?)", Date.now() + 1);
  const report = await t.report(next, c.steps[0].id, { done: true, decision: { title: "还需要继续吗？", options: ["继续", "停止"] } });
  expect(report.text).toContain("我已经处理了");
  expect(await listAsks(t.app, { runId: next.id })).toHaveLength(0);
});

it("假 ACP 只读核对可按既有命令规则查询，写命令仍可拦截", async () => {
  const t = await setup(); const r = await t.batch(); const c = await t.note(r, [read]); await t.finish(r);
  t.app.config.agents.default = "fake";
  const log = join(t.app.home, "tool-calls.jsonl");
  t.app.config.security.commandRules = [commandRule("^status", "allow"), commandRule("^advance", "deny")];
  t.app.config.agents.profiles.push({ id: "fake", name: "假助手", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], idleTimeoutMs: 10000,
    env: { FAKE_MODE: "aware", FAKE_TOOL_LOG: log, FAKE_ITEM_COMMANDS: JSON.stringify([["samplectl", "status"], ["samplectl", "advance"]]),
      FAKE_ITEM_STEP: JSON.stringify({ step_id: c.steps[0].id, done: true, result: "假 ACP 核对通过", refs: [t.ref] }) } });
  const server = await startServer(t.app, { port: 0, quiet: true });
  try {
    const next = await t.mark((await t.takeovers())[0].id, "running");
    await t.work(next);
    expect((await stepViews(t.app, c.id))[0]).toMatchObject({ status: "done", result: "假 ACP 核对通过" });
    expect(readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l)).slice(0, 2)).toEqual([
      { command: ["samplectl", "status"], outcome: { outcome: "selected", optionId: "yes" } },
      { command: ["samplectl", "advance"], outcome: { outcome: "selected", optionId: "no" } },
    ]);
    expect((await itemContext(t.app, t.item.id))?.knobs.assist).toBe("act");
  } finally { await server.close(); }
});

async function proposeNote(t: Awaited<ReturnType<typeof setup>>) {
  const r = await t.batch();
  const change = await t.note(r, [{ who: "me-write", step: operationNote.action, done_when: operationNote.expected }]);
  await t.finish(r);
  const inspect = await t.mark((await t.takeovers())[0].id, "running");
  expect((await t.report(inspect, change.steps[0].id, explain)).isError).toBe(false);
  const [card] = await listAsks(t.app, { runId: inspect.id });
  await t.mark(inspect.id, "done");
  return { inspect, change, card };
}

it("拒绝操作说明不起执行轮；已中断的执行不重新发给助手，下次接手先只读核对", async () => {
  const declined = await setup();
  const d = await proposeNote(declined);
  await answerAsk(declined.app, d.card.id, { choice: 1, by: "owner" });
  expect(await listRuns(declined.app, { kind: "ask" })).toHaveLength(0);
  expect((await stepViews(declined.app, d.change.id))[0].status).toBe("declined");

  const t = await setup();
  const { change, card } = await proposeNote(t);
  await answerAsk(t.app, card.id, { choice: 0, by: "owner" });
  const exec = await t.mark((await stepViews(t.app, change.id))[0].runId!, "running");
  await setRunOutput(t.app, exec.id, { itemStepPromptedAt: new Date().toISOString() });
  const wouldRun = vi.fn(async () => ({}));
  await runApprovedItemStep({ app: t.app, run: exec, signal: new AbortController().signal, event: () => {}, output: () => {} }, wouldRun);
  expect(wouldRun).not.toHaveBeenCalled();
  expect((await stepViews(t.app, change.id))[0]).toMatchObject({ status: "uncertain", statusLabel: "不确定，需要核对" });
  await t.mark(exec.id, "done");
  await expect(retryRun(t.app, exec.id)).rejects.toThrow("不能重试");
  t.app.config.security.operationRules = [{ id: "later", revision: 1, enabled: true, action: "approve", approval: { waitSeconds: 1 }, match: { kind: "command", executable: "samplectl" } }];
  const held = await commandGate(t.app, { app: t.app, runId: exec.id, userId: "owner", actor: "agent", spaceId: t.item.spaceId, spaces: [t.item.spaceId], tools: new Set() },
    { command: "samplectl", args: ["advance"], cwd: t.app.home });
  expect(held.decision).toBe("pending");
  await answerAsk(t.app, held.askId!, { approved: true, choice: 0, by: "owner" });
  expect(await listRuns(t.app, { kind: "ask" })).toHaveLength(1);

  const r = await t.batch(); const nextChange = await t.note(r, [read], "测试已补结果", "result"); await t.finish(r);
  const inspection = await t.mark((await stepViews(t.app, nextChange.id))[0].runId!, "running");
  const prompts = join(t.app.home, "prompts.jsonl");
  t.app.config.agents.default = "fake";
  t.app.config.agents.profiles.push({ id: "fake", name: "假助手", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], idleTimeoutMs: 10000,
    env: { FAKE_MODE: "aware", FAKE_PROMPT_FILE: prompts, FAKE_ITEM_STEP: JSON.stringify({ step_id: change.steps[0].id, done: true, result: "只读确认 A-17 已转为待复测", refs: [t.ref] }) } });
  const server = await startServer(t.app, { port: 0, quiet: true });
  try {
    await t.work(inspection);
    const prompt: string = JSON.parse(readFileSync(prompts, "utf8").trim());
    expect(prompt).toContain(`对象：${operationNote.target}`);
    expect(prompt).toContain("先只读核对以下曾执行但结果不确定的步骤");
    expect((await stepViews(t.app, change.id))[0]).toMatchObject({ status: "executed", result: "只读确认 A-17 已转为待复测" });
    expect(await listAsks(t.app, { runId: inspection.id })).toHaveLength(0);
    expect(await listRuns(t.app, { kind: "ask" })).toHaveLength(1);
  } finally { await server.close(); }
});

it("批准操作说明后在事项会话开普通助手轮，命令另行批准，结果写回步骤", async () => {
  const t = await setup();
  const { inspect, change, card } = await proposeNote(t);
  for (const text of [...Object.values(operationNote), explain.result, t.ref]) expect(card.question).toContain(text);
  expect(card.options.map(o => o.label)).toEqual(["执行", "不执行"]);
  expect(await listRuns(t.app, { kind: "ask" })).toHaveLength(0);
  await expect(answerAsk(t.app, card.id, { choice: 0, by: "member" })).rejects.toThrow("只有事项本人");
  await answerAsk(t.app, card.id, { choice: 0, by: "owner" });
  await expect(answerAsk(t.app, card.id, { choice: 0, by: "owner" })).rejects.toThrow("已经回答过");
  const [exec] = await listRuns(t.app, { kind: "ask" });
  expect(exec).toMatchObject({ lane: inspect.lane, parentId: inspect.id, input: { conversationId: inspect.input.threadId, itemStepApproval: change.steps[0].id } });
  expect((await stepViews(t.app, change.id))[0]).toMatchObject({ status: "approved", runId: exec.id });

  const prompts = join(t.app.home, "prompts.jsonl");
  t.app.config.agents.default = "fake";
  t.app.config.security.commandRules = [commandRule("^advance", "approve")];
  t.app.config.agents.profiles.push({ id: "fake", name: "假助手", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], idleTimeoutMs: 10000,
    env: { FAKE_MODE: "aware", FAKE_PROMPT_FILE: prompts, FAKE_ITEM_EXECUTE: "1", FAKE_ITEM_COMMANDS: JSON.stringify([["samplectl", "advance"]]), FAKE_ANSWER: "A-17 已转为待复测。" } });
  const server = await startServer(t.app, { port: 0, quiet: true });
  try {
    await startWorker(t.app);
    const waiting = async () => (await listAsks(t.app, { runId: exec.id, status: "pending" })).find(a => a.handler === "command-gate");
    await vi.waitFor(async () => expect(await waiting()).toBeDefined(), { timeout: 10000 });
    expect((await stepViews(t.app, change.id))[0].status).toBe("approved");
    await answerAsk(t.app, (await waiting())!.id, { approved: true, choice: 0, by: "owner" });
    const finished = await waitForRun(t.app, exec.id);
    expect(finished, finished.error ?? undefined).toMatchObject({ status: "done", output: { answer: "A-17 已转为待复测。" } });
    const prompt: string = JSON.parse(readFileSync(prompts, "utf8").trim());
    for (const part of [...Object.values(operationNote), explain.result, t.ref, "本人已在卡片上同意执行这一步，只限这一步", "不要顺带做别的写操作"])
      expect(prompt).toContain(part);
    expect((await conversationMessages(t.app, String(exec.input.conversationId))).at(-1)).toMatchObject({ role: "assistant", runId: exec.id, text: finished.output.answer });
    expect((await stepViews(t.app, change.id))[0]).toMatchObject({ status: "executed", result: "已核对：示例单 A-17 已转为待复测", refs: [t.ref] });
  } finally { stopWorker(); await server.close(); }
});
