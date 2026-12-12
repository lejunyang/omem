import { afterEach, describe, expect, it } from "vitest";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId, scopeFor } from "../../../src/core/users.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { getRule, listRules, saveRule } from "../../../src/loops/rules/store.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

const notice = { trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "退款" }, judge: "code", actions: [{ type: "notify" }] };
const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => { setLarkClient(null); for (const app of apps.splice(0)) app.db.close(); });

function fixture() {
  const app = testApp(); apps.push(app);
  app.config.notify.quietStart = app.config.notify.quietEnd;
  setLarkClient({ im: { message: { create: async () => ({ code: 0, data: { message_id: "om_rule" } }), patch: async () => ({ code: 0 }) } } });
  createSpace(app, { id: "project-a", name: "退款改造" });
  createSpace(app, { id: "project-b", name: "示例商城" });
  return app;
}

/** The owner's own turn in a conversation of their personal space. */
function ownerTurn(app: ReturnType<typeof testApp>, scope: Partial<ToolContext> = {}): ToolContext {
  const thread = createThread(app, { channel: "web", spaceId: "personal", userId: "owner" });
  const messageId = addMessage(app, thread.id, "user", "以后群里提到退款就通知我");
  const task = createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "建规则", input: { conversationId: thread.id, messageIds: [messageId] } });
  return { app, runId: task.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner", role: "assistant", ...scope };
}

/** A member with 改规则 (or without), editor of project-a only, talking to the assistant in his own personal space. */
function memberTurn(app: ReturnType<typeof testApp>, opts: { rulesEdit?: boolean; id?: string } = {}) {
  const id = opts.id ?? "xiaowang";
  createUser(app, { id, name: "小王" });
  addMember(app, "project-a", id, "editor");
  if (opts.rulesEdit !== false) run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,'rules.edit','global','','allow',current_timestamp,'owner',current_timestamp)", id);
  const home = personalSpaceId(id);
  const thread = createThread(app, { channel: "web", spaceId: home, userId: id });
  const task = createRun(app, { kind: "ask", spaceId: home, userId: id, title: "建规则", input: { conversationId: thread.id, userId: id } });
  const spaces = scopeFor(app, id, null)!;
  const ctx: ToolContext = { app, runId: task.id, spaceId: home, spaces, writable: spaces, tools: null, actor: "agent", userId: id, role: "assistant" };
  return { id, ctx, home, thread };
}

describe("save_rule 指定空间", () => {
  it("本人在个人空间的对话里把规则建进业务空间，回执写明空间", async () => {
    const app = fixture();
    const out = await callTool(ownerTurn(app), "save_rule", { description: "群里提到退款就通知我", name: "退款提醒", space: "project-a", rule: notice });
    expect(out.isError, out.text).toBe(false);
    const [rule] = listRules(app);
    expect(rule.spaceId).toBe("project-a");
    expect(out.text).toContain("建在空间「退款改造」（project-a）");
  });

  it("参数优先于完整结构里写的空间；不填时新建用本会话的空间", async () => {
    const app = fixture();
    await callTool(ownerTurn(app), "save_rule", { description: "a", name: "参数优先", space: "project-b", rule: { ...notice, spaceId: "project-a" } });
    await callTool(ownerTurn(app), "save_rule", { description: "b", name: "默认空间", rule: notice });
    expect(listRules(app).find(r => r.name === "参数优先")!.spaceId).toBe("project-b");
    expect(listRules(app).find(r => r.name === "默认空间")!.spaceId).toBe("personal");
  });

  it("改规则：不填空间沿用原来的（全局的仍是全局），填别的空间就挪过去", async () => {
    const app = fixture();
    const inA = saveRule(app, { name: "业务提醒", description: "x", ...notice, spaceId: "project-a" } as never);
    const global = saveRule(app, { name: "全局提醒", description: "x", ...notice } as never);
    const ctx = ownerTurn(app);
    expect((await callTool(ctx, "save_rule", { id: inA.id, description: "改名", name: "业务提醒 2", rule: {} })).isError).toBe(false);
    expect(getRule(app, inA.id).spaceId).toBe("project-a");
    expect((await callTool(ctx, "save_rule", { id: global.id, description: "改名", name: "全局提醒 2", rule: {} })).isError).toBe(false);
    expect(getRule(app, global.id).spaceId).toBeUndefined();
    const moved = await callTool(ctx, "save_rule", { id: inA.id, description: "挪到示例商城", space: "project-b", rule: {} });
    expect(moved.isError, moved.text).toBe(false);
    expect(getRule(app, inA.id).spaceId).toBe("project-b");
    expect(moved.text).toContain("从空间「退款改造」（project-a）挪到了空间「示例商城」（project-b）");
  });

  it("指定这次写不了的空间被拒，并列出能放的空间", async () => {
    const app = fixture();
    const ctx = ownerTurn(app, { spaces: ["personal", "project-a"], writable: ["personal"] });
    const out = await callTool(ctx, "save_rule", { description: "x", name: "越界", space: "project-a", rule: notice });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/规则不能放在空间 project-a/);
    expect(out.text).toContain("这次能放规则的空间：");
    expect(out.text).toContain("（personal）");
    expect((await callTool(ctx, "save_rule", { description: "x", name: "没有", space: "no-such", rule: notice })).text).toMatch(/没有空间 no-such/);
    // Moving out of a space this run may not write is refused too.
    const inA = saveRule(app, { name: "业务提醒", description: "x", ...notice, spaceId: "project-a" } as never);
    expect((await callTool(ctx, "save_rule", { id: inA.id, description: "挪回个人空间", space: "personal", rule: {} })).isError).toBe(true);
    expect(getRule(app, inA.id).spaceId).toBe("project-a");
    expect(listRules(app)).toHaveLength(1);
  });
});

