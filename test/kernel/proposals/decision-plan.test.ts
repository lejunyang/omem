import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { appendToSource } from "../../../src/context/sources/store.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { openProposalAsk } from "../../../src/kernel/proposals/asks.ts";
import { decideProposal, readProposalDetail } from "../../../src/kernel/proposals/service.ts";
import { testApp } from "../../helpers.ts";

const task = "ingest-precheck", caller = { userId: "owner", runId: null };
const add = [{ id: "release", instructions: "项目 A 的交付时间变了吗？" }];
const change = { task, scope: "chat", chat: "oc_a", add, reason: "留意改期" };
let app: Awaited<ReturnType<typeof testApp>>;
let ctx: ToolContext;

beforeEach(async () => {
  app = await testApp();
  const sourceIds = await seqMap(["oc_a", "oc_b"], async chat => (await appendToSource(app, {
    kind: "chat", spaceId: "personal", uri: `lark:${chat}`, title: "项目 A", lines: ["周五交付"],
  })).id);
  const runId = (await createRun(app, { kind: "ingest", userId: caller.userId, title: "精读", spaceId: "personal",
    input: { sourceIds, readingTiers: { [sourceIds[0]]: { tier: "normal" } } } })).id;
  ctx = { app, userId: caller.userId, spaceId: "personal", runId, role: "ingest", actor: "agent", spaces: null, tools: null };
});
afterEach(() => app.db.close());

const propose = (args: object = change) => callTool(ctx, "propose_decision_plan", args);
const read = async () => JSON.parse((await callTool(ctx, "read_decision_plan", { task, chat: "oc_a" })).text);

it("精读提议先给本人看回放，采纳才写一层，撤销恢复原版", async () => {
  await callTool({ ...ctx, role: "assistant", runId: null }, "save_decision_plan", {
    task, scope: "chat", chat: "oc_a", locked: ["facts"], reason: "保留事实题",
  });
  const before = await read();
  const result = await propose();
  expect(result.isError, result.text).toBe(false);
  const { ref } = JSON.parse(result.text);
  const detail = await readProposalDetail(app, caller, ref);
  expect(detail.proposal).toMatchObject({ state: "pending", decision: { action: "settings.manage" },
    from: { level: "personal", userId: caller.userId, spaceId: "personal" },
    change: { task, scope: "chat", scope_id: "oc_a", patch: { add }, reason: change.reason, replay: { recomputed: 0 } },
    origin: { type: "agent", runId: ctx.runId } });
  expect((await openProposalAsk(app, ref))?.policy.users).toEqual(["owner"]);
  expect(detail.diff[1].after).toContain("多读");
  expect(await read()).toEqual(before);
  const applied = await decideProposal(app, caller, ref, { action: "adopt", version: detail.proposal.version, askId: detail.review!.askId });
  expect(applied.state).toBe("applied");
  const current = await read();
  expect(current.plan.questions.at(-1)).toMatchObject(add[0]);
  expect(current.layers[0]).toMatchObject({ id: applied.resultRefs[0], by: "proposal", replaces: before.layers[0].id });
  await decideProposal(app, caller, ref, { action: "undo", version: applied.version });
  expect(await read()).toEqual(before);
});

it("限当前批次，已分给别处的材料也不能提。全局和会话共用三条待决定名额", async () => {
  expect((await propose({ ...change, chat: "oc_b" })).text).toContain("这批正在读的会话");
  expect((await propose({ ...change, scope: "mine" })).isError).toBe(true);
  expect((await propose()).isError).toBe(false);
  const global = { task, scope: "global", add, reason: "留意改期" };
  expect((await propose(global)).isError).toBe(false);
  const attempts = await Promise.all([propose(global), propose(global)]);
  expect(attempts.filter(result => !result.isError)).toHaveLength(1);
  expect(attempts.find(result => result.isError)?.text).toContain("3 条待决定");
});

it("精读提议在当前会话恢复全局停用的题，采纳后生效，撤销后仍停用", async () => {
  await callTool({ ...ctx, role: "assistant", runId: null }, "save_decision_plan", {
    task, scope: "global", disable: ["facts"], reason: "暂停事实题",
  });
  const before = await read();
  const result = await propose({ task, scope: "chat", chat: "oc_a", enable: ["facts"], reason: "项目 A 需要记下新约定" });
  expect(result.isError, result.text).toBe(false);
  const { ref } = JSON.parse(result.text);
  const { proposal, review } = await readProposalDetail(app, caller, ref);
  expect(proposal.change).toMatchObject({ patch: { enable: ["facts"] } });
  expect(await read()).toEqual(before);
  const applied = await decideProposal(app, caller, ref, { action: "adopt", version: proposal.version, askId: review!.askId });
  expect((await read()).plan.questions[1].id).toBe("facts");
  await decideProposal(app, caller, ref, { action: "undo", version: applied.version });
  expect(await read()).toEqual(before);
});

it("采纳合并提议之后用户新加的题，撤销只对这次采纳写入的那一版生效", async () => {
  const { ref } = JSON.parse((await propose()).text);
  const { proposal, review } = await readProposalDetail(app, caller, ref);
  const save = (id: string) => callTool({ ...ctx, role: "assistant", runId: null }, "save_decision_plan",
    { ...change, add: [{ id, instructions: "有人等答复吗？" }] });
  await save("before");
  const applied = await decideProposal(app, caller, ref, { action: "adopt", version: proposal.version, askId: review!.askId });
  expect((await read()).plan.questions.slice(-2).map((q: { id: string }) => q.id)).toEqual(["before", "release"]);
  await save("after");
  await expect(decideProposal(app, caller, ref, { action: "undo", version: applied.version })).rejects.toThrow("已经被替换");
  expect((await read()).plan.questions.at(-1).id).toBe("after");
});
