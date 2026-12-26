import { seqMap } from "../../../src/core/seq.ts";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import * as tools from "../../../src/agents/tools.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import * as gate from "../../../src/kernel/agent/commands/command-gate.ts";
import { __testHandlers, createRun, getRun, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { setChatSettings } from "../../../src/kernel/agent/session/threads.ts";
import { runSubjects } from "../../../src/kernel/identity/run-subjects.ts";
import { queueRuleSupplement, runActions } from "../../../src/loops/rules/actions.ts";
import { dispatchRuleEvent } from "../../../src/loops/rules/engine.ts";
import { pollFastRules } from "../../../src/loops/rules/fast.ts";
import { runProbes, saveProbe } from "../../../src/loops/rules/probes/probes.ts";
import { decideScript, runScript } from "../../../src/loops/rules/script.ts";
import { saveRule } from "../../../src/loops/rules/store.ts";
import type { RuleEvent, RuleInput } from "../../../src/loops/rules/types.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const member = "writer";
const personal = personalSpaceId(member);
const shop = "shop";
const next = { type: "agent", spec: "assistant", task: "查退款说明", reply: "none" } as const;
const event = (id: string): RuleEvent => ({
  key: `lark:${id}`, kind: "message", at: new Date().toISOString(), via: "test",
  chat: { id: "oc_shop", name: "项目 A", kind: "group" }, sender: { name: "小林", id: "ou_writer", kind: "user" },
  message: { id, text: "退款什么时候到账", type: "text", mentionsOwner: true, mentionsBot: false },
});

afterEach(async () => {
  setLarkCliForTests(null);
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: member, name: "小林" });
  await createSpace(app, { id: shop, name: "示例商城" });
  await setChatSettings(app, "lark", "oc_shop", { spaceId: shop });
  const save = (actions: RuleInput["actions"], waitMinutes = 0) => saveRule(app, {
    name: "查退款", description: "有人问退款时先核对说明", spaceId: shop, enabled: true,
    trigger: { event: "message", once: "event", waitMinutes, unless: [] },
    conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions,
  }, "user", "owner");
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  const jobs = async (kind: string) => seqMap(await all<{ id: string }>(app.db, "select id from runs where kind=?", kind), r => getRun(app, r.id));
  const stored = (job: Run) => one(app.db, "select user_id, space_id from runs where id=?", job.id);
  return { app, save, handle, jobs, stored };
}

it("等群里回应、延时接着做和等指定消息，都记规则的账号和空间", async () => {
  const { app, save, jobs, stored } = await setup();
  await save([next], 2);
  await save([{ type: "delay", minutes: 5 }, next]);
  await save([{ type: "wait-message", chatId: "oc_reply", minutes: 1, contains: "已退款" }, next]);
  await dispatchRuleEvent(app, event("om_shop"));
  const waiting = await jobs("rule-fire");
  expect(waiting).toHaveLength(3);
  expect(waiting.filter(r => r.input.wait)).toHaveLength(1);
  expect(waiting.filter(r => !r.input.actions)).toHaveLength(1);
  for (const job of waiting) {
    expect(await stored(job)).toEqual({ user_id: "owner", space_id: shop });
    expect(await runSubjects(app, job.id)).toMatchObject({ beneficiaryId: "owner", identityId: "owner" });
  }
});

it("延时恢复时先核对运行和空间，旧记录没有用户时还可以接着做", async () => {
  const { app, save, handle, jobs, stored } = await setup();
  await save([{ type: "delay", minutes: 1 }, next]);
  await dispatchRuleEvent(app, event("om_delay"));
  const [job] = await jobs("rule-fire");
  await run(app.db, "update runs set user_id=? where id=?", member, job.id);
  await expect(handle(job)).rejects.toThrow("主人");
  await run(app.db, "update runs set user_id=null, scope='[]' where id=?", job.id);
  await expect(handle(job)).rejects.toThrow("空间");
  expect(await jobs("agent")).toEqual([]);
  await run(app.db, "update runs set scope=null where id=?", job.id);
  await handle(job);
  const [action] = await jobs("agent");
  expect(await stored(action)).toEqual({ user_id: "owner", space_id: shop });
  expect(action.input.assistantScope).toMatchObject({ userId: "owner", spaces: [shop] });
});

it("等待期间规则换了空间，不把原来的消息带进新空间", async () => {
  const { app, save, jobs, handle } = await setup();
  const rule = await save([{ type: "delay", minutes: 1 }, next]);
  await dispatchRuleEvent(app, event("om_move"));
  const [job] = await jobs("rule-fire");
  await run(app.db, "update rules set space_id='personal' where id=?", rule.id);
  await expect(handle(job)).rejects.toThrow("规则的空间已变化");
  expect(await jobs("agent")).toHaveLength(0);
});

