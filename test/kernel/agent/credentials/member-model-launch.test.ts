import { afterEach,beforeEach,expect,it } from "vitest";
import { mkdirSync,rmSync,readFileSync,mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testApp } from "../../../helpers.ts";
import { createUser } from "../../../../src/core/users.ts";
import { run } from "../../../../src/core/db.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { accountHome } from "../../../../src/kernel/agent/accounts/state.ts";
import { declarePluginBackends,registerPluginBackends,catalogProfile,acpCatalog } from "../../../../src/kernel/agent/backends/catalog.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { setSourceSwitch } from "../../../../src/kernel/agent/credentials/member-models.ts";
import { materializeModelLaunch,ownModelProfile } from "../../../../src/kernel/agent/credentials/member-model-launch.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { openAcp } from "../../../../src/kernel/agent/acp/acp.ts";
const plugin="launchfixture",id=plugin+":source",model="team:synthetic:sample";
const real=process.env.OMEM_TEST_MEMBER_ACP==="1";
let app:Awaited<ReturnType<typeof testApp>>,server:Awaited<ReturnType<typeof startServer>>,off:()=>void,unregister:()=>void,work:string;
const log:{member:string;runtime:string;model:string}[]=[];
function sse(events:Record<string,unknown>[]) {
 return new Response(events.map(e=>"event: "+e.type+"\ndata: "+JSON.stringify(e)+"\n\n").join(""),{headers:{"content-type":"text/event-stream"}});
}
beforeEach(async()=>{
 log.length=0;app=await testApp();work=mkdtempSync(join(tmpdir(),"member-source-work-"));
 if (!real) setSandboxSupportForTests({ok:true,bwrap:"test-only",version:"test-only"});
 for (const user of ["first","second"]){await createUser(app,{id:user,name:user});mkdirSync(accountHome(app,user),{recursive:true});}
 declarePluginBackends(plugin,"Fixture",[{id:"code",name:"Code",command:"codex-acp",memberModelSource:"source",launchConfig:{env:"CODEX_CONFIG",model:"model"}},{id:"assistant",name:"Assistant",command:"claude-agent-acp",memberModelSource:"source"}]);
 off=registerPluginBackends(plugin);
 unregister=await registerCredential(plugin,{id:"login",name:"Fixture login",provides:{},async login(){return {user:"test"};},
   modelSource:{id:"source",name:"Source",runtimes:{codex:"code",claude:"assistant"},async catalog(){return [{id:model,name:"Sample",group:"A",runtimes:["codex","claude"],contextWindow:64000,efforts:["low","high"],defaultEffort:"low"}]},
   async forward(ctx,r){
     log.push({member:ctx.userId,runtime:r.runtime,model:r.model});
     if(r.runtime==="codex"){
       const item={type:"message",id:"msg_sample",role:"assistant",status:"completed",content:[{type:"output_text",text:"OK",annotations:[]}]};
       const base={id:"resp_sample",object:"response",model,created_at:1,output:[]};
       return sse([{type:"response.created",response:{...base,status:"in_progress"}},{type:"response.output_item.added",output_index:0,item:{...item,status:"in_progress",content:[]}},
         {type:"response.output_text.delta",item_id:item.id,output_index:0,content_index:0,delta:"OK"},{type:"response.output_item.done",output_index:0,item},
         {type:"response.completed",response:{...base,status:"completed",output:[item],usage:{input_tokens:5,output_tokens:1,total_tokens:6}}}]);
     }
     return sse([{type:"message_start",message:{type:"message",id:"msg_sample",role:"assistant",model,content:[],stop_reason:null,usage:{input_tokens:5,output_tokens:0}}},
       {type:"content_block_start",index:0,content_block:{type:"text",text:""}},{type:"content_block_delta",index:0,delta:{type:"text_delta",text:"OK"}},
       {type:"content_block_stop",index:0},{type:"message_delta",delta:{stop_reason:"end_turn",stop_sequence:null},usage:{output_tokens:1}},{type:"message_stop"}]);
   }}},()=>({}),app);
 for(const user of ["first","second"])await run(app.db,"insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in','{}')",user,plugin+":login");
 await setSourceSwitch(app,id,{enabled:true,runtimes:{codex:true,claude:true}});
 server=await startServer(app,{port:0,host:"127.0.0.1",quiet:true});
});
afterEach(async()=>{await server?.close();unregister?.();off?.();declarePluginBackends(plugin,"Fixture",[]);setSandboxSupportForTests(undefined);app.db.close();rmSync(app.home,{recursive:true,force:true});rmSync(work,{recursive:true,force:true});});
async function profile(key:string,member:string){
 const p={...catalogProfile(acpCatalog.find(e=>e.id===plugin+":"+key)!),model};return ownModelProfile(app,p,member);
}
it("两名成员使用独立的空白配置；启动前已经写入目录和供应方，配置里没有令牌",async()=>{
 const first=await materializeModelLaunch(app,await profile("code","first")),second=await materializeModelLaunch(app,await profile("code","second")),claude=await materializeModelLaunch(app,await profile("assistant","second"));
 try{
  expect(first.env.CODEX_HOME).not.toBe(second.env.CODEX_HOME);expect(first.env.OMEM_MEMBER_SESSION).not.toBe(second.env.OMEM_MEMBER_SESSION);
  const toml=readFileSync(join(first.env.CODEX_HOME,"config.toml"),"utf8");expect(toml).toContain('model_provider = "member"');expect(toml).not.toContain(first.env.OMEM_MEMBER_SESSION);
  expect(JSON.parse(readFileSync(join(first.env.CODEX_HOME,"models.json"),"utf8")).models.map((m:{slug:string})=>m.slug)).toEqual([model]);
  expect(JSON.parse(readFileSync(join(claude.env.CLAUDE_CONFIG_DIR,"settings.json"),"utf8")).modelPicker.options[0].model).toBe(model);
 }finally{first.close();second.close();claude.close();}
});
it("按模型的可用档位将指定强度写入两种启动配置，未指定时跟随模型", async () => {
  const code = await materializeModelLaunch(app, {...await profile("code","first"), effort:"high"});
  const custom = await materializeModelLaunch(app, {...await profile("assistant","second"), effort:"high"});
  const automatic = await materializeModelLaunch(app, await profile("assistant","first"));
  try {
    expect(JSON.parse(code.env.CODEX_CONFIG).model_reasoning_effort).toBe("high");
    expect(JSON.parse(readFileSync(join(custom.env.CLAUDE_CONFIG_DIR,"settings.json"),"utf8")).effortLevel).toBe("high");
    expect(JSON.parse(readFileSync(join(automatic.env.CLAUDE_CONFIG_DIR,"settings.json"),"utf8")).effortLevel).toBe("low");
    await expect(materializeModelLaunch(app, {...await profile("assistant","first"), effort:"max"})).rejects.toThrow("思考强度");
  } finally { code.close(); custom.close(); automatic.close(); }
});
it.skipIf(!real).each([["code","codex"],["assistant","claude"]])("真实 ACP 从 %s 发起一轮：仅允许在隔离网络命名空间中手动执行",async(key,runtime)=>{
 const h=await openAcp(await profile(key,"first"),{app,cwd:work,signal:AbortSignal.timeout(35_000),workspace:{ro:[],rw:[work]}});
 try{const answer=await h.prompt("Reply with OK.",()=>{});expect(answer.text).toContain("OK");expect(log).toContainEqual({member:"first",model,runtime});}
 finally{h.close();}
},45_000);
