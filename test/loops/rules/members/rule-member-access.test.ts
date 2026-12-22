import { afterAll, afterEach, describe, expect, it } from "vitest";
import { addAskSink } from "../../../../src/kernel/asks/asks.ts";
import { testApp } from "../../../helpers.ts";
import { run, all } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { getRule, saveRule } from "../../../../src/loops/rules/store.ts";
import { attachOmemEvents } from "../../../../src/loops/rules/omem-events.ts";
import { ownRules, changeOwnRule } from "../../../../src/loops/rules/members/personal.ts";
import { saveRuleWithConfirmation } from "../../../../src/loops/rules/confirmation.ts";
import { ruleAccess } from "../../../../src/loops/rules/members/access.ts";
import { ruleScope } from "../../../../src/loops/rules/visibility.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { can } from "../../../../src/kernel/identity/permissions.ts";
import { scheduleWake, pendingWakes, cancelWake } from "../../../../src/loops/supervise/wakes.ts";

const stopSink = addAskSink({show: async () => true});
afterAll(stopSink);
const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
function fixture() {
  const app = testApp(); apps.push(app);
  for (const id of ["a", "b"]) createSpace(app, { id, name: id, kind: "project" });
  for (const id of ["tom", "jane"]) {
    createUser(app, { id, name: id }); addMember(app, "a", id, "reader"); addMember(app, "b", id, "reader");
  }
  return app;
}
function grant(app: ReturnType<typeof testApp>, user: string, key: string, space?: string) {
  run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,'allow',current_timestamp,'owner',current_timestamp)", user, key, space ? "space":"global", space ?? "");
}
const notice = { name: "处理失败", description: "出现错误时通知", trigger: {event:"message"}, conditions:{field:"message.text",op:"contains",value:"失败"}, judge:"code", actions:[{type:"notify"}], enabled:true } as const;
describe("空间规则和成员个人提醒", () => {
  it("共享空间编辑不能改其他空间、全局或原先的特权规则；修改已开规则需重新同意", () => {
    const app=fixture();
    grant(app,"tom","rules.space.edit","a");
    const input = { ...notice, spaceId:"a" } as never;
    expect(can(app,"tom","rules.edit")).toBe(false);
    const old=saveRule(app,input,"user","owner");
    const edited=saveRuleWithConfirmation(app,{ ...notice,id:old.id,spaceId:"a",name:"新版" } as never,"tom");
    expect(edited.rule.enabled).toBe(false);
    expect(edited.confirmation?.userId).toBe("owner");
    expect(() => saveRuleWithConfirmation(app,{ ...notice, id:old.id,spaceId:"b" } as never,"tom")).toThrow();
    for (const spaceId of ["b",personalSpaceId("tom"),undefined]) {
      expect(() => saveRuleWithConfirmation(app,{...notice,spaceId} as never,"tom")).toThrow();
      const other=saveRule(app,{...notice,spaceId} as never,"user","owner");
      expect(ruleAccess(app,"tom",other,ruleScope(app,"tom")).view).toBe(false);
    }
    expect(() => saveRuleWithConfirmation(app,{...notice,spaceId:"a",conversationId:"other"} as never,"tom")).toThrow();
    expect(getRule(app,old.id).spaceId).toBe("a");
  });
  it("只读观察者即使单独获准也不能维护空间规则", () => {
    const app=fixture();
    createUser(app,{id:"olive",name:"olive",role:"observer"}); addMember(app,"a","olive","reader");
    grant(app,"olive","rules.space.edit","a");
    expect(() => saveRuleWithConfirmation(app,{...notice,spaceId:"a"} as never,"olive")).toThrow();
    const existing=saveRule(app,{...notice,spaceId:"a"} as never,"user","owner");
    expect(ruleAccess(app,"olive",existing,ruleScope(app,"olive")).edit).toBe(false);
  });
  it("个人规则只处理自己有权读的运行，发到自己的通知；同一运行不会重复，撤权立即停", () => {
    const app=fixture();
    for (const u of ["tom","jane"]) grant(app,u,"rules.own");
    attachOmemEvents(app);
    const config={name:"编码失败",event:"run.failed",kinds:["code"],enabled:true};
    const rule=changeOwnRule(app,"tom",undefined,config);
    if (!("id" in rule)) throw Error("no rule");
    expect(ownRules(app,"jane")).toEqual([]);
    expect(() => changeOwnRule(app,"jane",rule.id,config)).toThrow();
    function terminal(user:string, status="failed") {
      const r=createRun(app,{kind:"code",userId:user,spaceId:personalSpaceId(user),title:"不应进入通知的运行正文",input:{}});
      run(app.db,"update runs set status=? where id=?",status,r.id);
      app.emit({type:"run",runId:r.id,status}); return r.id;
    }
    terminal("jane"); terminal("tom","done");
    const first=terminal("tom"); app.emit({type:"run",runId:first,status:"failed"});
    expect(all(app.db,"select id from runs")).toHaveLength(3);
    const notices=() => all(app.db, "select user_id,title,body from notifications where json_extract(context,'$.entity')='personal-rule-run'");
    expect(notices()).toEqual([{user_id:"tom",title:"你的一次运行失败了",body:"命中你的规则：编码失败"}]);
    changeOwnRule(app,"tom",rule.id,{...config,enabled:false});
    terminal("tom"); expect(notices()).toHaveLength(1);
    changeOwnRule(app,"tom",rule.id,undefined,true);
    expect(ownRules(app,"tom")).toEqual([]);
    changeOwnRule(app,"tom",undefined,config);
    run(app.db,"delete from member_capability_overrides where user_id='tom' and capability='rules.own'");
    terminal("tom"); expect(notices()).toHaveLength(1);
  });
  it("成员用网页和助手均可维护获准范围的规则", async () => {
    const app = fixture(); grant(app,"tom","rules.own"); grant(app,"tom","rules.space.edit","a");
    const headers={ authorization: "Bearer " + createApiToken(app,"tom","test") };
    const server=await startServer(app,{port:0,quiet:true});
    try {
      const config={name:"我的失败提醒",event:"run.failed"};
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
  it("只能列出或取消自己的待唤醒", async () => {
    const app=fixture();
    const w=scheduleWake(app,{note:"只给我",at:new Date(Date.now()+60_000).toISOString(),target:{},setBy:{userId:"tom",runId:null,agent:"assist"}});
    expect(pendingWakes(app,{userId:"jane"})).toHaveLength(0);
    await expect(cancelWake(app,w.id,"jane")).rejects.toThrow("没有这个唤醒");
    await cancelWake(app,w.id,"tom"); expect(pendingWakes(app,{userId:"tom"})).toEqual([]);
  });
});