describe("成员让助手建规则", () => {
  it("有“改规则”的成员在他能访问的业务空间建成，未启用，确认卡片只发给系统主人", async () => {
    const app = fixture();
    const { id, ctx } = memberTurn(app);
    const out = await callTool(ctx, "save_rule", { description: "退款群里有人提到退款就通知", name: "成员的提醒", space: "project-a", enabled: true, rule: notice });
    expect(out.isError, out.text).toBe(false);
    const rule = listRules(app).find(r => r.name === "成员的提醒")!;
    expect(rule).toMatchObject({ spaceId: "project-a", enabled: false });
    expect(rule.conversationId).toBeFalsy();
    expect(out.text).toContain("建在空间「退款改造」（project-a）");
    expect(out.text).toContain("由系统主人确认启用");
    const [ask] = listAsks(app, { runId: ctx.runId! });
    expect(ask).toMatchObject({ userId: "owner", conversationId: null, handler: "rule-enable" });
    await expect(answerAsk(app, ask.id, { choice: 0, by: id })).rejects.toThrow("只有本人");
    expect(getRule(app, rule.id).enabled).toBe(false);
  });

  it("成员不能把规则放进他访问不到的空间", async () => {
    const app = fixture();
    const { ctx } = memberTurn(app);
    const out = await callTool(ctx, "save_rule", { description: "x", name: "越界", space: "project-b", rule: notice });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/规则不能放在空间 project-b/);
    expect(out.text).toContain("退款改造（project-a）");
    // Nor edit a rule that lives there.
    const inB = saveRule(app, { name: "示例商城的提醒", description: "x", ...notice, spaceId: "project-b" } as never);
    expect((await callTool(ctx, "save_rule", { id: inB.id, description: "改", space: "project-a", rule: {} })).isError).toBe(true);
    expect(getRule(app, inB.id).spaceId).toBe("project-b");
    expect(listRules(app)).toHaveLength(1);
  });

  it("没有“改规则”的成员被拒，说清去 设置 → 成员 开", async () => {
    const app = fixture();
    const { ctx } = memberTurn(app, { rulesEdit: false });
    const out = await callTool(ctx, "save_rule", { description: "x", name: "无权", space: "project-a", rule: notice });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/没有这项权限：要.+在 设置 → 成员 打开“改规则”/);
    expect(listRules(app)).toHaveLength(0);
  });

  it("成员不能指定投递会话，也不能借规则加转发目标或以谁的身份运行", async () => {
    const app = fixture();
    const { ctx } = memberTurn(app);
    const ownerThread = createThread(app, { channel: "web", spaceId: "project-a", userId: "owner" });
    expect((await callTool(ctx, "save_rule", { description: "x", name: "投递", space: "project-a", rule: { ...notice, conversationId: ownerThread.id } })).text).toMatch(/只有主人可以指定投递会话/);
    const forward = { ...notice, actions: [{ type: "forward", to: { chatId: "oc_other", name: "别的群", kind: "group" } }] };
    expect((await callTool(ctx, "save_rule", { description: "x", name: "转发", space: "project-a", rule: forward })).text).toMatch(/转发的目标要本人亲自指定/);
    const runAs = { ...notice, actions: [{ type: "agent", spec: "assistant", reply: "none", task: "看一下", runAs: ["xiaowang"] }] };
    expect((await callTool(ctx, "save_rule", { description: "x", name: "换身份", space: "project-a", rule: runAs })).text).toMatch(/以谁的身份运行只能由本人指定/);
    expect(listRules(app)).toHaveLength(0);
  });

  it("成员改规则：在原空间照常改；把已启用的规则挪到别的空间，要系统主人重新确认", async () => {
    const app = fixture();
    const { id, ctx, home } = memberTurn(app);
    const rule = saveRule(app, { name: "业务提醒", description: "x", ...notice, enabled: true, spaceId: "project-a" } as never);
    const renamed = await callTool(ctx, "save_rule", { id: rule.id, description: "改名", name: "业务提醒 2", rule: {} });
    expect(renamed.isError, renamed.text).toBe(false);
    expect(getRule(app, rule.id)).toMatchObject({ spaceId: "project-a", enabled: true });
    const moved = await callTool(ctx, "save_rule", { id: rule.id, description: "挪到我的个人空间", space: home, enabled: true, rule: {} });
    expect(moved.isError, moved.text).toBe(false);
    expect(getRule(app, rule.id)).toMatchObject({ spaceId: home, enabled: false });
    expect(moved.text).toContain("要系统主人重新确认");
    const [ask] = listAsks(app, { status: "pending" });
    expect(ask).toMatchObject({ userId: "owner", handler: "rule-enable" });
    await expect(answerAsk(app, ask.id, { choice: 0, by: id })).rejects.toThrow("只有本人");
    await answerAsk(app, ask.id, { choice: 0, by: "owner" });
    expect(getRule(app, rule.id).enabled).toBe(true);
  });
});

