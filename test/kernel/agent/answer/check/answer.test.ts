import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../../src/core/config.ts";
import { all, run, dbLater } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import * as acp from "../../../../../src/kernel/agent/acp/acp.ts";
import type { AcpHandle } from "../../../../../src/kernel/agent/acp/types.ts";
import { answerPick, checkAnswer } from "../../../../../src/kernel/agent/answer/check/answer.ts";
import { runChecks } from "../../../../../src/kernel/agent/answer/check/store.ts";
import { saveAnswer } from "../../../../../src/kernel/agent/answer/files.ts";
import { saveAgentSpec } from "../../../../../src/kernel/agent/prompt/specs.ts";
import * as dispatch from "../../../../../src/kernel/agent/run/dispatch.ts";
import { __testHandlers, addRunEvent, createRun, getRun, setRunOutput, type RunContext } from "../../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, threadMessages } from "../../../../../src/kernel/agent/session/threads.ts";
import { setDecisionFetchForTests } from "../../../../../src/kernel/asks/decision.ts";
import { dispatchRuleEvent } from "../../../../../src/loops/rules/engine.ts";
import { saveRule } from "../../../../../src/loops/rules/store.ts";
import { testApp } from "../../../../helpers.ts";
import { CONCLUSION, fakeDecisions, NO_CONCLUSION, noConclusion } from "./fake-decisions.ts";

const LONG = "【排查结论】14:05 触发退款接口错误率报警，经排查为下游支付通道超时所致，共 37 次，均已自动重试成功，建议持续关注后续指标。";
const GOOD = "37 笔退款晚到账，已恢复，不用处理。\n\n支付通道超时了一阵子，这些退款系统已经自动补上，用户不用重新申请。";

let app: App, abort: AbortController;
/** 模型依次写什么，和它每次读到的。 */
let replies: string[], prompts: string[];
beforeEach(async () => {
  app = await testApp();
  abort = new AbortController();
  replies = [];
  prompts = [];
  Object.assign(app, { baseUrl: "http://127.0.0.1:1" });
  app.config.agents.restartHold.enabled = false;
  app.config.agents.ownSandbox.mode = "off";
  app.config.agents.routing.automatic = false;
  app.config.sessions.liveMinutes = 5;
  app.config.embeddings.provider = "none";
  app.config.agents.default = "demo";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "demo", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")] })];
  const reply = (prompt: string) => { prompts.push(prompt); return { text: replies.shift() ?? "没有更多了", agent: "fake-agent", stopReason: "end_turn" as const }; };
  vi.spyOn(acp, "openAcp").mockImplementation(async (_profile, options) => {
    let alive = true;
    return { sessionId: options.resumeSessionId ?? "demo-session", agent: "fake-agent", resumed: !!options.resumeSessionId, system: false,
      alive: () => alive, close: () => { alive = false; }, discard: async () => {}, steer: async () => "unsupported", prompt: async (message: string) => reply(message) } as unknown as AcpHandle;
  });
  vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, _profile, request) => ({ ...reply(request.prompt), sessionId: "s1" }));
  fakeDecisions(app, noConclusion);
  saveAnswer(app, "templates", "brief", { name: "简报", first: "结论", checks: [CONCLUSION], check: "revise", body: "第一句写结论。" });
});
afterEach(async () => {
  await releaseAll();
  setDecisionFetchForTests(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  app.db.close();
  rmSync(app.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return new Promise<void>(done => setImmediate(done));
});

async function contextOf(id: string): Promise<RunContext> {
  await run(app.db, "update runs set status='running',started_at=? where id=?", new Date().toISOString(), id);
  return { app, run: await getRun(app, id), signal: abort.signal, event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)), output: data => setRunOutput(app, id, data) };
}
const events = async (id: string) => (await all<{ data: string }>(app.db, "select data from run_events where run_id=? and type='status' order by seq", id)).map(e => (JSON.parse(e.data) as { text: string }).text);

describe("重写最后的回答", () => {
  async function start(template = "brief") {
    const { id } = await createRun(app, { userId: "owner", kind: "agent", title: "看报警", spaceId: "personal", input: {} });
    await setRunOutput(app, id, { answerStyle: { template, audiences: ["product-ops"] } });
    const ctx = await contextOf(id);
    return { ctx, check: async (answer: string, rewrite: (prompt: string, signal: AbortSignal) => Promise<string>) => checkAnswer(ctx, (await answerPick(ctx))!, answer, rewrite), row: async () => (await runChecks(app, id))[0], said: () => events(id) };
  }

  it("没过的重写一次，说明哪几条没做到；没有问题的不重写", async () => {
    const r = await start(), rewrite = vi.fn(async (_prompt: string) => `${GOOD}\n`);
    expect(await r.check(LONG, rewrite)).toBe(GOOD);
    expect(rewrite.mock.calls[0][0]).toContain(`你刚才的回答还没有发出去，写法上这几条没做到：\n1. ${NO_CONCLUSION}\n`);
    expect(await r.row()).toMatchObject({ output: "answer", template: "brief", outcome: "revised", text: LONG, revised: GOOD, revisedProblems: [] });
    expect(await r.check(GOOD, rewrite)).toBe(GOOD);
    expect(rewrite).toHaveBeenCalledTimes(1);
  });

  it("多出原来没有、也没查到过的数字：用原来的；出错、没写出东西也用原来的", async () => {
    const r = await start();
    expect(await r.check(LONG, async () => GOOD.replace("37", "412"))).toBe(LONG);
    expect(await r.row()).toMatchObject({ outcome: "original", revisedProblems: [{ rule: "facts", words: ["412"] }] });
    expect(await r.check(LONG, async () => { throw new Error("后端断开"); })).toBe(LONG);
    expect(await r.check(LONG, async () => " ")).toBe(LONG);
    expect(await r.said()).toEqual(expect.arrayContaining(["改后的多出了原来没有、也没查到过的内容（412），用原来的", "重写时出错（后端断开），用原来的回答"]));
  });

  it("最多等 45 秒，到点停下重写、用原来的；取消的照常抛出去，不留记录", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const r = await start(), signals: AbortSignal[] = [], never = (_prompt: string, signal: AbortSignal) => { signals.push(signal); return new Promise<string>(() => {}); };
    const late = r.check(LONG, never);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(44_000);
    expect(signals[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(signals[0].aborted).toBe(true);
    // 叫停以后它一直不停，也不再等。
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await late).toBe(LONG);
    expect((await r.row()).outcome).toBe("original");
    await run(app.db, "delete from output_checks");
    const cancelled = r.check(LONG, never);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    abort.abort(new Error("CANCELLED"));
    await expect(cancelled).rejects.toThrow("CANCELLED");
    expect(await r.row()).toBeUndefined();
  });

  it("重写时 Agent 选择不说：记成不发", async () => {
    const r = await start();
    await r.check(LONG, async () => { await setRunOutput(app, r.ctx.run.id, { stayQuiet: "没有新情况" }); return ""; });
    expect((await r.row()).outcome).toBe("dropped");
    expect(await answerPick(r.ctx)).toBeNull();
  });

  it("模板不查的没有这一步；已经删掉的模板也不查", async () => {
    expect(await answerPick((await start("answer")).ctx)).toBeNull();
    expect(await answerPick((await start("gone")).ctx)).toBeNull();
  });
});

