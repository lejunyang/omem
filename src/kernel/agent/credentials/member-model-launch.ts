import { createHash,randomUUID } from "node:crypto";
import { mkdirSync,rmSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { HttpError } from "../../../core/util.ts";
import { localAccount } from "../accounts/state.ts";
import { accountOf,sandboxSupport } from "../sandbox/sandbox.ts";
import { pluginBackendStatus } from "../backends/catalog.ts";
import { bindModelSession,memberBackend,sourceBackendEnabled } from "./member-models.ts";
import { relayBase } from "../ai/ai-relay-addr.ts";

const mark=Symbol("memberSourceLaunch");
type Mark={member:string;backend:string;home:string};
type Marked=AgentProfile & {[mark]?:Mark};
export const modelLaunchInfo=(p:AgentProfile)=>(p as Marked)[mark];
/** Set the subject only in the trusted run preparation path. No profile JSON or environment variable can set it. */
export async function ownModelProfile(app:App,p:AgentProfile,member:string):Promise<AgentProfile> {
  if (!pluginBackendStatus(p)?.memberModelSource) return p;
  const backend=p.source??p.id;
  if (p.id!==backend || p.transport!=="acp" || p.peer || p.keyRef || !memberBackend(backend) || !await sourceBackendEnabled(app,backend)) throw new HttpError(403,"此成员模型后端未启用");
  const sandbox=sandboxSupport();if(!sandbox.ok) throw new HttpError(403,"成员模型需要可用的独立进程沙箱");
  // A fresh, empty run HOME, not the credential holder's account directory. Never overlay their other logins.
  const prefix=createHash("sha256").update(member).digest("hex").slice(0,20);
  const home=join(app.home,"agents","member-model-homes",prefix,randomUUID());
  return {...p,env:{},[mark]:{member,backend,home},ownAccount:await localAccount(app,member,backend,home)} as Marked;
}
export async function materializeModelLaunch(app:App,p:AgentProfile) {
  const i=modelLaunchInfo(p);if(!i || accountOf(p)?.userId!==i.member || accountOf(p)?.home!==i.home) throw new HttpError(403,"缺少本次成员运行的隔离身份");
  const base=relayBase(); if(!base) throw new HttpError(503,"模型转发尚未启动");
  const cap=await bindModelSession(app,i.backend,i.member,p.model);
  let made=false;
  const close=()=>{cap.close();if(made){made=false;rmSync(i.home,{recursive:true,force:true});}};
  try{
    // Never rewrite files in a directory the model has already been able to modify.
    mkdirSync(join(i.home,".."),{recursive:true,mode:0o700});
    mkdirSync(i.home,{mode:0o700});made=true;
    const dir=join(i.home,cap.runtime==="codex"?".codex":".claude");mkdirSync(dir,{mode:0o700});
    const selected=cap.models.find(m=>m.id===p.model)!;
    const levels = (m: typeof selected) => m.efforts ?? [];
    const effort = p.effort ?? (selected.defaultEffort && levels(selected).includes(selected.defaultEffort) ? selected.defaultEffort : undefined);
    if(p.effort && !levels(selected).includes(p.effort)) throw new HttpError(400,"所选模型没有这个思考强度");
    const url=base+"/api/ai/member-relay";let env:Record<string,string>;
    if(cap.runtime==="codex"){
      const catalog=join(dir,"models.json");
      const models=cap.models.map((m,j)=>({slug:m.id,display_name:m.name,description:m.group+" · "+m.name,visibility:"list",
        supported_in_api:true,priority:j,base_instructions:"Follow the user's instructions and the active workspace rules.",shell_type:"unified_exec",
        supported_reasoning_levels:levels(m).map(e=>({effort:e,description:e})),default_reasoning_level:m.defaultEffort && levels(m).includes(m.defaultEffort)?m.defaultEffort:null,supports_reasoning_summaries:false,default_reasoning_summary:"none",support_verbosity:false,
        truncation_policy:{mode:"tokens",limit:10000},supports_parallel_tool_calls:false,experimental_supported_tools:[],input_modalities:["text"],
        ...(m.contextWindow && {context_window:m.contextWindow})}));
      writeFileSync(catalog,JSON.stringify({models}),{flag:"wx",mode:0o600});
      const provider={name:"Member account",base_url:url+"/v1",env_key:"OMEM_MEMBER_SESSION",wire_api:"responses",requires_openai_auth:false};
      const cfg={model_provider:"member",model:p.model,...(p.effort && {model_reasoning_effort:p.effort}),model_catalog_json:catalog,model_providers:{member:provider}};
      writeFileSync(join(dir,"config.toml"),[
        "model_provider = \"member\"","model = "+JSON.stringify(p.model),...(p.effort?["model_reasoning_effort = "+JSON.stringify(p.effort)]:[]),"model_catalog_json = "+JSON.stringify(catalog),
        "check_for_update_on_startup = false","[analytics]","enabled = false","[features]","plugins = false","remote_models = false",
        "[model_providers.member]",...Object.entries(provider).map(([k,v])=>k+" = "+JSON.stringify(v)),""].join("\n"),{flag:"wx",mode:0o600});
      env={CODEX_HOME:dir,CODEX_CONFIG:JSON.stringify(cfg),MODEL_PROVIDER:"member",OMEM_MEMBER_SESSION:cap.token,OPENAI_API_KEY:cap.token};
    }else{
      writeFileSync(join(dir,"settings.json"),JSON.stringify({model:p.model,skipWebFetchPreflight:true,...(effort && {effortLevel:effort}),modelPicker:{replaceBuiltInOptions:true,options:cap.models.map(m=>({model:m.id,label:m.name,description:m.group}))}}),{flag:"wx",mode:0o600});
      env={CLAUDE_CONFIG_DIR:dir,ANTHROPIC_BASE_URL:url,ANTHROPIC_AUTH_TOKEN:cap.token,ANTHROPIC_MODEL:p.model!,ANTHROPIC_DEFAULT_MODEL:p.model!,ANTHROPIC_SMALL_FAST_MODEL:p.model!,
        ANTHROPIC_DEFAULT_OPUS_MODEL:p.model!,ANTHROPIC_DEFAULT_SONNET_MODEL:p.model!,ANTHROPIC_DEFAULT_HAIKU_MODEL:p.model!,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",DISABLE_AUTOUPDATER:"1"};
    }
    return {env,close};
  }catch(e){close();throw e;}
}
