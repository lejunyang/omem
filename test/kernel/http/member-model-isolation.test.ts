import { logoutCredential } from "../../../src/kernel/agent/credentials/credentials.ts";
import { mkdirSync, rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { run } from "../../../src/core/db.ts";
import { accountHome } from "../../../src/kernel/agent/accounts/accounts.ts";
import { declarePluginBackends, registerPluginBackends } from "../../../src/kernel/agent/backends/catalog.ts";
import { registerCredential } from "../../../src/kernel/agent/credentials/credential-registry.ts";
import { bindModelSession } from "../../../src/kernel/agent/credentials/member-models.ts";
import type { MemberSourceModel } from "../../../packages/plugin-sdk/credential.ts";

const plugin = "modeltest", src = plugin + ":source", kind = plugin + ":sso";
const management = "/api/ai/member-sources", settingsPath = management + "/" + encodeURIComponent(src);
const codex = plugin + ":editor", claude = plugin + ":assistant";
const aModel = "plan:a:small", bModel = "plan:b:small", other = "personal:small";
function model(id: string, group: string): MemberSourceModel {
  return { id, name: "Small", group, runtimes: ["codex","claude"] };
}

// The credential provider is synthetic: only one function can stand in for inference, it never uses the network.
// Two people can see identically named models; a third distinct full ID must not silently become a default.
describe.skipIf(process.platform === "win32")("member model source, real HTTP permissions and independent member catalogues", () => {
  let app: Awaited<ReturnType<typeof testApp>>, server: Awaited<ReturnType<typeof startServer>>;
  let ann: string, bob: string, owner: string, removeBackends: () => void, removeCredential: () => void;
  let catalogues: Record<string, MemberSourceModel[]>, calls: { member: string; model: string; runtime: string }[];
  const enabled = {enabled:true, runtimes:{codex:true, claude:true}};
  const headers = (token: string) => ({authorization:"Bearer " + token});
  async function hold(member: string) {
    mkdirSync(accountHome(app, member), { recursive:true });
    await run(app.db, "insert into credential_holds(user_id,kind,state,sharing,supplied_backends) values(?,?,'logged-in',?,?)", member, kind,
      JSON.stringify({scope:"all",members:[]}), JSON.stringify([codex,claude]));
  }
  async function config(payload = enabled, token = owner) {
    return server.inject({method:"PUT", url:settingsPath, headers:headers(token), payload});
  }
  async function request(token: string, id: string, format = "responses") {
    return server.inject({method:"POST", url:"/api/ai/member-relay/v1/"+format, headers:headers(token), payload:{model:id,stream:false}});
  }

  async function registerSource(failure?: Error) {
    return registerCredential(plugin,{id:"sso",name:"Fixture account",provides:{backends:[codex,claude]},
      async login(ctx) { return {user:ctx.userId}; },
      modelSource:{id:"source",name:"Fixture source",runtimes:{codex:"editor",claude:"assistant"},
        async catalog(ctx){if (failure) throw failure; return catalogues[ctx.userId]??[];},
        async forward(ctx,r){calls.push({member:ctx.userId,model:r.model,runtime:r.runtime});return Response.json({model:r.model});},
      }},()=>({}),app);
  }

  beforeEach(async () => {
    app=await testApp(); app.config.auth.enabled=true;
    await createUser(app,{id:"ann",name:"A"}); await createUser(app,{id:"bob",name:"B"});
    ann=await createApiToken(app,"ann"); bob=await createApiToken(app,"bob"); owner=await createApiToken(app,"owner");
    calls=[]; catalogues={ann:[model(aModel,"Team A"),model(other,"Personal")],bob:[model(bModel,"Team B")]};
    declarePluginBackends(plugin,"Fixture",["editor","assistant"].map(id=>({id,name:id,command:"fixture-only",memberModelSource:"source"})));
    removeBackends=registerPluginBackends(plugin);
    removeCredential=await registerSource();
    await hold("ann");await hold("bob");
    server=await startServer(app,{port:0,host:"127.0.0.1",quiet:true});
  });
  afterEach(async()=>{
    if(server) await server.close();
    removeCredential?.();removeBackends?.();declarePluginBackends(plugin,"Fixture",[]);
    if(app) {app.db.close();rmSync(app.home,{recursive:true,force:true});}
  });

  it("owner-only enable, views contain no other member's catalogue and disabled sources do not appear ready",async()=>{
    expect((await server.inject({url:management,remoteAddress:"192.0.2.14"})).statusCode).toBe(401);
    const before=await server.inject({url:management,headers:headers(ann)});
    expect(before.statusCode).toBe(200);
    expect(before.json().sources).toContainEqual(expect.objectContaining({id:src,enabled:false}));
    expect((await config(enabled,bob)).statusCode).toBe(403);
    const beforeEnable=await server.inject({url:settingsPath+"/models",headers:headers(ann)});
    expect(beforeEnable.json()).toEqual({authenticated:true,models:[]});
    expect((await config()).statusCode).toBe(200);
    const get = async (token: string) => (await server.inject({url:settingsPath+"/models",headers:headers(token)})).json();
    expect((await get(ann)).models.map((m:MemberSourceModel)=>[m.id,m.group])).toEqual([[aModel,"Team A"],[other,"Personal"]]);
    expect((await get(bob)).models.map((m:MemberSourceModel)=>m.id)).toEqual([bModel]);
    expect(await get(owner)).toEqual({authenticated:false,models:[]});
    const rows=await server.inject({url:management,headers:headers(bob)});
    expect(rows.body).not.toContain(aModel);expect(rows.body).not.toContain(bModel);
    expect(calls).toEqual([]);
  });

  it("saves personal defaults per runtime, validates the live catalogue and allows clearing revoked choices", async () => {
    await config();
    catalogues.ann[0].efforts = ["low","high","unknown"];
    catalogues.ann[1].runtimes = ["codex"];
    const defaults = {model:aModel, effort:"high"};
    const save = (token: string, value: unknown) => server.inject({method:"PUT", url:settingsPath+"/defaults",
      headers:headers(token), payload:{runtime:"claude", defaults:value}});
    const read = async (token: string) => (await server.inject({url:management, headers:headers(token)})).json().sources
      .find((s: {id:string}) => s.id === src).runtimes;
    expect((await save(ann,{...defaults,member:"bob"})).statusCode).toBe(400);
    expect((await save(ann,defaults)).json()).toEqual({defaults});
    expect((await read(ann)).claude.defaults).toEqual(defaults);
    expect((await read(ann)).codex.defaults).toBeUndefined();
    expect((await read(bob)).claude.defaults).toBeUndefined();
    expect((await read(owner)).claude.defaults).toBeUndefined();
    expect((await save(bob,defaults)).statusCode).toBe(403);
    expect((await save(ann,{model:other})).statusCode).toBe(403);
    expect((await save(ann,{...defaults,effort:"unknown"})).statusCode).toBe(400);
    expect((await read(ann)).claude.defaults).toEqual(defaults);
    catalogues.ann = [];
    expect((await save(ann,defaults)).statusCode).toBe(403);
    expect((await save(ann,null)).statusCode).toBe(200);
    expect((await read(ann)).claude.defaults).toBeUndefined();
    await config({...enabled,enabled:false});
    expect((await save(ann,defaults)).statusCode).toBe(403);
  });

  it("distinguishes a rejected login from catalogue failure without exposing provider errors", async () => {
    await config();
    const get = () => server.inject({url:settingsPath+"/models",headers:headers(ann)});
    removeCredential();
    removeCredential = await registerSource(Object.assign(new Error("private detail"), {code:"MODEL_LOGIN_REQUIRED"}));
    expect((await get()).json()).toEqual({authenticated:false,models:[]});
    await expect(bindModelSession(app,claude,"ann",aModel)).rejects.toMatchObject({status:403});
    removeCredential();
    removeCredential = await registerSource(new Error("private detail"));
    const response = await get();
    expect(response.statusCode).toBe(502);
    expect(response.body).not.toContain("private detail");
  });

  it("the bound credential carries the selected full model ID and runtime for each member",async()=>{
    await config();
    const a=await bindModelSession(app,codex,"ann",aModel), b=await bindModelSession(app,claude,"bob",bModel);
    try {
      const r=await request(a.token,aModel);expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({model:aModel});
      expect((await server.inject({method:"POST",url:"/api/ai/member-relay/v1/messages",headers:{"x-api-key":b.token},payload:{model:bModel}})).statusCode).toBe(200);
      expect(calls).toEqual([{member:"ann",model:aModel,runtime:"codex"},{member:"bob",model:bModel,runtime:"claude"}]);
    } finally {a.close();b.close();}
  });

  it("unloading the provider invalidates the old session even after registering the same source again", async()=>{
    await config();
    const old=await bindModelSession(app,codex,"ann",aModel);
    try {
      removeCredential();
      expect((await request(old.token,aModel)).statusCode).toBe(401);
      removeCredential=await registerSource();
      expect((await request(old.token,aModel)).statusCode).toBe(401);
      expect(calls).toEqual([]);
      const fresh=await bindModelSession(app,codex,"ann",aModel);
      try {
        expect((await request(fresh.token,aModel)).statusCode).toBe(200);
        expect(calls).toEqual([{member:"ann",model:aModel,runtime:"codex"}]);
      } finally {fresh.close();}
    } finally {old.close();}
  });

  it("does not revive a capability when the same member signs in again",async()=>{
    await config(); const old=await bindModelSession(app,codex,"ann",aModel);
    try{
      await logoutCredential(app,"ann",kind);
      await run(app.db,"update credential_holds set state='logged-in' where user_id='ann' and kind=?",kind);
      expect((await request(old.token,aModel)).statusCode).toBe(401);expect(calls).toEqual([]);
      const fresh=await bindModelSession(app,codex,"ann",aModel);
      try{expect((await request(fresh.token,aModel)).statusCode).toBe(200);}finally{fresh.close();}
    }finally{old.close();}
  });

  it("rejects absent, member API token, wrong runtime/model, missing or expired hold, disabled runtime and changed entitlement without inference", async()=>{
    await config();
    for(const [member,id] of [["ann",bModel],["bob",aModel],["ann","unknown"],["owner",aModel]]) {
      await expect(bindModelSession(app,codex,member,id)).rejects.toMatchObject({status:403});
    }
    const a=await bindModelSession(app,codex,"ann",aModel);
    try {
      expect((await server.inject({method:"POST",url:"/api/ai/member-relay/v1/responses",payload:{model:aModel}})).statusCode).toBe(401);
      expect((await request(bob,bModel)).statusCode).toBe(401);
      expect((await request(owner,aModel)).statusCode).toBe(401);
      expect((await request(a.token,aModel,"messages")).statusCode).toBe(403);
      for(const id of [bModel,other,"unknown"]) expect((await request(a.token,id)).statusCode).toBe(403);
      await config({enabled:true,runtimes:{codex:false,claude:true}});
      expect((await request(a.token,aModel)).statusCode).toBe(403);
      await config({enabled:false,runtimes:{codex:true,claude:true}});
      expect((await request(a.token,aModel)).statusCode).toBe(403);
      await config();
      catalogues.ann=[];
      expect((await request(a.token,aModel)).statusCode).toBe(403);
      catalogues.ann=[model(aModel,"Team A")];
      await run(app.db,"update credential_holds set expires_at=? where kind=? and user_id='ann'",Date.now()-1000,kind);
      expect((await request(a.token,aModel)).statusCode).toBe(403);
      await run(app.db,"delete from credential_holds where kind=? and user_id='ann'",kind);
      expect((await request(a.token,aModel)).statusCode).toBe(403);
    } finally {a.close();}
    expect((await request(a.token,aModel)).statusCode).toBe(401);
    expect(calls).toEqual([]);
  });
});
