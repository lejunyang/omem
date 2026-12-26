import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { callTool, revokeToolToken, type ToolContext } from "../../../../src/agents/tools.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { recordDecision } from "../../../../src/kernel/asks/decision-log.ts";
import { decideProposal, readProposalDetail } from "../../../../src/kernel/proposals/service.ts";
import { testApp } from "../../../helpers.ts";

const task = "heartbeat-precheck";
const caller = { userId: "owner", runId: null };
const read = "read_decision_plan", save = "save_decision_plan", propose = "propose_decision_plan";
const change = { task, scope: "global", edit: [{ id: "related", instructions: "项目 A 需要今天处理吗？" }], reason: "关注今天的安排" };
let app: Awaited<ReturnType<typeof testApp>>;
let ctx: ToolContext;

beforeEach(async () => {
  app = await testApp();
  const run = await createRun(app, { kind: "heartbeat", userId: caller.userId, spaceId: "personal", title: "巡检" });
  ctx = { app, userId: caller.userId, runId: run.id, role: "heartbeat", actor: "agent", spaceId: "personal", spaces: null, tools: null };
});
afterEach(() => app.db.close());

it("巡检运行只能读和提议，主助手对话可以直接改和撤回", async () => {
  app.baseUrl = "http://127.0.0.1:1";
  const prep = await prepareRun(app, {
    actor: { role: "heartbeat" }, spaceId: ctx.spaceId, runId: ctx.runId, scene: { chat: false, kind: "heartbeat" }, addTools: [save],
  });
  expect([read, save, propose].filter(t => prep.tools.has(t))).toEqual([read, propose]);
  await revokeToolToken(prep.token);
  expect((await callTool(ctx, save, change)).isError).toBe(true);
  const assistant = { ...ctx, role: "assistant", runId: null };
  const before = await callTool(assistant, read, { task });
  expect(JSON.parse(before.text).plan.questions[0].id).toBe("related");
  const saved = await callTool(assistant, save, change);
  expect(JSON.parse(saved.text).plan.questions[0]).toMatchObject(change.edit[0]);
  expect((await callTool(assistant, save, { task, scope: "global", revert: true, reason: "恢复原题" })).isError).toBe(false);
  expect(await callTool(ctx, read, { task })).toEqual(before);
});

it("巡检和精读各自只能提议自己的方案，运行种类也要相符", async () => {
  const ingest = await createRun(app, { kind: "ingest", userId: caller.userId, spaceId: "personal", title: "精读", input: { sourceIds: [] } });
  const other = { ...change, task: "ingest-precheck", edit: [{ ...change.edit[0], id: "mine" }] };
  expect((await callTool(ctx, read, { task: other.task })).isError).toBe(true);
  expect((await callTool(ctx, propose, other)).isError).toBe(true);
  expect((await callTool({ ...ctx, role: "ingest", runId: ingest.id }, propose, change)).isError).toBe(true);
  expect((await callTool({ ...ctx, runId: ingest.id }, propose, change)).isError).toBe(true);
  expect((await callTool(ctx, propose, change)).isError).toBe(false);
});

it("巡检只能提议本批会话，采纳前看回放，撤销后还原", async () => {
  const [source, other] = await seqMap(["oc_a", "oc_b"], async chat => (await appendToSource(app, {
    kind: "chat", spaceId: "personal", uri: `lark:${chat}`, title: "项目 A", lines: ["周五验收"],
  })).id);
  const view = async () => JSON.parse((await callTool(ctx, read, { task, chat: source })).text);
  const before = await view();
  const { type, instructions, yes, no } = before.plan.questions[0];
  await recordDecision(app, "heartbeat", { type, instructions, yes, no }, "{}", {
    by: "预查", choice: "yes", probabilities: { yes: 0.95, no: 0.05 }, confidence: 0.95,
  }, { ref: ctx.runId!, sources: [source] });
  const request = (chat: string) => callTool(ctx, propose, { ...change, scope: "chat", chat });
  expect((await request(other)).text).toContain("这批正在读的会话");
  const result = await request(source);
  expect(result.isError, result.text).toBe(false);
  const { ref } = JSON.parse(result.text);
  const { proposal, review } = await readProposalDetail(app, caller, ref);
  expect(proposal).toMatchObject({
    title: "改「要不要起一次巡检」的判断（oc_a）", state: "pending", decision: { action: "settings.manage" },
    change: { task, scope: "chat", scope_id: "oc_a", replay: { recomputed: 1 } },
  });
  expect(await view()).toEqual(before);
  const applied = await decideProposal(app, caller, ref, { action: "adopt", version: proposal.version, askId: review!.askId });
  expect((await view()).plan.questions[0]).toMatchObject(change.edit[0]);
  await decideProposal(app, caller, ref, { action: "undo", version: applied.version });
  expect(await view()).toEqual(before);
});
