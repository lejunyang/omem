import { afterAll, afterEach, describe, expect, it } from "vitest";
import { addAskSink } from "../../../../src/kernel/asks/asks.ts";
import { testApp } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId, removeMember } from "../../../../src/core/users.ts";
import { getRule, saveRule } from "../../../../src/loops/rules/store.ts";
import { saveRuleWithConfirmation } from "../../../../src/loops/rules/confirmation.ts";
import { ruleAccess } from "../../../../src/loops/rules/members/access.ts";
import { ruleScope } from "../../../../src/loops/rules/visibility.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { assignRun, releaseAssignment } from "../../../../src/kernel/identity/run-subjects.ts";
import { can } from "../../../../src/kernel/identity/permissions.ts";
import { scheduleWake, pendingWakes, cancelWake } from "../../../../src/loops/supervise/wakes.ts";

const stopSink = addAskSink({show: async () => true});
afterAll(stopSink);
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
async function fixture() {
  const app = await testApp(); apps.push(app);
  for (const id of ["a", "b"]) await createSpace(app, { id, name: id, kind: "project" });
  for (const id of ["tom", "jane"]) {
    await createUser(app, { id, name: id }); await addMember(app, "a", id, "reader"); await addMember(app, "b", id, "reader");
  }
  return app;
}
async function grant(app: Awaited<ReturnType<typeof testApp>>, user: string, key: string, space?: string) {
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,'allow',current_timestamp,'owner',current_timestamp)", user, key, space ? "space":"global", space ?? "");
}
const notice = { name: "处理失败", description: "出现错误时通知", trigger: {event:"message"}, conditions:{field:"message.text",op:"contains",value:"失败"}, judge:"code", actions:[{type:"notify"}], enabled:true } as const;
describe("空间规则和成员自己的规则", () => {
  it("共享空间编辑不能改其他空间、全局或原先的特权规则；修改已开规则需重新同意", async () => {
    const app=await fixture();
    await grant(app,"tom","rules.space.edit","a");
    const input = { ...notice, spaceId:"a" } as never;
    expect(await can(app,"tom","rules.edit")).toBe(false);
    const old=await saveRule(app,input,"user","owner");
    const edited=await saveRuleWithConfirmation(app,{ ...notice,id:old.id,spaceId:"a",name:"新版" } as never,"tom");
    expect(edited.rule.enabled).toBe(false);
    expect(edited.confirmation?.userId).toBe("owner");
    await expect(() => saveRuleWithConfirmation(app,{ ...notice, id:old.id,spaceId:"b" } as never,"tom")).rejects.toThrow();
    for (const spaceId of ["b",personalSpaceId("tom"),undefined]) {
      await expect(() => saveRuleWithConfirmation(app,{...notice,spaceId} as never,"tom")).rejects.toThrow();
      const other=await saveRule(app,{...notice,spaceId} as never,"user","owner");
      expect((await ruleAccess(app,"tom",other,await ruleScope(app,"tom"))).view).toBe(false);
    }
    await expect(() => saveRuleWithConfirmation(app,{...notice,spaceId:"a",conversationId:"other"} as never,"tom")).rejects.toThrow();
    expect((await getRule(app,old.id)).spaceId).toBe("a");
  });
  it("只读观察者即使单独获准也不能维护空间规则", async () => {
    const app=await fixture();
    await createUser(app,{id:"olive",name:"olive",role:"observer"}); await addMember(app,"a","olive","reader");
    await grant(app,"olive","rules.space.edit","a");
    await expect(() => saveRuleWithConfirmation(app,{...notice,spaceId:"a"} as never,"olive")).rejects.toThrow();
    const existing=await saveRule(app,{...notice,spaceId:"a"} as never,"user","owner");
    expect((await ruleAccess(app,"olive",existing,await ruleScope(app,"olive"))).edit).toBe(false);
  });
  it("成员用网页和助手均可维护获准范围的规则", async () => {
    const app = await fixture(); await grant(app,"tom","rules.own"); await grant(app,"tom","rules.space.edit","a");
    const headers={ authorization: "Bearer " + await createApiToken(app,"tom","test") };
    const server=await startServer(app,{port:0,quiet:true});
    try {
      const config={...notice,name:"我的失败提醒",trigger:{event:"omem",omemTypes:["run.failed"]},conditions:null};
      const made=await server.inject({method:"POST",url:"/api/rules/personal",headers,payload:config});
      expect(made.statusCode,made.body).toBe(200);
      const ctx={app,userId:"tom",actor:"agent" as const,role:"assistant",spaceId:"a",spaces:["a"],writable:["a"],runId:null,tools:null};
      const mine=await callTool(ctx,"personal_rules",{action:"list"});
      expect(mine.isError,mine.text).toBe(false); expect(mine.text).toContain(config.name);
      const saved=await callTool(ctx,"save_rule",{name:"本空间规则",description:"条件出现时通知",space:"a",rule:notice});
      expect(saved.isError,saved.text).toBe(false);
      const read=await server.inject({method:"GET",url:"/api/rules?space=a",headers});
      expect(read.json()[0]).toMatchObject({spaceId:"a",canEdit:true,enabled:false});
      expect((await callTool(ctx,"list_rules",{space:"all"})).text).toContain("本空间规则");
      const denied=await server.inject({method:"POST",url:"/api/rules",headers,payload:{...notice,spaceId:"b"}});
      expect(denied.statusCode).toBe(403);
      const wakes=await server.inject({method:"GET",url:"/api/wakes",headers});
      expect(wakes.statusCode).toBe(200); expect(wakes.json()).toEqual([]);
    } finally { await server.close(); }
  });
  it("为成员列规则按双方权限给摘要和编辑标记，只借登录仍按发起人看", async () => {
    const app = await fixture();
    await grant(app, "tom", "rules.space.view", "a");
    await grant(app, "jane", "rules.space.edit", "a");
    const thread = await createThread(app, { channel: "web", spaceId: "a", userId: "owner" });
    const input = { ...notice, enabled: false, spaceId: "a", conditions: { ...notice.conditions, value: "仅编辑者可读的条件" },
      actions: [{ type: "notify" as const, urgent: true }] };
    const shared = await saveRule(app, input, "user", "owner");
    const bound = await saveRule(app, { ...input, name: "指定会话", conversationId: thread.id }, "user", "owner");
    const global = await saveRule(app, { ...input, name: "全局提醒", spaceId: undefined }, "user", "owner");
    const other = await saveRule(app, { ...input, name: "另一个空间", spaceId: "b" }, "user", "owner");
    const own = personalSpaceId("tom");
    const personal = await saveRule(app, { ...input, name: "个人空间提醒", spaceId: own }, "user", "owner");
    const { id } = await createRun(app, { kind: "agent", userId: "owner", spaceId: "a", title: "查规则", input: { rule: { id: global.id } } });
    const ctx = { app, runId: id, actor: "agent" as const, userId: "owner", spaceId: "a", spaces: ["a", "b", own], tools: new Set(["list_rules"]) };
    const list = () => callTool(ctx, "list_rules", { space: "all" });
    try {
      const original = await list();
      expect(original.text).toContain(global.id);
      expect(original.text).toContain(other.id);
      expect(original.text).toContain(input.conditions.value);
      expect(original.text).toContain(personal.id);
      await assignRun(app, id, "tom");
      expect(await list()).toEqual(original);

      await assignRun(app, id, "tom", true);
      const read = await list();
      expect(read.isError, read.text).toBe(false);
      expect(read.text).not.toContain(global.id);
      expect(read.text).not.toContain(other.id);
      expect(read.text).not.toContain(input.conditions.value);
      expect(read.text).not.toContain(thread.id);
      expect(JSON.parse(read.text)).toEqual(expect.arrayContaining([shared, bound].map(r => expect.objectContaining({ id: r.id, canEdit: false, actions: [{ type: "notify" }] }))));
      const pending = callTool(ctx, "omem_call", { tool: "list_rules", args: {} });
      releaseAssignment(id);
      expect(await pending).toEqual(read);
      expect(await list()).toEqual(original);

      // 成员可以看全局规则和自己的空间，发起人不能看这个个人空间。
      await grant(app, "tom", "rules.view");
      app.config.members.ownerSeesPersonal = false;
      await assignRun(app, id, "tom", true);
      const both = await list();
      expect(both.text).toContain(global.id);
      expect(both.text).not.toContain(personal.id);
      expect(both.text).not.toContain(input.conditions.value);

      await assignRun(app, id, "jane", true);
      const edit = await callTool(ctx, "list_rules", { space: "a" });
      expect(edit.isError, edit.text).toBe(false);
      expect(JSON.parse(edit.text)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: shared.id, canEdit: true, conditions: input.conditions }),
        expect.objectContaining({ id: bound.id, canEdit: false }),
      ]));
      expect(edit.text).not.toContain(thread.id);
      expect((await callTool(ctx, "list_rules", { space: "b" })).isError).toBe(true);
      await removeMember(app, "a", "jane");
      expect(await list()).toMatchObject({ isError: true, deniedCapability: "rules.view" });
    } finally {
      releaseAssignment(id);
    }
  });

  it("只能列出或取消自己的待唤醒", async () => {
    const app=await fixture();
    const w=await scheduleWake(app,{note:"只给我",at:new Date(Date.now()+60_000).toISOString(),target:{},setBy:{userId:"tom",runId:null,agent:"assist"}});
    expect(await pendingWakes(app,{userId:"jane"})).toHaveLength(0);
    await expect(cancelWake(app,w.id,"jane")).rejects.toThrow("没有这个唤醒");
    await cancelWake(app,w.id,"tom"); expect(await pendingWakes(app,{userId:"tom"})).toEqual([]);
  });
});