describe("接在两处回答后面", () => {
  async function ask(text: string) {
    const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web", title: "项目 A", settings: { profile: "demo" } });
    const message = await addMessage(app, t.id, "user", text, null, { userId: "owner" });
    const { id } = await createRun(app, { userId: "owner", kind: "ask", title: text, spaceId: "personal", lane: t.id, input: { conversationId: t.id, messageIds: [message] } });
    const out = await __testHandlers.get("ask")!(await contextOf(id)) as { answer: string };
    return { id, answer: out.answer, posted: (await threadMessages(app, t.id, { limit: 5 })).filter(m => m.role === "assistant").map(m => m.text) };
  }

  it("对话默认的“问答”不查：不多一轮，也不留记录", async () => {
    replies = [LONG];
    const r = await ask("退款报警是怎么回事？");
    expect([r.answer, r.posted, prompts.length, await runChecks(app, r.id)]).toEqual([LONG, [LONG], 1, []]);
    expect((await getRun(app, r.id)).output).toMatchObject({ answerStyle: { template: "answer", audiences: ["dev"] } });
    expect((await getRun(app, r.id)).output.stageResults).not.toHaveProperty("reply/style");
  });

  it("对话的模板打开“退回改一次”：同一个会话再写一遍，只发改好的", async () => {
    saveAnswer(app, "templates", "answer", { name: "问答", first: "结论", checks: [CONCLUSION], check: "revise", body: "第一句写结论。" });
    replies = [LONG, GOOD];
    const r = await ask("退款报警是怎么回事？");
    expect([r.answer, r.posted, prompts.length]).toEqual([GOOD, [GOOD], 2]);
    expect(prompts[1]).toContain("你刚才的回答还没有发出去");
    expect(await runChecks(app, r.id)).toEqual([expect.objectContaining({ output: "answer", outcome: "revised", audience: "dev" })]);
  });

  it("规则触发的 Agent：最后的回答改一次再交；交办给别的 Agent 的报告不查", async () => {
    await createSpace(app, { id: "project", name: "项目 A", kind: "project" });
    await saveRule(app, { name: "报警处理", description: "有报警就查", enabled: true, trigger: { event: "message" }, conditions: { field: "chat.id", op: "equals", value: "oc_project" },
      actions: [{ type: "agent", spec: "assistant", task: "查一下这条报警", reply: "auto", template: "brief" }] } as never, "user", "owner");
    await dispatchRuleEvent(app, { key: "lark:om_1", kind: "message", at: new Date().toISOString(), chat: { id: "oc_project", name: "项目 A 报警群", kind: "group" }, sender: { name: "发布系统", kind: "bot" },
      message: { id: "om_1", text: "发票接口超时", type: "text", mentionsOwner: false, mentionsBot: false, topicId: null }, via: "capture" } as never);
    for (const { id } of await all<{ id: string }>(app.db, "select id from runs where kind='rule-fire' and status='queued'")) await __testHandlers.get("rule-fire")!(await contextOf(id));
    const { id } = (await all<{ id: string }>(app.db, "select id from runs where kind='agent'"))[0];
    replies = [LONG, GOOD];
    expect(await __testHandlers.get("agent")!(await contextOf(id))).toMatchObject({ answer: GOOD });
    expect(prompts).toHaveLength(2);
    expect(await runChecks(app, id)).toEqual([expect.objectContaining({ output: "answer", template: "brief", outcome: "revised" })]);

    app.config.answers.outputs = { answer: { template: "brief" } };
    saveAgentSpec(app, { name: "checker", description: "查报警", prompt: "查原因。", tools: ["search"] } as never, "user");
    const child = await createRun(app, { userId: "owner", kind: "agent", title: "查报警", spaceId: "personal", parentId: id, input: { spec: "checker", task: "查一下" } });
    replies = [LONG];
    expect(await __testHandlers.get("agent")!(await contextOf(child.id))).toMatchObject({ answer: LONG });
    expect(await runChecks(app, child.id)).toEqual([]);
  });
});
