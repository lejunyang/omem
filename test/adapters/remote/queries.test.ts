import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testApp } from "../../helpers.ts";
import { createUser, linkIdentity, personalSpaceId } from "../../../src/core/users.ts";
import { one, run } from "../../../src/core/db.ts";
import { getRun } from "../../../src/kernel/agent/run/runs.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { callTool, revokeToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { answerAsk } from "../../../src/kernel/asks/asks.ts";
import { browserBridge } from "../../../src/adapters/remote/bridge/browser-bridge.ts";
import { createRecording, updateRecording } from "../../../src/adapters/remote/recording/recordings.ts";
import { parameters, project, requestSchema, samples, type QueryRequest } from "../../../src/adapters/remote/queries/contract.ts";
import { list, options } from "../../../src/adapters/remote/queries/http.ts";
import { changeGrant, definition, saveQueries } from "../../../src/adapters/remote/queries/store.ts";
import { sharedQuery } from "../../../src/adapters/remote/queries/tools/index.ts";

const clean: (()=>void)[] = [];
afterEach(() => { vi.restoreAllMocks(); while (clean.length) clean.pop()!(); });
const origin = "https://shop.example.test", chat = "oc_team", userId = "sam", browserId = "test-browser";
const request: QueryRequest = { browserId, origin, path: "/orders", params: [{ name: "order", mode: "integer" }, { name: "region", mode: "fixed", value: "north" }] };
const input = { order: "42" };
const probe = { url: origin + "/who", path: "$.id" };
const identity = { name: "线上", profile: "profile", label: "reader", probe: createHash("sha256").update(JSON.stringify(probe)).digest("hex") };
const fields = [{ path: "items[].status", type: "string" }];
const body = { items:[{ status: "sent", other: "private" }, { status: "ready", token: "secret" }], cookie: "private" };

it("accepts strict, fixed HTTPS GET templates and projects only sampled scalar leaves", () => {
  expect(requestSchema.parse(request)).toEqual(request);
  for (const path of ["//host", "/../admin", "/%2e/", "/a?x", "/a\\b", "/a#b"]) expect(requestSchema.safeParse({...request,path}).success).toBe(false);
  for (const extra of [{method:"POST"},{origin:"http://shop.example.test"},{params:[{name:"token",mode:"integer"}]}, {params:[...request.params,...request.params]}])
    expect(requestSchema.safeParse({...request,...extra}).success).toBe(false);
  expect(parameters(request,input)).toEqual({order:"42",region:"north"});
  for (const v of [{order:"42&write=1"}, {order:"0"}, {order:"42",region:"south"}]) expect(()=>parameters(request,v as Record<string,string>)).toThrow();
  expect(samples(body)).toEqual([{...fields[0], value:["sent","ready"]}]);
  expect(project(body,fields)).toEqual({"items[].status":["sent","ready"]});
  for (const data of [{items:[{status:{secret:1}}]}, {items:[{}]}, {items:[{status:1}]}, {}]) expect(()=>project(data,fields)).toThrow();
});

async function setup(audience: "group"|"private" = "group", limit = 10) {
  const app = testApp();
  app.baseUrl = "http://127.0.0.1:1";
  clean.push(()=>app.db.close());
  createUser(app, { id:userId, name:"小林" });
  linkIdentity(app,userId,"lark","ou_member");
  const spaceId = personalSpaceId(userId);
  createThread(app, {userId, spaceId, channel:"lark", key:chat+"#old", settings:{group:true}});
  const [id] = saveQueries(app,"owner",[{name:"订单状态",request,identity,fields}],
    {members:[userId],chat,mode:"auto",days:1,limit,audience});
  const incoming = await receive(app,{userId, spaceId, channel:"lark",chatId:chat,isGroup:true, topicId:"topic", answer:true,
    externalMessageId:"om_request",larkSenderId:"ou_member",text:"查订单 42",mergeMs:0});
  const runId = incoming.runId!;
  run(app.db,"update runs set status='running' where id=?",runId);
  const prep = prepareRun(app, { actor:{role:"assistant"}, runId, spaceId:getRun(app,runId).spaceId!, userId,profileId:"codex",lark:{chats:[chat]} });
  clean.push(()=>revokeToolToken(prep.token));
  const ctx = toolContextForToken(app,prep.token)!;
  const bridge = browserBridge(app);
  bridge.hello({browserId,version:"1",sites:["shop.example.test"],capabilities:["bridge-v1:tabs","bridge-v1:fetch","bridge-v1:login-state"],name:"Chrome"});
  const state = { label:"reader", afterFetch:()=>{} };
  const send = vi.spyOn(bridge,"send").mockImplementation(async (_ctx,_browser,kind) => {
    if (kind==="tabs") return {ok:true,result:{tabs:[{url:origin+"/view",active:true,tabId:9,title:"shop"}]}};
    if (kind==="login-state") return {ok:true,result:{profiles:[{id:identity.profile,name:identity.name,sites:[origin],identity:probe,updatedAt:1,active:true}],
      identity:{label:state.label},cookies:[],localStorage:[],sessionStorage:[]}};
    state.afterFetch();
    return {ok:true,result:{status:200,contentType:"application/json",text:JSON.stringify(body)}};
  });
  const grantId = definition(app,id).grants[0].id;
  return {app,id,ctx,send,state,grantId};
}