it("无权借用收件箱的临时规则不能等消息，旧等待也不能再读渠道", async () => {
  const { app, save, handle, jobs } = await setup();
  const rule = await save([{ type: "wait-message", chatId: "oc_reply", minutes: 1, contains: "已退款" }, next]);
  const e = event("om_wait");
  const temporary = { setBy: { userId: member, runId: null, agent: "助手" }, expiresAt: e.at, setAt: e.at, once: true, watch: "退款" };
  await expect(runActions(app, { ...rule, temporary }, e, "查退款")).rejects.toThrow("主人");
  expect(await jobs("rule-fire")).toHaveLength(0);
  await runActions(app, rule, e, "查退款");
  const [job] = await jobs("rule-fire");
  await run(app.db, "update runs set user_id=? where id=?", member, job.id);
  await expect(handle(job)).rejects.toThrow("主人");
});

it("旧唤醒不能借用本人账号搜索消息，同批其他规则仍然可以查", async () => {
  const { app } = await setup();
  const queries: string[] = [];
  setLarkCliForTests(async args => {
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    if (args.includes("+messages-search")) queries.push(args[args.indexOf("--query") + 1]);
    return { data: { has_more: false, messages: [] } };
  });
  const fast = (word: string) => saveRule(app, {
    name: word, description: "查退款进度", enabled: true, trigger: { event: "message", fast: true },
    conditions: { field: "message.text", op: "contains", value: word }, judge: "code", actions: [next],
  }, "user", "owner");
  const old = await fast("到账");
  const temporary = { setBy: { userId: member, runId: null, agent: "助手" }, once: true, watch: "到账" };
  await run(app.db, "update rules set temporary=? where id=?", JSON.stringify(temporary), old.id);
  await fast("退款");
  await pollFastRules(app);
  expect(queries).toEqual(["退款", "退款"]);
});

it("同一规则排着其他账号或其他空间的任务时，既不合并消息，也不恢复旧会话", async () => {
  const { app, save, jobs, stored } = await setup();
  const rule = await save([next]);
  const fire = async (id: string) => getRun(app, (await runActions(app, rule, event(id), "查退款"))[0].runId!);
  const other = await fire("om_old");
  await run(app.db, "update runs set user_id=? where id=?", member, other.id);
  const wrongSpace = await fire("om_changed");
  await run(app.db, "update runs set space_id='personal' where id=?", wrongSpace.id);
  const current = await fire("om_new");
  expect(await jobs("agent")).toHaveLength(3);
  expect(await stored(current)).toEqual({ user_id: "owner", space_id: shop });
  expect(current.input.resumeFromRun).toBeUndefined();
  expect(current.input.triggers).toMatchObject([{ messageId: "om_new" }]);
  expect((await fire("om_new2")).id).toBe(current.id);
  expect((await getRun(app, current.id)).input.triggers).toHaveLength(2);
  await expect(() => queueRuleSupplement(app, other, [{ messageId: "om_more", topicId: null, at: event("om_more").at, summary: "补充" }])).rejects.toThrow("主人");
  expect((await getRun(app, other.id)).input.triggers).toHaveLength(1);
});

it("预查继承父运行的成员，命令检查也按该成员执行，不能借它进别人的空间", async () => {
  const { app, stored } = await setup();
  const issue = vi.spyOn(tools, "issueToolToken");
  vi.spyOn(gate, "commandGateDir").mockReturnValue(app.home);
  await saveProbe(app, { name: "refund", description: "检查退款说明", runtime: "node", code: "console.log('ok')" }, "owner");
  const parent = await createRun(app, { kind: "first-look", userId: member, spaceId: personal, title: "关注" });
  const probe = (spaceId: string) => runProbes(app, { names: ["refund"], spaceId, parentId: parent.id, event: {}, texts: ["退款"] });
  const [result] = await probe(personal);
  expect(result).toMatchObject({ ok: true, output: "ok" });
  expect(await stored(await getRun(app, result.runId!))).toEqual({ user_id: member, space_id: personal });
  expect(issue).toHaveBeenCalledWith(expect.objectContaining({ runId: result.runId, userId: member, spaceId: personal }));
  issue.mockClear();
  const [blocked] = await probe("personal");
  expect(blocked.ok).toBe(false);
  expect(issue).not.toHaveBeenCalled();
});

it("规则脚本归规则账号，审批和执行都拒绝换过账号的旧任务", async () => {
  const { app, save, stored } = await setup();
  const rule = await save([{ type: "script", runtime: "node", code: "console.log('ok')", timeoutSec: 10, approval: { by: "none" } }]);
  const [queued] = await runActions(app, rule, event("om_script"), "查退款");
  const job = await getRun(app, queued.runId!);
  expect(await stored(job)).toEqual({ user_id: "owner", space_id: shop });
  await run(app.db, "update runs set user_id=? where id=?", member, job.id);
  await expect(() => decideScript(app, { runId: job.id }, true, "ou_writer")).rejects.toThrow("主人");
  await expect(runScript(app, job)).rejects.toThrow("主人");
});
