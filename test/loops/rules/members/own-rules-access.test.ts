import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { callTool } from "../../../../src/agents/tools.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { all, one, run, exec } from "../../../../src/core/db.ts";
import { createApiToken } from "../../../../src/core/users.ts";
import * as oneshot from "../../../../src/kernel/agent/backends/oneshot.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { v325 } from "../../../../src/kernel/db/migrations/0322-0346/0325.ts";
import { deleteOwnRule, ownRules, saveOwnRule } from "../../../../src/loops/rules/members/personal.ts";
import { ownRulesDone } from "../../../../src/loops/rules/engine.ts";
import { attachOmemEvents } from "../../../../src/loops/rules/omem-events.ts";
import { getRule, listRules, ruleById, saveRule } from "../../../../src/loops/rules/store.ts";
import { setAssist } from "../../../../src/kernel/identity/member-assist.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { actingAs, actingMember, assignmentValid, releaseAssignment, readersFor } from "../../../../src/kernel/identity/run-subjects.ts";
import { consented, decideRunAs, rulePurpose, runAsForRun } from "../../../../src/loops/rules/run-as.ts";
import { grant, GROUP, ownRulesApp } from "./own-fixture.ts";

/** 自己的规则能做什么、谁看得到：接口和助手工具走同一道检查。 */
const open: { f: Awaited<ReturnType<typeof ownRulesApp>>; close?: () => Promise<unknown> }[] = [];
const setup = async () => { const f = await ownRulesApp(); open.push({ f }); return f; };
async function served() {
  const f = await setup(), { app } = f, server = await startServer(app, { port: 0, quiet: true });
  open.at(-1)!.close = () => server.close();
  const tokens = { lin: await createApiToken(app, "lin", "t"), zhao: await createApiToken(app, "zhao", "t") };
  const as = (who: "lin" | "zhao" | null, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown) =>
    server.inject({ method, url, ...(payload ? { payload: payload as object } : {}), headers: who ? { authorization: `Bearer ${tokens[who]}` } : {} });
  const tool = (userId: string, args: Record<string, unknown>, runId: string | null = null) =>
    callTool({ app, userId, actor: "agent", role: "assistant", spaceId: "team", spaces: null, writable: undefined, runId, tools: null } as never, "personal_rules", args);
  return { ...f, as, tool };
}
afterEach(async () => {
  vi.restoreAllMocks();
  setLarkClient(null);
  for (const { f, close } of open.splice(0)) {
    await ownRulesDone(f.app);
    await close?.();
    f.app.db.close();
  }
  await setImmediate();
});

const base = { name: "退款", description: "有人说退款就告诉我", enabled: true, trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "退款" }, judge: "code", actions: [{ type: "notify" }] };
const agent = (over: Record<string, unknown> = {}) => ({ ...base, actions: [{ type: "agent", spec: "assistant", ...over }] });

