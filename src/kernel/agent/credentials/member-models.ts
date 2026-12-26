import { seqMap } from "../../../core/seq.ts";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { one, run, setKv } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { activeUser,findUser } from "../../../core/users.ts";
import { credentialMethods } from "./credential-registry.ts";
import { ownModelContext,modelLoginLifetime } from "./credentials.ts";
import { acpCatalog } from "../backends/catalog.ts";
import type { ModelRuntime } from "../../../../packages/plugin-sdk/credential.ts";
export const sourceSwitch = z.object({enabled:z.boolean(),runtimes:z.object({codex:z.boolean(),claude:z.boolean()}).strict()}).strict();
const modes = ["codex","claude"] as const;
const effortLevels = new Set(["none","minimal","low","medium","high","xhigh","max"]);
const modelSchema = z.array(z.object({
  id:z.string().min(1).max(512).regex(/^[^\s\x00-\x1f\x7f]+$/),name:z.string().min(1).max(500),group:z.string().min(1).max(240),
  runtimes:z.array(z.enum(modes)).min(1).max(2),efforts:z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)).max(16).transform(values => [...new Set(values.filter(v => effortLevels.has(v)))]).optional(),defaultEffort:z.string().max(32).optional(),contextWindow:z.number().int().positive().optional(),maxOutputTokens:z.number().int().positive().optional()
})).max(4096);
function catalogSources() {
  return credentialMethods().flatMap(method=>{
    const def=method.modelSource;
    if (!def || method.signal.aborted) return [];
    const backends = {codex:method.plugin+":"+def.runtimes.codex,claude:method.plugin+":"+def.runtimes.claude};
    if (!modes.every(k=>acpCatalog.some(e=>e.id===backends[k] && e.memberModelSource===def.id && e.plugin===method.plugin))) return [];
    return [{method,def,backends,id:method.plugin+":"+def.id}];
  });
}
function source(id:string) {
  const s=catalogSources().find(x=>x.id===id);
  if (!s) throw new HttpError(404,"模型来源不存在或未受信任"); return s;
}
async function switches(app:App,id:string) {
  const row=await one<{value:string}>(app.db,"select value from kv where key=?","member-model-source:"+id);
  return row ? sourceSwitch.parse(JSON.parse(row.value)) : {enabled:false,runtimes:{codex:false,claude:false}};
}
export async function setSourceSwitch(app:App,id:string,body:unknown) {
  source(id); const cfg=sourceSwitch.parse(body);
  await setKv(app.db, "member-model-source:" + id, JSON.stringify(cfg));
}
export async function sourceViews(app:App) {
  return seqMap(catalogSources(), async s=>{ const cfg=await switches(app,s.id); return {id:s.id,name:s.def.name,credentialKind:s.method.kind, enabled:cfg.enabled,
    runtimes:{codex:{backend:s.backends.codex,enabled:cfg.runtimes.codex},claude:{backend:s.backends.claude,enabled:cfg.runtimes.claude}}};});
}
export function memberBackend(id:string) { return acpCatalog.find(e=>e.id===id && e.memberModelSource); }
export async function sourceBackendEnabled(app:App,id:string) {
  const entry=memberBackend(id); if (!entry) return false;
  const view=(await sourceViews(app)).find(s=>s.id===entry.plugin+":"+entry.memberModelSource);
  return !!view?.enabled && Object.values(view.runtimes).some(r=>r.backend===id && r.enabled);
}
export async function ownModels(app:App,id:string,member:string,signal=AbortSignal.timeout(25_000)) {
  const s=source(id), cfg=await switches(app,id), ctx=await ownModelContext(app,member,s.method,signal);
  if (!ctx || !cfg.enabled || !modes.some(k=>cfg.runtimes[k])) return {authenticated:!!ctx,models:[]};
  let models;
  try {
    models = await s.def.catalog(ctx);
  } catch (error) {
    // A saved login may have expired upstream. Never relay provider errors or credentials.
    if (error instanceof Error && "code" in error && error.code === "MODEL_LOGIN_REQUIRED")
      return { authenticated: false, models: [] };
    throw new HttpError(502, "模型来源暂不可用");
  }
  const parsed=modelSchema.safeParse(models);
  if (!parsed.success || new Set(parsed.data.map(m=>m.id)).size!==parsed.data.length) throw new HttpError(502,"供应方模型目录无效");
  return {authenticated:true,models:parsed.data.map(m=>({...m,runtimes:m.runtimes.filter(k=>cfg.runtimes[k])})).filter(m=>m.runtimes.length)};
}
// Defaults belong to a person and a specific backend. Never put a billable plan ID in shared settings.
const preferenceKey = (member: string, backend: string) => "member-model-default:" + JSON.stringify([member, backend]);
const preference = z.object({ model: z.string().min(1).max(512), effort: z.string().min(1).max(32).optional() }).strict();
const defaultPatch = z.object({ runtime: z.enum(modes), defaults: preference.nullable() }).strict();

