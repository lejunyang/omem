import { seqMap } from "../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { answerAsk, getAsk, listAsks } from "../../src/kernel/asks/asks.ts";
import { __testHandlers, createRun, getRun, runUser } from "../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../src/kernel/agent/prompt/specs.ts";
import { callTool, type ToolContext } from "../../src/agents/tools.ts";
import "../../src/kernel/agent/jobs.ts";
import { saveRole } from "../../src/kernel/identity/permissions.ts";
import { all } from "../../src/core/db.ts";
import { listNotifications } from "../../src/kernel/asks/notify.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { addMember, createUser } from "../../src/core/users.ts";
import { runSubjects } from "../../src/kernel/identity/run-subjects.ts";
import { endActing, setActing } from "../../src/loops/rules/acting.ts";
import { rested, testApp } from "../helpers.ts";

const { execute } = vi.hoisted(() => ({
  execute: vi.fn(async (_app: unknown, _input: unknown) => ({ text: "已核对", profileId: "fake", agent: "fake" })),
}));
vi.mock("../../src/kernel/agent/run/runner.ts", async orig => ({
  ...await orig<typeof import("../../src/kernel/agent/run/runner.ts")>(), runRole: execute,
}));

afterEach(() => { execute.mockClear(); });

async function fixture(forMember = true) {
  const app = await testApp();
  await saveRole(app, { id: "developer", name: "开发", scope: "global", permissions: ["code.delegate"] });
  await createUser(app, { id: "dev", name: "开发成员", role: "developer" });
  const rootPath = join(app.home, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", rootPath]);
  await createSpace(app, { id: "shop", name: "示例商城", kind: "repo", rootPath });
  await addMember(app, "shop", "dev", "editor");
  saveAgentSpec(app, { name: "check-x", description: "核对", prompt: "核对", status: "active", space: "shop" }, "user");
  const parent = await createRun(app, {
    kind: "agent", spaceId: "shop", title: "规则运行", userId: "owner",
    input: {
      rule: { id: "rule_x", name: "排查", runAs: ["dev"], ...(forMember && { runAsFor: "member" }) },
      spec: "assistant", task: "核对退款", fullAccess: true, execution: { profileId: "private" },
    },
  });
  await setActing(app, parent.id, "dev", forMember);
  const ctx: ToolContext = { app, actor: "agent", userId: "owner", spaceId: "shop", spaces: ["shop", "personal"], tools: null, runId: parent.id };
  const children = async () => seqMap(await all<{ id: string }>(app.db, "select id from runs where parent_id=?", parent.id), r => getRun(app, r.id));
  return { app, ctx, children, close: async () => { endActing(parent.id); await rested(); app.db.close(); } };
}

it.each([true, false])("规则转交档案和回复通知跟着受益人，替成员做事为 %s", async forMember => {
  const { app, ctx, children, close } = await fixture(forMember);
  try {
    const out = await callTool(ctx, "run_agent", { name: "check-x", task: "查退款" });
    expect(out.isError, out.text).toBe(false);
    const [child] = await children();
    const userId = forMember ? "dev" : "owner";
    expect(await runSubjects(app, child.id)).toMatchObject({ beneficiaryId: userId, identityId: userId });
    expect(child.input.assistantScope).toMatchObject({ userId, readScope: forMember ? ["shop"] : ctx.spaces });
    expect(child.input.fullAccess).toBe(forMember ? undefined : true);
    expect(child.input.execution).toEqual(forMember ? undefined : { profileId: "private" });
    if (forMember) {
      expect(child.input.rule).toEqual({ id: "rule_x", name: "排查" });
      expect(child.input.task).not.toContain("核对退款");
    }
    endActing(ctx.runId!);
    await __testHandlers.get("agent")!({ app, run: child, signal: new AbortController().signal, event: () => {} } as never);
    expect(execute.mock.calls[0][1]).toMatchObject({ userId });
    expect((await listNotifications(app, userId, 20)).some(n => n.body.includes("已核对"))).toBe(true);
    expect((await listNotifications(app, forMember ? "owner" : "dev", 20)).some(n => n.body.includes("已核对"))).toBe(false);
  } finally { await close(); }
});

it("规则替成员请教档案，保留成员和规则都可用的范围", async () => {
  const { app, ctx, children, close } = await fixture();
  try {
    const out = await callTool(ctx, "ask_agent", { name: "check-x", question: "退款怎么算" });
    expect(out.isError, out.text).toBe(false);
    expect(await runUser(app, (await children())[0].id)).toBe("dev");
    expect(execute.mock.calls[0][1]).toMatchObject({ userId: "dev", readScope: ["shop"] });
  } finally { await close(); }
});

it("缺少用户字段时拒绝调用，成员不能越过空间边界请教档案或使用本人的跨设备授权", async () => {
  const { app, ctx, children, close } = await fixture();
  try {
    saveAgentSpec(app, { name: "personal-x", description: "私有", prompt: "核对", status: "active", space: "personal" }, "user");
    const ask = (name: string) => callTool(ctx, "ask_agent", { name, question: "核对" });
    expect((await ask("personal-x")).isError).toBe(true);
    expect((await ask("check-x@other")).text).toContain("只有本人的运行");
    const own = await createRun(app, { kind: "agent", spaceId: "shop", title: "成员任务", userId: "dev" });
    // @ts-expect-error 模拟没有传使用人的旧调用方。
    const out = await callTool({ ...ctx, runId: own.id, userId: undefined }, "ask_agent", { name: "personal-x", question: "核对" });
    expect(out).toMatchObject({ isError: true, text: expect.stringContaining("缺少使用人") });
    expect(await children()).toHaveLength(0);
    expect(execute).not.toHaveBeenCalled();
  } finally { await close(); }
});

it.each([true, false])("编码交办和分支评审用同一个受益人，替成员做事为 %s", async forMember => {
  const { app, ctx, children, close } = await fixture(forMember);
  try {
    const args = { repo_spaces: ["shop"], task: "核对退款" };
    const code = await callTool(ctx, "delegate_code", { ...args, conditions: [] });
    expect(code.isError, code.text).toBe(false);
    const review = await callTool(ctx, "review_branch", { ...args, branch: "refund" });
    expect(review.isError, review.text).toBe(false);
    const userId = forMember ? "dev" : "owner";
    expect(await seqMap(await children(), r => runUser(app, r.id))).toEqual([userId, userId]);
    expect(ctx.userId).toBe("owner");
  } finally { await close(); }
});

it("交办要先批准时只有受益人能答，执行时继续按同一成员校验", async () => {
  const { app, ctx, children, close } = await fixture();
  try {
    app.config.approvals.tools = ["delegate_code"];
    app.config.approvals.waitSeconds = 0;
    const submit = () => callTool(ctx, "delegate_code", { repo_spaces: ["shop"], task: "查退款", conditions: [] });
    expect((await submit()).isError).toBe(false);
    const [card] = await listAsks(app, { userId: "dev", status: "pending" });
    expect(card).toMatchObject({ userId: "dev", answerers: ["dev"], conversationId: null });
    expect(await children()).toHaveLength(0);
    await expect(answerAsk(app, card.id, { by: "owner", approved: true })).rejects.toMatchObject({ status: 403 });
    expect((await getAsk(app, card.id)).status).toBe("pending");
    const result = await answerAsk(app, card.id, { by: "dev", approved: true });
    expect(result.result).toContain("运行");
    expect(await seqMap(await children(), c => runUser(app, c.id))).toEqual(["dev"]);

    expect((await submit()).isError).toBe(false);
    const [stale] = await listAsks(app, { userId: "dev", status: "pending" });
    endActing(ctx.runId!);
    await expect(answerAsk(app, stale.id, { by: "dev", approved: true })).rejects.toMatchObject({ status: 403 });
    await setActing(app, ctx.runId!, "dev", true);
    await expect(answerAsk(app, stale.id, { by: "dev", approved: true })).rejects.toMatchObject({ status: 403 });
    expect((await getAsk(app, stale.id)).status).toBe("pending");
    expect(await children()).toHaveLength(1);
  } finally { await close(); }
});

it("卡片已收下回答、尚未执行时切回本人，不执行失效的交办", async () => {
  const { app, ctx, children, close } = await fixture();
  try {
    app.config.approvals.tools = ["delegate_code"];
    app.config.approvals.waitSeconds = 0;
    await callTool(ctx, "delegate_code", { repo_spaces: ["shop"], task: "查退款", conditions: [] });
    const [card] = await listAsks(app, { userId: "dev", status: "pending" });
    await answerAsk(app, card.id, { by: "dev", approved: true, deferEffects: true });
    endActing(ctx.runId!);
    await setActing(app, ctx.runId!, "dev", true);
    await vi.waitFor(async () => expect((await getAsk(app, card.id)).result).toMatch(/失败.*失效/));
    expect(await children()).toHaveLength(0);
  } finally { await close(); }
});