it("每一种不许的触发和动作，接口和工具都拒绝，什么都没存下", async () => {
  const { app, as, tool } = await served();
  const { saveContext } = await import("../../../../src/loops/intake/listen.ts");
  const at = new Date().toISOString();
  const zhaos = (await saveContext(app, { kind: "place", userId: "zhao", name: "小赵的关注", chats: [GROUP], brief: { handle: [], skip: [], valid: "", at, confirmedAt: at }, knobs: {} } as never)).id;
  const bad: [string, Record<string, unknown>][] = [
    ["会议触发", { ...base, trigger: { event: "meeting" }, conditions: null }],
    ["第一次看到的群", { ...base, trigger: { event: "chat-new" }, conditions: { field: "chat.name", op: "contains", value: "值班" } }],
    ["有人进群", { ...base, trigger: { event: "member-added" }, conditions: null }],
    ["快速检查", { ...base, trigger: { event: "message", fast: true } }],
    ["提问被回答", { ...base, trigger: { event: "omem", omemTypes: ["ask.answered"] }, conditions: null }],
    ["插件信号", { ...base, trigger: { event: "omem", omemTypes: ["plugin.signal"] }, conditions: null }],
    ["网页观察", { ...base, trigger: { event: "omem", omemTypes: ["browser.watch.changed"] }, conditions: null }],
    ["没收进来的文档", { ...base, trigger: { event: "doc", docs: ["https://tenant.larkoffice.com/docx/abc"] }, conditions: null }],
    ["用主人登录才查得到的条件", { ...base, conditions: { field: "chat.bots", op: "contains", value: "报警" } }],
    ["放进空间", { ...base, spaceId: "team" }],
    ["指定投递会话", { ...base, conversationId: "c_other" }],
    ["脚本", { ...base, actions: [{ type: "script", runtime: "bash", code: "echo 1" }] }],
    ["预查", { ...base, actions: [{ type: "probe", name: "账号状态" }, { type: "notify" }] }],
    ["转发", { ...base, actions: [{ type: "forward", to: { chatId: GROUP, name: "群", kind: "group" } }] }],
    ["拉机器人", { ...base, actions: [{ type: "invite-bot" }] }],
    ["采集这个群", { ...base, actions: [{ type: "capture" }] }],
    ["监听这个群", { ...base, actions: [{ type: "watch", spec: "assistant", on: "all" }] }],
    ["替人建事项", { ...base, actions: [{ type: "create-item", title: "退款", owner: "owner" }] }],
    ["开始流程", { ...base, actions: [{ type: "create-item", title: "退款" }, { type: "start-flow", flow: "f" }] }],
    ["访客档案", { ...base, actions: [{ type: "guest", spec: "help-desk" }] }],
    ["等别的会话", { ...base, actions: [{ type: "wait-message", chatId: "oc_x" }, { type: "notify" }] }],
    ["加急", { ...base, actions: [{ type: "notify", urgent: true }] }],
    ["别人的关注", { ...base, actions: [{ type: "context", context: zhaos }] }],
    ["别的档案", agent({ spec: "help-desk" })],
    ["完全访问", agent({ fullAccess: true })],
    ["借用身份", agent({ runAs: ["zhao"] })],
    ["借用任何人的身份", agent({ runAsAnyone: true })],
    ["替成员做", agent({ runAsFor: "member" })],
    ["接手访客", agent({ handover: true })],
    ["帮你回复", agent({ firstLook: true })],
    ["先跑预查", agent({ probes: ["账号状态"] })],
    ["允许加急", agent({ reply: "auto", allowUrgent: true })],
    ["只给某些人看", agent({ reply: "auto", allowPrivate: true })],
    ["静默排查", agent({ reply: "silent" })],
    ["失败发到群里", agent({ reply: "auto", failureTo: "chat" })],
    ["指定后端", agent({ ai: { profile: "codex" } })],
    ["写不了的空间", agent({ space: "secret" })],
    ["不是群消息却要在群里回", { ...agent({ reply: "auto" }), trigger: { event: "omem", omemTypes: ["run.done"] }, conditions: null }],
    ["看不到的空间写进条件", { ...base, trigger: { event: "omem", omemTypes: ["item.status"] }, conditions: { field: "omem.space", op: "equals", value: "secret" } }],
  ];
  for (const [what, rule] of bad) {
    const web = await as("lin", "POST", "/api/rules/personal", rule);
    expect(web.statusCode, `${what} ${web.body}`).toBeGreaterThanOrEqual(400);
    expect(web.statusCode, `${what} ${web.body}`).toBeLessThan(500);
    const made = await tool("lin", { action: "create", rule });
    expect(made.isError, `${what} ${made.text}`).toBe(true);
    const test = await as("lin", "POST", "/api/rules/personal/test", { rule });
    expect(test.statusCode, what).toBeGreaterThanOrEqual(400);
  }
  expect(await all(app.db, "select id from rules where user_id is not null")).toEqual([]);
});

