import { afterEach, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import { all, run } from "../../../src/core/db.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { callTool, revokeToolToken } from "../../../src/agents/tools.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import * as quota from "../../../src/kernel/agent/accounts/quota.ts";
import { getRun } from "../../../src/kernel/agent/run/runs.ts";
import { collectNightly, deleteCase } from "../../../src/loops/improve/evals/cases.ts";
import { labelHistory } from "../../../src/loops/improve/evals/knowledge/expectations.ts";
import { investigation, queueAuthors, runAuthor } from "../../../src/loops/improve/evals/knowledge/author.ts";
import { nominate } from "../../../src/loops/improve/evals/knowledge/leads.ts";
import { testApp, pastAsk, oldSource } from "./eval-fixture.ts";

const userId = "owner", spaceId = "personal";
const reply = { profileId: "fake", text: "已提交", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
afterEach(() => { vi.restoreAllMocks(); });
async function setup() {
  const app = await testApp();
  const id = await oldSource(app, "payment.md", "到账时间", "核实到账时间要找支付成功的时间。");
  const a = await pastAsk(app, "怎么判断退款到了？", "原答错误地使用了申请时间", { minutesAgo: 180 });
  await run(app.db, "update runs set status='running' where id=?", a.runId);
  await nominate(app, userId, a.runId, { reason: "another-source", question: "后选的问题", gap: "可能是时间混淆" });
  await run(app.db, "update runs set status='done' where id=?", a.runId);
  const [caseId] = (await collectNightly(app)).added;
  expect(caseId).toBeTruthy();
  const choose = () => {
    app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")] })];
    app.config.agents.default = "fake";
    app.config.agents.roles["eval-author"] = "fake";
  };
  const start = async (runId: string) => {
    await run(app.db, "update runs set status='running' where id=?", runId);
    const work = { app, run: await getRun(app, runId), signal: new AbortController().signal, output() {}, event() {} };
    const call = (tool: string, args: Record<string, unknown>) =>
      callTool({ app, role: "eval-author", userId, spaceId, spaces: [spaceId], actor: "agent", runId, tools: new Set(investigation) }, tool, args);
    return { work, call };
  };
  return { app, caseId, id, choose, start };
}

it("专用角色未选模型、没额度或已有队列时不再排；先独立打开依据，封存之后才看反馈，只交一次草稿", async () => {
  const { app, caseId, id, choose, start } = await setup();
  expect(await queueAuthors(app)).toEqual([]);
  choose();
  const low = vi.spyOn(quota, "quotaAvoid").mockResolvedValue("已用完");
  expect(await queueAuthors(app)).toEqual([]);
  low.mockRestore();
  const jobs = await queueAuthors(app);
  expect(jobs).toHaveLength(1);
  expect(await queueAuthors(app)).toHaveLength(0);
  const [job] = jobs, { work, call } = await start(job);
  app.baseUrl = "http://127.0.0.1:1";
  const prep = await runner.prepareRun(app, { actor: { role: "eval-author" }, investigationTools: investigation, runKind: "eval-author",
    runId: job, userId, profileId: "fake", spaceId, spaces: [spaceId], noExtraMcp: true });
  expect([...prep.tools].sort()).toEqual(investigation);
  await revokeToolToken(prep.token);
  const read = { kind: "source", id, from: 1, to: 1 };
  const key = { required: [{ label: "成功时间", anyOf: [read] }] };
  const seal = () => call("submit_eval_evidence", { step: "seal", key, note: "以实际到账的回执为准" });
  const draft = () => call("submit_eval_evidence", { step: "draft", note: "原答混淆了申请与到账，需人工核实" });
  const model = vi.spyOn(runner, "runRole").mockImplementation(async (_, input) => {
    expect(input.task).toContain("怎么判断退款到了");
    expect(input.task).not.toMatch(/后选的问题|可能是时间混淆|原答错误|申请时间/);
    expect(input).toMatchObject({ independentEvidence: true, fixedAI: true, ownAI: true, noExtraMcp: true, reuseSession: false });
    expect((await draft()).isError).toBe(true);
    expect((await seal()).isError).toBe(true);
    const found = await call("find_eval_evidence", { query: "到账时间" });
    expect(found.text).toContain(id);
    const source = await call("find_eval_evidence", { read });
    expect(source.text).toContain("支付成功的时间");
    const after = await seal();
    expect(after.text).toContain("原答错误地使用了申请时间");
    expect((await seal()).isError).toBe(true);
    expect((await call("submit_eval_evidence", { step: "draft", key, note: "另换一个依据" })).isError).toBe(true);
    const saved = await draft();
    expect(saved.isError, saved.text).toBe(false);
    expect((await draft()).isError).toBe(true);
    return reply;
  });
  expect(await runAuthor(work)).toMatchObject({ revision: expect.any(String) });
  expect(await labelHistory(app, userId, caseId)).toMatchObject([{ state: "draft", origin: "independent", reviewer: null }]);
  await runAuthor(work);
  expect(model).toHaveBeenCalledTimes(1);
  expect(await queueAuthors(app)).toEqual([]);
  expect(await all(app.db, "select 1 from eval_cohorts")).toHaveLength(0);
});

it("排队之后删除候选，旧运行不能再叫模型或写入标准", async () => {
  const { app, caseId, choose, start } = await setup();
  choose();
  const [id] = await queueAuthors(app);
  const model = vi.spyOn(runner, "runRole").mockResolvedValue(reply);
  const { work, call } = await start(id);
  await deleteCase(app, caseId, userId);
  await runAuthor(work);
  expect(model).not.toHaveBeenCalled();
  expect((await call("find_eval_evidence", { query: "到账时间" })).isError).toBe(true);
  expect(await all(app.db, "select 1 from eval_expectations")).toHaveLength(0);
});

it("封存后原件换版，原行号还能打开也不能沿用；转人工后不再重复付费", async () => {
  const { app, caseId, id, choose, start } = await setup();
  choose();
  const [runId] = await queueAuthors(app);
  const { work, call } = await start(runId);
  vi.spyOn(runner, "runRole").mockImplementation(async () => {
    const read = { kind: "source", id, from: 1, to: 1 };
    expect((await call("find_eval_evidence", { read })).isError).toBe(false);
    const key = { required: [{ label: "到账时间", anyOf: [read] }] };
    expect((await call("submit_eval_evidence", { step: "seal", key, note: "读了原件" })).isError).toBe(false);
    await oldSource(app, "payment.md", "退款时间", "原来这一行已经改为退款申请时间。");
    expect((await call("submit_eval_evidence", { step: "draft", note: "沿用上一版" })).isError).toBe(true);
    return reply;
  });
  expect(await runAuthor(work)).toMatchObject({ summary: expect.stringContaining("手工核实") });
  expect(await labelHistory(app, userId, caseId)).toHaveLength(0);
  expect(await queueAuthors(app)).toEqual([]);
});