async function readPreference(app: App, member: string, backend: string) {
  const row = await one<{ value: string }>(app.db, "select value from kv where key=?", preferenceKey(member, backend));
  return row ? preference.parse(JSON.parse(row.value)) : undefined;
}

export async function personalSourceViews(app: App, member: string) {
  return seqMap(await sourceViews(app), async s => {
    const view = async (runtime: ModelRuntime) => {
      const r = s.runtimes[runtime];
      return { ...r, defaults: s.enabled && r.enabled ? await readPreference(app, member, r.backend) : undefined };
    };
    return { ...s, runtimes: { codex: await view("codex"), claude: await view("claude") } };
  });
}

export async function saveModelDefault(app: App, id: string, member: string, body: unknown) {
  const patch = defaultPatch.safeParse(body);
  if (!patch.success) throw new HttpError(400, "请选择有效的运行方式、模型和思考强度");
  const { runtime, defaults } = patch.data;
  const s = source(id);
  const backend = s.backends[runtime];
  const key = preferenceKey(member, backend);
  if (!defaults) {
    await run(app.db, "delete from kv where key=?", key);
    return { defaults: null };
  }
  if (!await sourceBackendEnabled(app, backend)) throw new HttpError(403, "此运行方式未启用");
  const signal = AbortSignal.any([s.method.signal, modelLoginLifetime(app, member, s.method.kind)]);
  const { models } = await ownModels(app, id, member);
  const selected = models.find(m => m.id === defaults.model && m.runtimes.includes(runtime));
  if (signal.aborted || !await sourceBackendEnabled(app, backend) || !selected)
    throw new HttpError(403, "当前账号无法使用这个方案和模型，请刷新模型");
  if (defaults.effort && !selected.efforts?.includes(defaults.effort))
    throw new HttpError(400, "所选模型没有这个思考强度");
  await setKv(app.db, key, JSON.stringify(defaults));
  return { defaults };
}

export async function withModelDefault(app: App, member: string, profile: AgentProfile): Promise<AgentProfile> {
  if (!memberBackend(profile.id)) return profile;
  const saved = await readPreference(app, member, profile.id);
  if (!saved || (profile.model && profile.model !== saved.model)) return profile;
  return { ...profile, model: saved.model, effort: profile.effort ?? saved.effort };
}

type Bound = {id:string; member:string; backend:string; runtime:ModelRuntime; model:string; registration:AbortSignal; lifetime:AbortController};
const sessions=new WeakMap<App,Map<string,Bound>>();
export async function bindModelSession(app:App,backend:string,member:string,model:string|undefined) {
  const source=catalogSources().find(s=>Object.values(s.backends).includes(backend));
  if (!source || !model || !await sourceBackendEnabled(app,backend)) throw new HttpError(403,"请选择已启用来源中的具体模型");
  const runtime=modes.find(k=>source.backends[k]===backend)!;
  const registration=AbortSignal.any([source.method.signal,modelLoginLifetime(app,member,source.method.kind)]);
  const {models}=await ownModels(app,source.id,member);registration.throwIfAborted();
  if (!models.some(m=>m.id===model && m.runtimes.includes(runtime))) throw new HttpError(403,"本人无权使用该模型或运行方式");
  const token=randomBytes(32).toString("base64url"),map=sessions.get(app)??new Map<string,Bound>(),lifetime=new AbortController();
  sessions.set(app,map);map.set(token,{id:source.id,member,backend,runtime,model,registration,lifetime});
  return {token,runtime,models:models.filter(m=>m.runtimes.includes(runtime)),close(){map.delete(token);lifetime.abort();}};
}
/** Fail closed before the inference callback; clients cannot select identity, plan, hostname, headers or URL. */
export async function forwardBound(app:App,token:string,format:string,body:Record<string,unknown>,signal:AbortSignal) {
  const b=sessions.get(app)?.get(token);
  if (!b || b.registration.aborted) throw new HttpError(401,"无有效会话");
  if (format!==(b.runtime==="codex"?"responses":"messages") || body.model!==b.model || !activeUser(await findUser(app,b.member)) || !await sourceBackendEnabled(app,b.backend))
    throw new HttpError(403,"会话无权使用该模型");
  const s=source(b.id);
  const combined=AbortSignal.any([signal,b.lifetime.signal,b.registration,s.method.signal]);
  const result=await ownModels(app,b.id,b.member,AbortSignal.any([combined,AbortSignal.timeout(25_000)]));
  if (!result.models.some(m=>m.id===b.model && m.runtimes.includes(b.runtime))) throw new HttpError(403,"该模型已不可用");
  const ctx=await ownModelContext(app,b.member,s.method,combined);
  if (!ctx || !await sourceBackendEnabled(app,b.backend)) throw new HttpError(403,"本人的授权已失效");
  combined.throwIfAborted();
  return s.def.forward(ctx,{runtime:b.runtime,model:b.model,body,signal:combined});
}