it("能做的都存得下，不用主人确认；改和删只能动自己的，每次都留审计，不写内容", async () => {
  const { app, as, tool } = await served();
  const { saveContext } = await import("../../../../src/loops/intake/listen.ts");
  const at = new Date().toISOString();
  const own = (await saveContext(app, { kind: "place", userId: "lin", name: "我的关注", chats: [GROUP], brief: { handle: [], skip: [], valid: "", at, confirmedAt: at }, knobs: {} } as never)).id;
  const made = await as("lin", "POST", "/api/rules/personal", { ...base, actions: [
    { type: "check", question: "是不是在问口径" }, { type: "agent", spec: "assistant", task: "查一下", reply: "draft", space: "team" }, { type: "context", context: own }, { type: "delay", minutes: 5 }, { type: "notify" }] });
  expect(made.statusCode, made.body).toBe(200);
  const id = made.json().id as string;
  expect(made.json()).toMatchObject({ enabled: true, userId: "lin" });
  expect(await all(app.db, "select id from asks")).toEqual([]);

  expect((await as("zhao", "GET", "/api/rules/personal")).json().rules).toEqual([]);
  expect((await as("zhao", "PUT", `/api/rules/personal/${id}`, base)).statusCode).toBe(404);
  expect((await as("zhao", "DELETE", `/api/rules/personal/${id}`)).statusCode).toBe(404);
  expect((await tool("zhao", { action: "delete", id })).isError).toBe(true);
  expect((await tool("zhao", { action: "update", id, enabled: false })).isError).toBe(true);
  // 共享规则的 id 走不进来，个人的也不出现在共享规则里。
  const shared = (await saveRule(app, base as never, "user", "owner")).id;
  expect((await as("lin", "PUT", `/api/rules/personal/${shared}`, base)).statusCode).toBe(404);
  expect((await as("lin", "DELETE", `/api/rules/personal/${shared}`)).statusCode).toBe(404);
  expect((await listRules(app)).map((r) => r.id)).toEqual([shared]);
  await expect(() => getRule(app, id)).rejects.toThrow();
  for (const url of [`/api/rules/${id}`, `/api/rules/${id}/permissions`]) expect((await as(null, "GET", url)).statusCode).toBe(404);
  expect((await as(null, "DELETE", `/api/rules/${id}`)).statusCode).toBe(404);
  expect((await as(null, "PUT", `/api/rules/${id}`, base)).statusCode).toBe(404);
  expect((await as(null, "GET", "/api/rules")).body).not.toContain(id);

  expect((await as("lin", "PUT", `/api/rules/personal/${id}`, { ...base, name: "只通知" })).json()).toMatchObject({ id, name: "只通知" });
  expect((await as("lin", "DELETE", `/api/rules/personal/${id}`)).statusCode).toBe(200);
  expect(await ruleById(app, id)).toBeNull();
  const kept = await all<{ actor: string; action: string; target: string; detail: string }>(app.db, "select actor, action, target, detail from audit_events where action like 'rule.own.%' order by id");
  expect(kept.map((a) => [a.actor, a.action, a.target])).toEqual([["lin", "rule.own.create", id], ["lin", "rule.own.update", id], ["lin", "rule.own.delete", id]]);
  expect(kept.map((a) => a.detail).join()).not.toMatch(/退款|口径|只通知/);
});

it("只有第一档：通知规则能建，带助手、关注、模型判断的被拒，也不能用一句话写", async () => {
  const { app, as, tool } = await served();
  await grant(app, "lin", "rules.own.ai", null);
  expect((await as("lin", "POST", "/api/rules/personal", base)).statusCode).toBe(200);
  for (const rule of [agent(), { ...base, judge: "ai" }, { ...base, judge: "code+ai" }, { ...base, actions: [{ type: "check", question: "是吗" }, { type: "notify" }] }]) {
    const r = await as("lin", "POST", "/api/rules/personal", rule);
    expect(r.statusCode, r.body).toBe(403);
    expect(r.body).toContain("自己的规则里用 AI");
    expect((await tool("lin", { action: "create", rule })).isError).toBe(true);
  }
  const ask = vi.spyOn(oneshot, "askModel");
  expect((await as("lin", "POST", "/api/rules/personal/draft", { description: "有人说退款告诉我" })).statusCode).toBe(403);
  expect((await tool("lin", { action: "create", description: "有人说退款告诉我" })).isError).toBe(true);
  expect(ask).not.toHaveBeenCalled();
  // 单给第二档没有用。
  await grant(app, "zhao", "rules.own", null);
  expect((await as("zhao", "GET", "/api/rules/personal")).statusCode).toBe(403);
  expect((await as("zhao", "POST", "/api/rules/personal", base)).statusCode).toBe(403);
  expect((await as("zhao", "POST", "/api/rules/personal/draft", { description: "有人说退款告诉我" })).statusCode).toBe(403);
});

