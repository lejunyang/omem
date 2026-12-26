import { afterEach, expect, it, vi } from "vitest";
import { answerAsk, getAsk } from "../../src/kernel/asks/asks.ts";
import { notifyCodeStop } from "../../src/loops/coding/code-stops.ts";
import { retryRun } from "../../src/kernel/agent/run/retry.ts";
import { addRunEvent, createRun, getRun, listRuns, runUser, setRunOutput } from "../../src/kernel/agent/run/runs.ts";
import { createCodeRound } from "../../src/loops/supervise/supervisor-code.ts";
import { one, run } from "../../src/core/db.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { addMember, createUser, removeMember, updateUser } from "../../src/core/users.ts";
import { testApp } from "../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

async function setup() {
  const app = await testApp();
  apps.push(app);
  await createSpace(app, { id: "project", name: "项目 A" });
  await createUser(app, { id: "editor", name: "编辑成员" });
  await addMember(app, "project", "editor", "editor");
  const start = (kind: "code" | "ask" | "agent", input: Record<string, unknown> = {}) =>
    createRun(app, { kind, spaceId: "project", title: "核对说明", userId: "editor", input });
  const fail = (id: string) => run(app.db, "update runs set status='failed' where id=?", id);
  return { app, start, fail };
}

it("重试时不能把档案会话或已选的编码环境交给另一个人", async () => {
  const { app, start, fail } = await setup();
  for (const kind of ["agent", "ask", "code"] as const) {
    const r = await start(kind, kind === "agent" ? { silent: true } : { userId: "editor" });
    await addRunEvent(app, r.id, "session", { sessionId: "sample-session" });
    await fail(r.id);
    const count = (await listRuns(app)).length;
    await expect(retryRun(app, r.id, "owner")).rejects.toMatchObject({ status: 403 });
    expect(await listRuns(app)).toHaveLength(count);
    const next = await retryRun(app, r.id, "editor");
    expect(await runUser(app, next.id)).toBe("editor");
    if (kind === "agent") expect(next.input.resumeSessionId).toBe("sample-session");
  }
});

it("旧子运行沿父运行查用户，按当前授权重算范围，停用后不能再恢复", async () => {
  const { app, start, fail } = await setup();
  const parent = await start("ask");
  const child = await createRun(app, { userId: await runUser(app, parent.id), kind: "agent", title: "整理", parentId: parent.id });
  await fail(child.id);
  await run(app.db, "update runs set user_id=null where id=?", child.id);
  await removeMember(app, "project", "editor");
  const next = await retryRun(app, child.id);
  const row = (await one<{ user_id: string; scope: string }>(app.db, "select user_id,scope from runs where id=?", next.id))!;
  expect(row.user_id).toBe("editor");
  expect(JSON.parse(row.scope)).not.toContain("project");
  await updateUser(app, "editor", { disabled: true });
  await expect(retryRun(app, child.id)).rejects.toMatchObject({ status: 403 });
});

it("恢复额度等待之前先核对卡片上的用户", async () => {
  const { app, start } = await setup();
  const r = await start("code");
  const quotaWait = { until: new Date(Date.now() + 3600000).toISOString(), tries: 2 };
  await setRunOutput(app, r.id, { quotaWait });
  await expect(retryRun(app, r.id, "owner")).rejects.toMatchObject({ status: 403 });
  expect((await getRun(app, r.id)).output.quotaWait).toEqual(quotaWait);
  await expect(retryRun(app, r.id, "editor")).resolves.toMatchObject({ id: r.id, continued: true });
});

it("提问里残留的另一人身份和错误关联的额度等待都不能跟着重试", async () => {
  const { app, start, fail } = await setup();
  const ask = await start("ask", { userId: "owner" });
  await fail(ask.id);
  await expect(retryRun(app, ask.id)).rejects.toMatchObject({ status: 403 });
  const first = await start("code");
  const other = await createRun(app, { kind: "code", userId: "owner", title: "另一轮" });
  const quotaWait = { until: new Date(Date.now() + 3600000).toISOString(), tries: 2 };
  await setRunOutput(app, first.id, { quotaWait, codeChain: { lastCodeRunId: other.id } });
  await setRunOutput(app, other.id, { quotaWait });
  await expect(retryRun(app, first.id)).rejects.toMatchObject({ status: 403 });
  expect((await getRun(app, other.id)).output.quotaWait).toEqual(quotaWait);
});

it("编码没有挂长任务也不能把另一个人的工作区接到下一轮", async () => {
  const { app, start, fail } = await setup();
  const root = await start("code");
  await fail(root.id);
  const request = { kind: "code" as const, title: "下一轮", input: { continueFrom: root.id } };
  await expect(() => createCodeRound(app, { ...request, userId: "owner" })).rejects.toThrow(/同一用户/);
  const next = await createCodeRound(app, { ...request, userId: "editor" });
  expect(await runUser(app, next.id)).toBe("editor");
  await fail(next.id);
  await run(app.db, "update runs set user_id='owner' where id=?", next.id);
  await expect(retryRun(app, next.id)).rejects.toMatchObject({ status: 403 });
});

it("本人代点编码重试，下一轮仍归原成员，卡片指错人时不消费回答", async () => {
  const { app, start, fail } = await setup();
  for (const userId of ["owner", "editor"]) {
    const r = await start("code");
    await fail(r.id);
    await notifyCodeStop(app, r, new Error("测试任务中断"), userId);
    const ask = await getAsk(app, (await one<{ id: string }>(app.db, "select id from asks where run_id=? and user_id=?", r.id, userId))!.id);
    const answer = () => answerAsk(app, ask.id, { choice: 0, by: "owner" });
    if (userId === "owner") {
      await expect(answer()).rejects.toMatchObject({ status: 403 });
      expect((await getAsk(app, ask.id)).status).toBe(ask.status);
    } else {
      await answer();
      await vi.waitFor(async () => expect((await getAsk(app, ask.id)).result).toContain("已接着做"));
      const next = await listRuns(app, { kind: "code", status: "queued" });
      expect(next).toHaveLength(1);
      expect(await runUser(app, next[0].id)).toBe("editor");
    }
  }
});