it("exposes a narrow tool to a real group turn, with no endpoint, profile or unselected data in the member response", async () => {
  const {app,ctx,id,send} = await setup("group",1);
  expect(ctx.tools?.has("shared_query")).toBe(true);
  expect(ctx.tools?.has("browser_fetch")).toBe(false);
  expect(JSON.stringify(list(app,userId))).not.toContain(origin);
  const listing = await callTool(ctx,"shared_query",{});
  expect(listing.text).toContain(id);
  expect(listing.text).not.toContain("north");
  const answer = await callTool(ctx,"shared_query",{id,input});
  expect(answer.text).toContain("ready");
  expect(answer.text).not.toMatch(/private|secret/);
  expect(send.mock.calls.map(c=>c[2])).toEqual(["tabs","login-state","fetch","login-state"]);
  expect(send.mock.calls[2][3]).toEqual({origin,path:"/orders",query:{order:"42",region:"north"},method:"GET"});
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow(/上限/);
});

it("never puts private fields into a group tool result, and ignores attempts to select another chat", async () => {
  const {app,id,ctx,send} = await setup("private");
  for (const overrides of [{larkChats:["oc_other"]},{userId:"owner"},{role:"guest"},{shadow:{parentRunId:null}},{larkDraft:true}])
    await expect(sharedQuery({...ctx,...overrides},id,input)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  expect(await sharedQuery(ctx,id,input)).not.toContain("ready");
  expect(one<{body:string}>(app.db,"select body from notifications where user_id=?",userId)?.body).toContain("ready");
});

it("rechecks the login and grants before returning, including revocation during a request", async () => {
  const {app,id,ctx,state,grantId,send} = await setup();
  state.label = "other";
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow(/登录/);
  expect(send.mock.calls.some(c=>c[2]==="fetch")).toBe(false);
  state.label = "reader";
  state.afterFetch = ()=>changeGrant(app,"owner",id,{action:"pause",grantId});
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow();
  expect(()=>changeGrant(app,userId,id,{action:"resume",grantId})).toThrow();
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow();
});

it("drops results on a profile change and never queries using a masked identity or another sender", async () => {
  const {app,id,ctx,state,send} = await setup();
  state.label = "[REDACTED]";
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow(/登录/);
  expect(send.mock.calls.some(c=>c[2]==="fetch")).toBe(false);
  state.label = "reader";
  state.afterFetch = ()=>{ state.label = "other"; };
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow(/登录/);
  expect(send.mock.calls.filter(c=>c[2]==="fetch")).toHaveLength(1);
  createUser(app, { id:"other", name:"小李" });
  linkIdentity(app,"other","lark","ou_member");
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow(/授权/);
  expect(send.mock.calls.filter(c=>c[2]==="fetch")).toHaveLength(1);
});

it("requires the holder's explicit approval when global lending is set to confirm", async () => {
  const {app,id,ctx,send} = await setup();
  app.config.credentials.lending = "confirm";
  const result = sharedQuery(ctx,id,input);
  expect(send).not.toHaveBeenCalled();
  const ask = one<{id:string}>(app.db,"select id from asks where user_id='owner' and status='pending'")!;
  await answerAsk(app,ask.id,{approved:true,by:"owner"});
  expect(await result).toContain("sent");
  app.config.credentials.lending = "off";
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow();
});

it("only extracts the holder's successful read requests without response or sensitive parameters", () => {
  const app = testApp();
  app.baseUrl = "http://127.0.0.1:1";
  clean.push(()=>app.db.close());
  const dir = join(app.home,"recording");
  mkdirSync(join(dir,"evidence"),{recursive:true});
  writeFileSync(join(dir,"evidence/network.jsonl"),["/orders?id=1","/token?token=secret","/write","/error"].map((path,i)=>
    JSON.stringify({url:origin+path,method:i===2?"POST":"GET",status:i===3?403:200,body:"private"})).join("\n"));
  createRecording(app,{id:"rec",userId:"owner",goal:"订单",kind:"browser",target:"shop",dir,conversationId:null});
  updateRecording(app,"rec",{status:"done"});
  expect(options(app,"owner","rec")).toEqual([{origin,path:"/orders",params:[{name:"id",mode:"fixed",value:"1"}],step:null}]);
  expect(()=>options(app,userId,"rec")).toThrow();
});
