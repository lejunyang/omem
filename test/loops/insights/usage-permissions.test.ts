import { seqEach } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import { issueToolToken } from "../../../src/kernel/tools/tokens.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { createUser, createApiToken, personalSpaceId, addMember, linkIdentity } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addRunEvent } from "../../../src/kernel/agent/runs/events.ts";
import { run } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";

it("本人用量、全员用量及其访客去重通过网页和运行工具使用，授权不打开明细", async () => {
  const app = await testApp(), server = await startServer(app, {port:0, host:"127.0.0.1", quiet:true});
  try {
    const grant = "insights.all.view";
    const role = (perms: string[]) => saveRole(app, { id:"usage-readers", name:"统计组", scope:"global", permissions:perms });
    await role([]);
    const m = (await createUser(app, {id:"member-alpha",name:"小林",role:"usage-readers"})).id;
    const other = (await createUser(app, {id:"member-beta",name:"小王",role:"observer"})).id;
    const team = (await createSpace(app, {id:"sample-team",name:"示例项目"})).id;
    await addMember(app, team, m, "reader");
    const secret = "不公开的任务正文";
    const seed = async (id:string, day:string, user:string, space:string, kind:string, via:string, by:string, scope=[space]) => {
      const at = day+"T01:00:00.000Z", end=day+"T01:05:00.000Z";
      await run(app.db, "insert into runs(id,kind,created_at,started_at,finished_at,status,space_id,user_id,beneficiary_id,trigger_by,trigger,title,input,ai,scope) values(?,?,?,?,?,'done',?,?,?,?,?,?,?,?,?)", id, kind, at, at, end, space,user,user,by,JSON.stringify({via,where:secret}),secret,JSON.stringify({question:secret}),JSON.stringify({model:"sample-model"}),JSON.stringify(scope));
    };
    await seed("alpha-private", "2026-11-01",m,personalSpaceId(m),"ask","chat","user:"+m);
    await seed("beta-private", "2026-11-01",other,personalSpaceId(other),"ask","chat","user:"+other);
    await seed("mixed-scope", "2026-11-01",other,team,"ask","chat","user:"+other,[team,personalSpaceId(other)]);
    const actors = ["user:"+m, "lark:ou_verified_example", "lark:ou_external_example", "lark:ou_external_example", "lark:ou_external_example", "name:未确认的来访人", "bot:example"];
    await seqEach(actors, (key,i) => seed("team-"+i,"2026-11-0"+(1+i),i===0?m:"owner",team,i===0?"ask":"guest",i===0?"chat":"guest",key));
    await seed("passive", "2026-11-03","owner",team,"mention","mention","lark:ou_external_example");
    await seed("auto", "2026-11-03","owner",team,"ingest","schedule","user:owner");
    await linkIdentity(app,m,"lark","ou_verified_example",{verified:true});
    await addRunEvent(app,"alpha-private","usage",{input:120,output:10});
    await addRunEvent(app,"alpha-private","usage",{input:500,output:50});
    const web = async (id:string) => ({authorization:"Bearer "+await createApiToken(app,id)});
    const headers = await web(m), reader = await web(other);
    const range = {from:"2026-11-01",to:"2026-11-07"};
    const query = (scope="self", extras:Record<string,string>={}) => "/api/insights/usage?"+new URLSearchParams({...range,scope,...extras});
    const get = (url:string,h=headers)=>server.inject({url,headers:h});
    const toolToken = (id:string, role="assistant") => ({authorization:"Bearer "+issueToolToken({actor:"agent",role,userId:id,runId:null,spaceId:team,spaces:[team],tools:new Set(["read_usage_stats"])})});
    const toolHeaders=toolToken(m);
    const post = (payload:Record<string,unknown>,h=toolHeaders)=>server.inject({method:"POST",url:"/api/tools/read_usage_stats",headers:h,payload:{...range,...payload}});
    const own=(await get(query())).json();
    expect(own).toMatchObject({scope:"self",canViewAll:false,totals:{runs:2,reportedRuns:1,totalTokens:550}});
    expect(own).not.toHaveProperty("members");
    expect(JSON.parse((await post({})).json().text)).toEqual(own);
    expect((await get(query(),toolHeaders)).statusCode).toBe(401);
    expect((await get(query("all"))).statusCode).toBe(403);
    expect((await get(query("all"),reader)).statusCode).toBe(403);
    expect((await post({scope:"all"})).json().isError).toBe(true);
    await role([grant]);
    const whole=(await get(query("all"))).json();
    expect(whole.totals.runs).toBe(12);
    expect(whole.members.find((x:{name:string})=>x.name==="小林")).toMatchObject({runs:2,totalTokens:550});
    expect(whole.activity).toMatchObject({medianAgentMinutes:5, failedRuns:0, completedRuns:12});
    expect((await get(query("all",{role:"统计组"}))).json().totals.runs).toBe(2);
    const teamOnly = (await get(query("all",{space:team}))).json();
    expect(teamOnly.participation).toMatchObject({distinctParticipants:3,members:2,guests:1,regularActiveIdentities:1,unidentifiedRuns:1,botRuns:1,mentionRuns:1});
    expect(JSON.parse((await post({scope:"all",space:team})).json().text)).toEqual(teamOnly);
    expect(JSON.stringify(whole)).not.toMatch(/alpha-private|beta-private|mixed-scope|ou_external|ou_verified|未确认的来访人|不公开的任务正文|#\/runs\/|member-beta|member-alpha/);
    expect((await get(query("all",{space:personalSpaceId(other)}))).statusCode).toBe(403);
    expect((await get(query("all",{userId:other}))).statusCode).toBe(400);
    expect((await post({scope:"all"},toolToken("owner","guest"))).json().isError).toBe(true);
    const detailed="/api/insights/records?metric=usage:total&"+new URLSearchParams(range);
    expect((await get(detailed)).body).not.toMatch(/beta-private|mixed-scope/);
    const owner=await web("owner");
    expect((await get(detailed,owner)).body).toContain("beta-private");
    app.config.members.ownerSeesPersonal=false;
    expect((await get(detailed,owner)).body).not.toMatch(/beta-private|mixed-scope/);
    expect((await get("/api/insights/breakdown?metric=usage:total&"+new URLSearchParams(range),owner)).body).not.toMatch(/beta-private|mixed-scope/);
    const override = (effect: "allow" | "deny") => server.inject({method:"PUT",url:"/api/members/"+m+"/capabilities",headers:owner,
      payload:{preset:"usage-readers",overrides:[{scope_kind:"global",scope_id:"",capability:grant,effect}]}});
    expect((await override("deny")).statusCode).toBe(200);
    expect((await get(query("all"))).statusCode).toBe(403);
    await role([]);
    expect((await override("allow")).statusCode).toBe(200);
    expect((await get(query("all"))).statusCode).toBe(200);
    expect((await override("deny")).statusCode).toBe(200);
    expect((await get(query("all"))).statusCode).toBe(403);
    expect((await post({scope:"all"})).json().isError).toBe(true);
    expect((await get(query())).statusCode).toBe(200);
  } finally { await server.close();app.db.close();rmSync(app.home,{force:true,recursive:true,maxRetries:4}); }
});

it("团队总用量授权只给全员合计，不给成员名单和按角色筛选", async () => {
  const app = await testApp(), server = await startServer(app, {port:0, host:"127.0.0.1", quiet:true});
  try {
    await saveRole(app, { id:"team-totals", name:"团队合计", scope:"global", permissions:["insights.team.view"] });
    const m = (await createUser(app, {id:"member-gamma",name:"小周",role:"team-totals"})).id;
    const other = (await createUser(app, {id:"member-delta",name:"小吴"})).id;
    const team = (await createSpace(app, {id:"sample-team-b",name:"示例项目乙"})).id;
    await addMember(app, team, m, "reader");
    const seed = (id:string, user:string) => run(app.db, "insert into runs(id,kind,created_at,started_at,finished_at,status,space_id,user_id,beneficiary_id,trigger_by,trigger,title,input,ai,scope) values(?,'ask','2026-11-02T01:00:00.000Z','2026-11-02T01:00:00.000Z','2026-11-02T01:02:00.000Z','done',?,?,?,?,?,'t','{}',?,?)",
      id, team, user, user, "user:"+user, JSON.stringify({via:"chat"}), JSON.stringify({model:"sample-model"}), JSON.stringify([team]));
    await seed("gamma-1", m); await seed("delta-1", other); await seed("delta-2", other);
    const headers = {authorization:"Bearer "+await createApiToken(app,m)};
    const url = (extras:Record<string,string>={}) => "/api/insights/usage?"+new URLSearchParams({from:"2026-11-01",to:"2026-11-07",scope:"all",...extras});
    const whole = await server.inject({url:url(),headers});
    expect(whole.statusCode, whole.body).toBe(200);
    expect(whole.json()).toMatchObject({scope:"all",canViewAll:true,canViewMembers:false,totals:{runs:3}});
    expect(whole.json()).not.toHaveProperty("members");
    expect(whole.body).not.toMatch(/小吴|member-delta/);
    expect((await server.inject({url:url({role:"团队合计"}),headers})).statusCode).toBe(403);
  } finally { await server.close();app.db.close();rmSync(app.home,{force:true,recursive:true,maxRetries:4}); }
});