describe("列规则和网页保存", () => {
  it("list_rules：不给 space 只列当前空间和全局的；给空间或 all 能找到别的空间里的规则，带所在空间", async () => {
    const app = fixture();
    const inA = saveRule(app, { name: "退款改造的提醒", description: "a", ...notice, spaceId: "project-a" } as never);
    const global = saveRule(app, { name: "全局的提醒", description: "g", ...notice } as never);
    const ctx = ownerTurn(app);
    const here = (await callTool(ctx, "list_rules", {})).text;
    expect(here).toContain(global.id);
    expect(here).not.toContain(inA.id);
    const named = (await callTool(ctx, "list_rules", { space: "project-a" })).text;
    expect(named).toContain(inA.id);
    expect(named).toContain("空间 退款改造（project-a）");
    expect(named).not.toContain(global.id);
    const all = (await callTool(ctx, "list_rules", { space: "all" })).text;
    expect(all).toContain(inA.id);
    expect(all).toContain(global.id);
  });

  it("list_rules：有“改规则”的成员也只看得到他能访问的空间里的规则", async () => {
    const app = fixture();
    const inA = saveRule(app, { name: "退款改造的提醒", description: "a", ...notice, spaceId: "project-a" } as never);
    const inB = saveRule(app, { name: "示例商城的提醒", description: "b", ...notice, spaceId: "project-b" } as never);
    const { id, ctx } = memberTurn(app);
    // 看规则 is its own switch: 改规则 alone does not list them.
    expect((await callTool(ctx, "list_rules", { space: "all" })).text).toContain("看规则");
    run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,'rules.view','global','','allow',current_timestamp,'owner',current_timestamp)", id);
    const all = (await callTool(ctx, "list_rules", { space: "all" })).text;
    expect(all).toContain(inA.id);
    expect(all).not.toContain(inB.id);
    expect((await callTool(ctx, "list_rules", { space: "project-b" })).isError).toBe(true);
  });

  it("成员经网页保存规则：放不进他不在的空间，也改不了那里的规则", async () => {
    const app = fixture();
    const { id } = memberTurn(app);
    const inB = saveRule(app, { name: "示例商城的提醒", description: "b", ...notice, spaceId: "project-b" } as never);
    const headers = { authorization: `Bearer ${createApiToken(app, id, "test")}` };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const payload = { name: "成员的提醒", description: "x", ...notice };
      const outside = await server.inject({ method: "POST", url: "/api/rules", headers, payload: { ...payload, spaceId: "project-b" } });
      expect(outside.statusCode).toBe(403);
      const hidden = await server.inject({ method: "PUT", url: `/api/rules/${inB.id}`, headers, payload: { ...payload, spaceId: "project-a" } });
      expect(hidden.statusCode).toBe(404);
      expect(getRule(app, inB.id)).toMatchObject({ spaceId: "project-b", name: "示例商城的提醒" });
      const inside = await server.inject({ method: "POST", url: "/api/rules", headers, payload: { ...payload, spaceId: "project-a" } });
      expect(inside.statusCode).toBe(200);
      expect(inside.json()).toMatchObject({ spaceId: "project-a", enabled: false });
    } finally {
      await server.close();
    }
  });
});
