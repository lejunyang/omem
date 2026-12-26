import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordLarkSent } from "../../../../src/adapters/channels/lark/cards/lark-feedback.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { runChecks } from "../../../../src/kernel/agent/answer/check/store.ts";
import { saveAnswer } from "../../../../src/kernel/agent/answer/files.ts";
import { ask } from "../../../../src/kernel/agent/jobs.ts";
import { waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { receive, registerThreadSender } from "../../../../src/kernel/agent/session/inbox.ts";
import { releaseAll, renderMessages } from "../../../../src/kernel/agent/session/sessions.ts";
import { conversationMessages, createThread, threadMessages, type ThreadMessage } from "../../../../src/kernel/agent/session/threads.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { pairForRun, rewriteSettings, stopPair } from "../../../../src/loops/chat/pair/pair-scout.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { boot } from "../../../../src/main.ts";
import { readyHome, testApp } from "../../../helpers.ts";
import { fakeDecisions } from "../../../kernel/agent/answer/check/fake-decisions.ts";
import { all } from "../../../../src/core/db.ts";

it("关着时不查库、不起定时器；只有主人自己的普通提问能用", async () => {
  const app = await testApp(), t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const msgs = [{ role: "user", text: "项目 A 的退款多久？", meta: {} }] as ThreadMessage[];
  const choose = (kind = "ask", input = {}, messages = msgs, user = "owner") => rewriteSettings(app, t, kind, input, messages, user);
  const prepare = vi.spyOn(app.db, "prepare");
  vi.useFakeTimers();
  for (let i = 0; i < 1000; i++) expect(choose()).toBeNull();
  expect(prepare).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  prepare.mockRestore();

  t.settings.pairing = { rewrite: { enabled: true } };
  expect(choose()).toMatchObject({ show: "both", waitSeconds: 45 });
  for (const kind of ["front", "guest", "agent", "pair-followup"]) expect(choose(kind)).toBeNull();
  for (const key of ["wake", "coordinate", "handoff", "mention", "fromAsk"]) expect(choose("ask", { [key]: {} })).toBeNull();
  expect(choose("ask", {}, [{ ...msgs[0], meta: { asker: "小王" } }])).toBeNull();
  expect(choose("ask", {}, msgs, "xiaolin")).toBeNull();
  app.config.pairing.rewrite.members = true;
  expect(choose("ask", {}, msgs, "xiaolin")).not.toBeNull();
  t.channel = "telegram";
  expect(choose()).toBeNull();
  app.db.close();
});

describe("经假 ACP 跑一遍", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-rewrite-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_PAIR_HOME: home } }] },
    sessions: { mergeMs: 0, liveMinutes: 5 }, pairing: { rewrite: { enabled: true } },
  }));
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  const threads: string[] = [];
  /** 假 Agent 的第一版总有“退款需三天”，重写的那版没有。 */
  const ASKED = { ask: "退款时间写对了吗", yes: "写对了", no: "写的是退款需三天" };
  const template = (check: "off" | "revise" = "off") => saveAnswer(app, "templates", "answer", { name: "问答", first: "结论", checks: [ASKED], check, body: "第一句写结论。" });
  let wrong = "退款需三天";
  beforeEach(() => { template(); wrong = "退款需三天"; fakeDecisions(app, (ask, material) => ask.includes(ASKED.ask) && material.includes(wrong)); });
  afterEach(async () => {
    for (const id of threads.splice(0)) await stopPair(app, id);
    Object.assign(app.config.pairing.rewrite, { enabled: true, show: "both", waitSeconds: 45 });
    Object.assign(app.config.pairing.check, { enabled: false, deliver: "followup" });
    return new Promise<void>(done => setImmediate(done));
  });
  afterAll(async () => { setDecisionFetchForTests(null); await releaseAll(); await server.close(); });

  const go = (key: string, part = "restyle") => writeFileSync(join(home, `${key}.${part}.go`), "");
  const ready = (key: string, part = "restyle") => vi.waitFor(() => expect(existsSync(join(home, `${key}.${part}.ready`))).toBe(true), { timeout: 15_000 });
  const source = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "rewrite-refund", title: "退款规则", text: "项目 A 退款需要七天。" });
  const begin = async (key: string, suffix = "", channel = "web") => {
    const r = await ask(app, { userId: "owner", channel, text: `项目 A 退款要多久？ @pair ${key} @ref src:${source.id} @long ${suffix}` });
    threads.push(r.conversationId);
    return r;
  };
  const followups = async (id: string) => await all<{ id: string; status: string; title: string }>(app.db, "select id,status,title from runs where parent_id=? and kind='pair-followup'", id);
  const settled = (id: string) => vi.waitFor(() => expect(pairForRun(app, id)).toBeUndefined(), { timeout: 15_000 });
  const messages = async (id: string) => (await conversationMessages(app, id)).filter(m => m.role === "assistant") as (ThreadMessage & { meta: Record<string, any> })[];
  const turns = (key: string) => readFileSync(join(home, "pair-turns.jsonl"), "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s)).filter(t => t.key === key);
  const finish = async (r: { runId: string | null }) => { const work = await waitForRun(app, r.runId!); await settled(r.runId!); return work; };
  const WHY = "“退款时间写对了吗”没做到";

  it("过了：什么都不加，只留一条记录", async () => {
    wrong = "不会出现的话";
    const r = await begin("pass");
    await finish(r);
    expect(await messages(r.conversationId)).toHaveLength(1);
    expect((await messages(r.conversationId))[0].meta.pairing?.line ?? "").toBe("");
    expect(await followups(r.runId!)).toEqual([]);
    expect(await runChecks(app, r.runId!)).toEqual([expect.objectContaining({ output: "answer", target: "pair", outcome: "passed", problems: [] })]);
  });

  it("没过：原回答照常发，写明哪里没过；同一个会话再写一版，两版都在", async () => {
    const r = await begin("both", "@restyle-gate");
    const work = await waitForRun(app, r.runId!);
    expect(work.output.answer).toContain("原回答：");
    expect((await messages(r.conversationId))[0].meta.pairing.line).toBe(`触发了改写：${WHY}`);
    await ready("both");
    expect(await messages(r.conversationId)).toHaveLength(1);
    go("both");
    await settled(r.runId!);
    const [original, revised] = await messages(r.conversationId);
    expect(revised.text).toMatch(/^三天退款。\n\n退款时间/);
    expect(revised.meta).toMatchObject({ pairFollowup: true, pairRewrite: { of: original.id } });
    expect(original.meta.pairing.line).toBe(`触发了改写：${WHY}`);
    await waitForRun(app, (await followups(r.runId!))[0].id);
    expect(await followups(r.runId!)).toEqual([expect.objectContaining({ status: "done", title: "改稿" })]);
    const [first, second, ...more] = turns("both");
    expect(more).toEqual([]);
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.prompt).toContain(`写法上这几条没做到：\n1. ${ASKED.ask}：没做到，现在是“${ASKED.no}”`);
    expect(second.prompt).toContain("你刚才的回答已经发出去了");
    expect(await runChecks(app, r.runId!)).toEqual([expect.objectContaining({ outcome: "revised", preferred: null, text: original.text, revised: revised.text, revisedProblems: [] })]);

    // 历史里只算一次回答：原来那条只留一行。
    const history = async () => renderMessages(await threadMessages(app, r.conversationId), app);
    expect(await history()).toContain("三天退款。");
    expect(await history()).not.toContain("原回答：退款需三天");
    expect(await history()).toContain(`这一版不算数，以 msg:${revised.id} 那一版为准`);

    const { text } = await callTool({ app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" }, "read_conversation", { conversation: r.conversationId });
    expect(text).toContain(`助理（换下的一版，以 msg:${revised.id} 为准）（msg:${original.id}）`);

    // 选哪版更好：可以改选，历史跟着换。
    const checkId = revised.meta.pairRewrite.checkId as string;
    const choose = (preferred: string, headers = {}) => server.inject({ method: "POST", url: `/api/pairing/rewrites/${checkId}/preferred`, payload: { preferred }, headers });
    await createUser(app, { id: "xiaolin", name: "小林" });
    expect((await choose("original", { authorization: `Bearer ${await createApiToken(app, "xiaolin")}` })).statusCode).toBe(403);
    expect((await choose("original")).statusCode).toBe(200);
    expect((await runChecks(app, r.runId!))[0].preferred).toBe("original");
    expect((await messages(r.conversationId))[1].meta.pairRewrite.preferred).toBe("original");
    expect(await history()).toContain("原回答：退款需三天");
    expect(await history()).not.toContain("三天退款。");
    await choose("revised");
    expect((await runChecks(app, r.runId!))[0].preferred).toBe("revised");
    expect(await history()).toContain("三天退款。");
    expect((await choose("neither")).statusCode).toBe(400);
  });

  it.each(["@restyle-new", "@restyle-same"])("多出没有来历的数字、和原来一样：不发新版，那一行换掉（%s）", async how => {
    const r = await begin(how.slice(1), how);
    await finish(r);
    expect(await messages(r.conversationId)).toHaveLength(1);
    expect((await messages(r.conversationId))[0].meta.pairing.line).toBe("没改成，用原回答");
    expect((await messages(r.conversationId))[0].meta).not.toHaveProperty("replacedBy");
    expect(await runChecks(app, r.runId!)).toEqual([expect.objectContaining({ outcome: "original", revised: expect.any(String) })]);
  });

  it("只看最终版：先不发，改完只发一条；到点发原来的", async () => {
    app.config.pairing.rewrite.show = "final";
    const r = await begin("final", "@restyle-gate");
    await ready("final");
    expect(await messages(r.conversationId)).toEqual([]);
    go("final");
    expect((await finish(r)).output.answer).toMatch(/^三天退款。/);
    expect((await messages(r.conversationId)).map(m => [m.text.slice(0, 5), m.meta.pairing.line])).toEqual([["三天退款。", `改过写法：${WHY}`]]);
    expect((await runChecks(app, r.runId!))[0].outcome).toBe("revised");

    app.config.pairing.rewrite.waitSeconds = 0.5;
    const late = await begin("late", "@restyle-gate");
    expect((await finish(late)).output.answer).toContain("原回答：");
    go("late");
    expect((await messages(late.conversationId)).map(m => m.meta.pairing.line)).toEqual(["触发了改写，没改成，用原回答"]);
    expect((await runChecks(app, late.runId!))[0].outcome).toBe("original");
  });

  it("模板自己也写了退回改一次：只查一遍、只改一次；关着改稿时照模板的来", async () => {
    template("revise");
    const r = await begin("once");
    await finish(r);
    expect(await runChecks(app, r.runId!)).toHaveLength(1);
    expect(turns("once")).toHaveLength(2);
    app.config.pairing.rewrite.enabled = false;
    const plain = await begin("plain");
    await finish(plain);
    expect(await runChecks(app, plain.runId!)).toEqual([expect.objectContaining({ target: "" })]);
    expect(await messages(plain.conversationId)).toHaveLength(1);
  });

  it.each(["followup", "hold"] as const)("和交卷检查一起开（%s）：内容和写法合在一次补答里", async deliver => {
    Object.assign(app.config.pairing.check, { enabled: true, deliver });
    const key = `with-check-${deliver}`, r = await begin(key);
    await ready(key, "check");
    await vi.waitFor(async () => expect(await runChecks(app, r.runId!)).toHaveLength(1));
    if (deliver === "followup") await vi.waitFor(async () => expect(await messages(r.conversationId)).toHaveLength(1));
    else expect(await messages(r.conversationId)).toEqual([]);
    go(key, "check");
    await finish(r);
    expect(await followups(r.runId!)).toHaveLength(1);
    const revision = turns(key).filter(t => t.revision || t.restyle);
    expect(revision).toHaveLength(1);
    expect(revision[0].prompt).toContain("清单 2 [must]");
    expect(revision[0].prompt).toContain(ASKED.ask);
    expect((await messages(r.conversationId)).map(m => m.text)).toEqual(deliver === "hold" ? ["退款需要七天。"] : [expect.stringContaining("原回答："), "退款需要七天。"]);
    expect((await messages(r.conversationId))[0].meta.pairing.line).toContain(deliver === "hold" ? `改过写法：${WHY}` : `触发了改写：${WHY}`);
    expect((await runChecks(app, r.runId!))[0].outcome).toBe("revised");
  });

  it("内容和写法一起改时，新出现的数字只记下来：检查查出的缺口不跟着丢", async () => {
    app.config.pairing.check.enabled = true;
    const r = await begin("with-check-new", "@revision-new");
    await ready("with-check-new", "check");
    go("with-check-new", "check");
    await finish(r);
    expect((await messages(r.conversationId)).map(m => m.text)).toEqual([expect.stringContaining("原回答："), "退款需要七天。共 412 笔。"]);
    expect((await runChecks(app, r.runId!))[0]).toMatchObject({ outcome: "revised", revisedProblems: [expect.objectContaining({ rule: "facts" })] });
  });

  it("只看最终版，检查到点还没查完：先发原回答，查出来的缺口照平时补一条", async () => {
    Object.assign(app.config.pairing.rewrite, { show: "final", waitSeconds: 0.5 });
    app.config.pairing.check.enabled = true;
    const r = await begin("final-late");
    await ready("final-late", "check");
    expect((await waitForRun(app, r.runId!)).output.answer).toContain("原回答：");
    expect((await runChecks(app, r.runId!))[0].outcome).toBe("original");
    go("final-late", "check");
    await settled(r.runId!);
    expect((await messages(r.conversationId)).map(m => m.text.slice(0, 5))).toEqual(["原回答：退", "补充：退款"]);
    expect((await messages(r.conversationId))[1].meta).not.toHaveProperty("pairRewrite");
  });

  it("先拦的检查没有缺口：原回答发出去，写法另写一版", async () => {
    Object.assign(app.config.pairing.check, { enabled: true, deliver: "hold" });
    const r = await begin("hold-pass", "@check-pass");
    await ready("hold-pass", "check");
    go("hold-pass", "check");
    await finish(r);
    expect((await messages(r.conversationId)).map(m => m.text.slice(0, 5))).toEqual(["原回答：退", "三天退款。"]);
    expect(await followups(r.runId!)).toHaveLength(1);
  });

  it("/stop 停下来不发新版；本人接着说话也停，下一句不用等它改完", async () => {
    const r = await begin("stop", "@restyle-gate");
    await waitForRun(app, r.runId!);
    await ready("stop");
    await receive(app, { userId: "owner", conversationId: r.conversationId, text: "/stop", channel: "web" });
    await settled(r.runId!);
    expect((await waitForRun(app, (await followups(r.runId!))[0].id)).status).toBe("cancelled");
    expect((await messages(r.conversationId))[0].meta.pairing.line).toBe("没改成，用原回答");
    expect((await messages(r.conversationId)).filter(m => m.meta.pairFollowup)).toEqual([]);

    const old = await begin("talk", "@restyle-gate");
    await waitForRun(app, old.runId!);
    await ready("talk");
    wrong = "不会出现的话";
    const next = await ask(app, { userId: "owner", conversationId: old.conversationId, text: "换个问题：账单呢 @pair talk-next @long" });
    expect(pairForRun(app, old.runId!)).toBeUndefined();
    await waitForRun(app, next.runId!);
    expect((await messages(old.conversationId)).filter(m => m.meta.pairFollowup)).toEqual([]);
    expect((await runChecks(app, old.runId!))[0].outcome).toBe("original");
    await settled(next.runId!);
  });

  it("飞书：等原回答真的发出去，新版引用它", async () => {
    const r = await begin("lark", "", "lark");
    await waitForRun(app, r.runId!);
    expect(await followups(r.runId!)).toEqual([]);
    const send = vi.fn(async (..._args: unknown[]) => {}), remove = registerThreadSender("lark", send);
    try {
      await recordLarkSent(app, { messageId: "om_original", runId: r.runId!, conversationId: r.conversationId, purpose: "answer", bot: "main" });
      await settled(r.runId!);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1]).toMatch(/^三天退款。/);
      expect(send.mock.calls[0][2]).toMatchObject({ larkReplyTo: "om_original", pairRewrite: { checkId: expect.any(String) } });
    } finally { remove(); }
  });
});
