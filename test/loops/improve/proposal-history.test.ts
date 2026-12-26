import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { addIgnoreRule } from "../../../src/kernel/asks/notify-lessons.ts";
import { moduleEnabled, setDisabledModules } from "../../../src/kernel/modules/switch.ts";
import { historyProposalKind as provider } from "../../../src/loops/improve/proposals/history.ts";
import { commandProposalHistory, learnedExamples } from "../../../src/loops/improve/command-learning.ts";
import { runAudience } from "../../../src/kernel/identity/permissions.ts";
import { testApp } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const caller = { userId: "owner", runId: null };
beforeEach(async () => { app = await testApp(); });
afterEach(() => { setDisabledModules([]); app.db.close(); rmSync(app.home, { recursive: true, force: true }); });
async function old(id: string, state = "asked", runId: string | null = null) {
  await run(app.db, "insert into command_trouble_proposals(id,plugin,ask_id,run_id,examples,repo,state,created_at,updated_at) values(?,?,'old-ask',?,'[]',null,?,?,?)",
    id, "sample-plugin", runId, state, "2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z");
}

it("旧命令提议保留原状态且 actions 为空，不提供复活动作，决定被拒", async () => {
  for (const state of ["asked", "running", "declined", "text"]) await old(state, state);
  const original = await learnedExamples(app, "sample-plugin");
  const page = await provider.list(app, { limit: 20 }, caller);
  expect(page.entries.map(entry => entry.nativeState).sort()).toEqual(["asked", "declined", "running", "text"]);
  for (const entry of page.entries) {
    const detail = await provider.read(app, entry.ref.id, caller);
    expect(detail.actions).toEqual([]);
    expect(detail.proposal.state).toBe(entry.nativeState === "declined" ? "rejected" : "expired");
    await expect(provider.validate(app, detail.proposal, caller)).rejects.toMatchObject({ status: 409 });
  }
  expect(provider.adopt).toBeUndefined();
  expect(provider.reject).toBeUndefined();
  expect(provider.undo).toBeUndefined();
  expect(provider.withdraw).toBeUndefined();
  expect(await learnedExamples(app, "sample-plugin")).toEqual(original);
});

it("进化页现有来源只读桥接，保留原链接并移除原撤回动作", async () => {
  const rule = await addIgnoreRule(app, "owner", "例行构建完成不用提醒", "构建完成");
  const page = await provider.list(app, { limit: 20 }, caller);
  expect(page.entries).toHaveLength(1);
  const detail = await provider.read(app, `notify-rule:${rule.id}`, caller);
  expect(detail.proposal).toMatchObject({ ref: { kind: "improve.history", id: `notify-rule:${rule.id}` }, nativeState: "applied", state: "applied", change: { actions: [] } });
  expect(detail.actions).toEqual([]);
  expect((detail.originView as { entry: { actions: string[] } }).entry.actions).toEqual([]);
  expect(provider.summary(detail.proposal).link).toContain("#/evolution?change=");
  await expect(provider.validate(app, detail.proposal, caller)).rejects.toMatchObject({ status: 409 });
});

it("原进化页按安装者隔离，成员读不到列表和直链", async () => {
  await old("legacy");
  await createUser(app, { id: "member", name: "小王" });
  const member = { userId: "member", runId: null };
  await expect(provider.list(app, { limit: 20 }, member)).resolves.toEqual({ entries: [], next: null });
  await expect(provider.read(app, "command:legacy", member)).rejects.toMatchObject({ status: 403 });
});

it("旧命令的运行被隐藏时，列表和详情都不泄露", async () => {
  await createUser(app, { id: "member", name: "小林" });
  const spaceId = personalSpaceId("member");
  const job = await createRun(app, { userId: "member", kind: "ask", spaceId, title: "私人记录", input: { spaces: [spaceId] } });
  await old("private", "text", job.id);
  app.config.members.ownerSeesPersonal = false;
  expect(await commandProposalHistory(app, await runAudience(app, "owner"), { limit: 20 })).toEqual([]);
  expect((await provider.list(app, { limit: 20 }, caller)).entries).toEqual([]);
  await expect(provider.read(app, "command:private", caller)).rejects.toMatchObject({ status: 404 });
});

it("模块关闭不出历史也不能直链读取，重新打开可恢复展示", async () => {
  await old("legacy");
  setDisabledModules(["improve"]);
  expect(moduleEnabled("improve")).toBe(false);
  expect(await provider.list(app, { limit: 20 }, caller)).toEqual({ entries: [], next: null });
  await expect(provider.read(app, "command:legacy", caller)).rejects.toMatchObject({ status: 404 });
  setDisabledModules([]);
  expect((await provider.read(app, "command:legacy", caller)).actions).toEqual([]);
});

it("同时间历史按稳定游标分页，筛选状态和空间", async () => {
  for (const id of ["a", "b", "c"]) await old(id, id === "b" ? "declined" : "text");
  const first = await provider.list(app, { limit: 1 }, caller);
  expect(first.entries[0].ref.id).toBe("command:a");
  const second = await provider.list(app, { limit: 1, cursor: first.next! }, caller);
  expect(second.entries[0].ref.id).toBe("command:b");
  const third = await provider.list(app, { limit: 1, cursor: second.next! }, caller);
  expect(third.entries[0].ref.id).toBe("command:c");
  expect(third.next).toBeNull();
  expect((await provider.list(app, { limit: 20, state: "rejected" }, caller)).entries.map(entry => entry.ref.id)).toEqual(["command:b"]);
  expect(await provider.list(app, { limit: 20, space: "personal" }, caller)).toEqual({ entries: [], next: null });
});