it("一句话写规则：只给模型看他能用的，写出来的照存规则那样检查", async () => {
  const { app, as, tool } = await served();
  await saveRule(app, { ...base, name: "主人的规则" } as never, "user", "owner");
  const reply = (rule: object) => JSON.stringify({ name: "退款", ...rule });
  const ask = vi.spyOn(oneshot, "askModel").mockResolvedValue(reply({ trigger: { event: "message" }, conditions: base.conditions, judge: "code", actions: [{ type: "notify" }] }));
  const drafted = await as("lin", "POST", "/api/rules/personal/draft", { description: "有人说退款告诉我" });
  expect(drafted.json()).toMatchObject({ rule: { description: "有人说退款告诉我", actions: [{ type: "notify" }] } });
  expect(ask.mock.calls[0][2]).toMatchObject({ userId: "lin", memberRouting: true });
  expect(ask.mock.calls[0][1]).not.toMatch(/主人的规则|chat\.bots|meeting-bot|"type":"script"|invite-bot/);
  expect(await all(app.db, "select 1 from rules where user_id = 'lin'")).toEqual([]);
  const made = await tool("lin", { action: "create", description: "有人说退款告诉我" });
  expect(made.isError, made.text).toBe(false);
  expect((await ownRules(app, "lin")).rules).toMatchObject([{ enabled: true, description: "有人说退款告诉我" }]);
  ask.mockResolvedValue(reply({ trigger: { event: "message" }, conditions: base.conditions, judge: "code", actions: [{ type: "invite-bot" }] }));
  expect((await as("lin", "POST", "/api/rules/personal/draft", { description: "拉机器人" })).json().error).toContain("用不了");
});

it("助手只能在他自己的对话里替他改规则，后台运行里读到的话改不了", async () => {
  const { app, tool } = await served();
  const background = (await createRun(app, { kind: "agent", userId: "lin", spaceId: "team", title: "后台", input: {} })).id;
  const talking = (await createRun(app, { kind: "ask", userId: "lin", spaceId: "team", title: "对话", input: {} })).id;
  expect((await tool("lin", { action: "create", rule: base }, background)).text).toContain("只能在他自己的对话里");
  const made = await tool("lin", { action: "create", rule: base }, talking);
  expect(made.isError, made.text).toBe(false);
  const id = JSON.parse(made.text).id as string;
  expect((await tool("lin", { action: "update", id, enabled: false }, talking)).isError).toBe(false);
  expect((await ownRules(app, "lin")).rules[0]).toMatchObject({ enabled: false, name: "退款", conditions: base.conditions });
  const tried = await tool("lin", { action: "try", id }, talking);
  expect(tried.isError, tried.text).toBe(false);
  expect((await tool("lin", { action: "delete", id }, talking)).isError).toBe(false);
  expect((await ownRules(app, "lin")).rules).toEqual([]);
});

it("每人最多 32 条；收回权限以后仍看得到、删得掉，改不了", async () => {
  const { app, as } = await served();
  for (let i = 0; i < 32; i++) await saveOwnRule(app, "lin", undefined, { ...base, name: `退款 ${i}` }, "user");
  const over = await as("lin", "POST", "/api/rules/personal", base);
  expect(over.statusCode).toBe(400);
  expect(over.body).toContain("32");
  const { saveSituation } = await import("../../../../src/loops/situations/settings.ts");
  await expect(saveSituation(app, "lin", { name: "售后跟进", note: "跟进到处理完毕", rule: {
    trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] },
    conditions: { field: "message.text", op: "contains", value: "售后" }, judge: "code",
  } })).rejects.toThrow("32");
  expect((await as("zhao", "POST", "/api/rules/personal", base)).statusCode).toBe(200);
  await grant(app, "lin", "rules.own", null);
  const list = (await as("lin", "GET", "/api/rules/personal")).json();
  expect(list).toMatchObject({ edit: false, max: 32 });
  expect(list.rules).toHaveLength(32);
  expect(list.rules[0].stopped).toContain("收回");
  const id = list.rules[0].id;
  expect((await as("lin", "PUT", `/api/rules/personal/${id}`, base)).statusCode).toBe(403);
  expect((await as("lin", "DELETE", `/api/rules/personal/${id}`)).statusCode).toBe(200);
});

it("主人只看得到每个人几条、近 7 天触发几次、起了几次 AI；定时列表里也没有别人的", async () => {
  const { app, as, said, rule, tell } = await served();
  await rule("lin", { name: "机密名字", actions: [{ type: "agent" }] });
  await rule("lin", { name: "关着的", enabled: false });
  await rule("lin", { name: "定时的", trigger: { event: "schedule", cron: "7 3 * * *" }, conditions: null });
  await tell(said("退款这句话主人看不到"));
  const lin = await as(null, "GET", "/api/members/lin/rules");
  expect(lin.json()).toEqual({ allowed: true, ai: true, rules: 3, enabled: 2, fired: 1, aiRuns: 1 });
  expect((await as(null, "GET", "/api/schedules")).body).not.toMatch(/7 3 \* \* \*/);
  expect((await as("zhao", "GET", "/api/members/lin/rules")).statusCode).toBe(403);
});

it("升级前的“我的运行提醒”搬过来照常：同样的运行提醒，不推送，不请模型；旧数据不留", async () => {
  const { app, notices } = await setup();
  const ask = vi.spyOn(oneshot, "askModel");
  await grant(app, "lin", "rules.own.ai", null);
  await run(app.db, "delete from rules where user_id is not null");
  await run(app.db, "insert into kv(key, value) values('personal_run_rules:lin', ?)", JSON.stringify({ seen: ["r1"], rules: [
    { id: "pr1", name: "编码失败", event: "run.failed", kinds: ["code"], enabled: true, lastAt: 1 }, { id: "pr2", name: "都告诉我", event: "run.done", kinds: [], enabled: false }] }));
  await exec(app.db, v325[0].slice(v325[0].indexOf("insert into rules")));
  expect(await all(app.db, "select key from kv where key like 'personal_run_rules:%'")).toEqual([]);
  const rules = (await ownRules(app, "lin")).rules;
  expect(rules.map((r) => [r.id, r.name, r.enabled, r.stopped])).toEqual([["pr1", "编码失败", true, null], ["pr2", "都告诉我", false, null]]);

  attachOmemEvents(app);
  const ended = async (kind: "code" | "ask", status: string, userId = "lin") => {
    const r = await createRun(app, { kind, userId, title: "运行", input: {} });
    await run(app.db, "update runs set status = ? where id = ?", status, r.id);
    await app.emit({ type: "run", runId: r.id, status });
  };
  await ended("code", "failed", "zhao"); await ended("ask", "failed"); await ended("code", "done"); await ended("code", "failed");
  await vi.waitFor(async () => { await ownRulesDone(app); expect(await notices("lin")).toHaveLength(1); });
  expect((await notices("lin"))[0]).toMatchObject({ title: "规则「编码失败」", urgency: "silent" });
  // 页面上原样存一次也行。
  await saveOwnRule(app, "lin", "pr1", rules[0], "user");
  await deleteOwnRule(app, "lin", "pr1");
  expect(ask).not.toHaveBeenCalled();
  expect(await one(app.db, "select 1 from runs where kind = 'agent'")).toBeUndefined();
});

it("成员个人规则按名单和用途借用登录，审批只由持有人决定，撤回、改规则和到期后失效", async () => {
  const { app, tell, said, queued } = await setup();
  await setAssist(app, { people: { lin: { perDay: 2, uses: ["shared"] } } });
  const userId = "lin", holder = "zhao", cap = "rules.delegation.use";
  await grant(app, userId, cap);
  const draft = (task: string) => agent({ runAs: [holder], runAsFor: "member", task, reply: "none" });
  await expect(saveOwnRule(app, userId, undefined, agent({ runAsAnyone: true }), "agent")).rejects.toMatchObject({ status: 403 });
  const rule = await saveOwnRule(app, userId, undefined, draft("整理退款流程"), "agent");
  const [q] = await listAsks(app, { userId: holder, status: "pending" });
  expect(q.question).toContain("小林");
  expect(q.question).toContain("30 天");
  expect(q.conversationId).toBeNull();
  await expect(answerAsk(app, q.id, { choice: 0, by: userId })).rejects.toMatchObject({ status: 403 });
  const job = async (purpose: string) => {
    const r = await createRun(app, { userId, kind: "agent", spaceId: "team", title: "归纳", input: {
      rule: { id: rule.id, purpose, runAs: [holder], runAsFor: "member" },
    } });
    return { app, runId: r.id, userId, spaceId: "team", spaces: ["team"], actor: "agent" as const, tools: null };
  };
  const ctx = await job(rulePurpose(rule));
  const act = (user: string | null) => callTool(ctx, "act_as", { user });
  expect((await act(holder)).isError).toBe(true);
  expect((await runAsForRun(app, ctx.runId))?.members[0].larkOpenId).toBeNull();
  await answerAsk(app, q.id, { choice: 0, by: holder });
  await vi.waitFor(async () => expect(await consented(app, rule.id, holder)).toBe(true));
  expect((await act("owner")).isError).toBe(true);
  const changed = await act(holder);
  expect(changed.isError, changed.text).toBe(false);
  expect(readersFor(ctx)).toEqual([userId, holder]);
  expect(actingMember({ ...ctx, userId: "owner" })).toBeNull();
  expect((await runAsForRun(app, ctx.runId))?.acting).toBe(holder);
  expect((await act(null)).isError).toBe(false);
  expect(actingAs(ctx.runId)).toBeNull();
  expect((await act(holder)).isError).toBe(false);
  await grant(app, userId, cap, null);
  expect(await assignmentValid(ctx.runId)).toBe(false);
  expect((await act(null)).isError).toBe(false);
  await grant(app, userId, cap);
  expect((await act(holder)).isError).toBe(false);
  await decideRunAs(app, rule.id, holder, false, holder);
  expect(actingAs(ctx.runId)).toBeNull();
  expect((await callTool(ctx, "list_rules", {})).text).toContain("授权");
  expect((await act(holder)).isError).toBe(true);
  expect((await act(null)).isError).toBe(false);
  await decideRunAs(app, rule.id, holder, true, holder);
  await run(app.db, "update rule_run_as set updated_at='2000-01-01' where rule_id=?", rule.id);
  expect(await consented(app, rule.id, holder)).toBe(false);
  await decideRunAs(app, rule.id, holder, true, holder);
  const next = await saveOwnRule(app, userId, rule.id, draft("整理发票进度"), "user");
  expect(await consented(app, rule.id, holder)).toBe(false);
  expect(rulePurpose(next)).not.toBe(rulePurpose(rule));
  await decideRunAs(app, rule.id, holder, true, holder);
  expect((await act(holder)).isError).toBe(true);
  await tell(said("这次退款的进度呢"));
  const fired = (await queued()).find(r => (r.input.rule as { own?: boolean })?.own)!;
  expect(fired.input.rule).toMatchObject({ id: rule.id, purpose: rulePurpose(next), runAs: [holder], runAsFor: "member" });
  expect(fired.input.task).toContain("act_as");
  const fresh = { ...ctx, runId: fired.id, spaceId: fired.spaceId! };
  const switched = await callTool(fresh, "act_as", { user: holder });
  expect(switched.isError, switched.text).toBe(false);
  await saveOwnRule(app, userId, rule.id, { ...draft("整理发票进度"), enabled: false }, "user");
  expect(await assignmentValid(fresh.runId)).toBe(false);
  releaseAssignment(ctx.runId);
  releaseAssignment(fresh.runId);
});
