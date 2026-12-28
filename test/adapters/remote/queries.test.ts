import { afterEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newShare } from "../../../web/src/modules/remote/lib/queries.ts";
import { testApp, testLarkConfig, until } from "../../helpers.ts";
import { createUser, linkIdentity, personalSpaceId } from "../../../src/core/users.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { getRun } from "../../../src/kernel/agent/run/runs.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { callTool, revokeToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { recordInteraction } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { askCard } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { browserBridge } from "../../../src/adapters/remote/bridge/browser-bridge.ts";
import { createRecording, updateRecording } from "../../../src/adapters/remote/recording/recordings.ts";
import { parameters, project, requestSchema, samples, type QueryRequest } from "../../../src/adapters/remote/queries/contract.ts";
import { list, options } from "../../../src/adapters/remote/queries/http.ts";
import { changeGrant, definition, saveQueries } from "../../../src/adapters/remote/queries/store.ts";
import { sharedQuery } from "../../../src/adapters/remote/queries/tools/index.ts";

const clean: (()=>unknown)[] = [];
afterEach(async () => { vi.restoreAllMocks(); while (clean.length) await clean.pop()!(); });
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

async function setup(audience: "group"|"private" = "group", limit = 10, custom?: {app:Awaited<ReturnType<typeof testApp>>; spec:QueryRequest; identity:typeof identity}) {
  const app = custom?.app ?? await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  clean.push(()=>app.db.close());
  await createUser(app, { id:userId, name:"小林" });
  await linkIdentity(app,userId,"lark","ou_member");
  const spaceId = personalSpaceId(userId);
  await createThread(app, {userId, spaceId, channel:"lark", key:chat+"#old", settings:{group:true}});
  const [id] = await saveQueries(app,"owner",[{name:"订单状态",request:custom?.spec ?? request,identity:custom?.identity ?? identity,fields}],
    {members:[userId],chat,mode:custom ? "confirm":"auto",days:1,limit,audience});
  const incoming = await receive(app,{userId, spaceId, channel:"lark",chatId:chat,isGroup:true, topicId:"topic", answer:true,
    externalMessageId:"om_request",larkSenderId:"ou_member",text:"查订单 42",mergeMs:0});
  const runId = incoming.runId!;
  await run(app.db,"update runs set status='running' where id=?",runId);
  const prep = await prepareRun(app, { actor:{role:"assistant"}, runId, spaceId:(await getRun(app,runId)).spaceId!, userId,profileId:"codex",lark:{chats:[chat]} });
  clean.push(()=>revokeToolToken(prep.token));
  const ctx = (await toolContextForToken(app,prep.token))!;
  const bridge = browserBridge(app, "owner");
  bridge.hello({browserId,version:"1",sites:["shop.example.test"],capabilities:["bridge-v1:tabs","bridge-v1:fetch","bridge-v1:login-state"],name:"Chrome"});
  const state = { label:"reader", afterFetch:async ()=>{} };
  const send = vi.spyOn(bridge,"send").mockImplementation(async (_ctx,_browser,kind) => {
    if (kind==="tabs") return {ok:true,result:{tabs:[{url:origin+"/view",active:true,tabId:9,title:"shop"}]}};
    if (kind==="login-state") return {ok:true,result:{profiles:[{id:identity.profile,name:identity.name,sites:[origin],identity:probe,updatedAt:1,active:true}],
      identity:{label:state.label},cookies:[],localStorage:[],sessionStorage:[]}};
    await state.afterFetch();
    return {ok:true,result:{status:200,contentType:"application/json",text:JSON.stringify(body)}};
  });
  const grantId = (await definition(app,id)).grants[0].id;
  return {app,id,ctx,send,state,grantId};
}

it("exposes a narrow tool to a real group turn, with no endpoint, profile or unselected data in the member response", async () => {
  const defaults = newShare();
  expect(defaults.mode).toBe("confirm");
  const {app,ctx,id,send} = await setup(defaults.audience,1);
  expect(ctx.tools?.has("shared_query")).toBe(true);
  expect(ctx.tools?.has("browser_fetch")).toBe(false);
  expect(JSON.stringify(await list(app,userId))).not.toContain(origin);
  const listing = await callTool(ctx,"shared_query",{});
  expect(listing.text).toContain(id);
  expect(listing.text).not.toContain("north");
  const answer = await callTool(ctx,"shared_query",{id,input});
  expect(answer.text).toContain("ready");
  expect(await one(app.db,"select id from notifications where user_id=?",userId)).toBeUndefined();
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
  expect((await one<{body:string}>(app.db,"select body from notifications where user_id=?",userId))?.body).toContain("ready");
});

it("discards a pending private result when the owner switches to analysis in the group", async () => {
  const {app,id,ctx,state,grantId} = await setup("private");
  const {since} = (await definition(app,id)).grants[0];
  state.afterFetch = () => changeGrant(app,"owner",id,{action:"audience",grantId,since,audience:"group"});
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow(/授权/);
  expect((await definition(app,id)).grants[0].audience).toBe("group");
  expect(await one(app.db,"select id from notifications where user_id=?",userId)).toBeUndefined();
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow(/授权/);
});

it("rechecks the login and grants before returning, including revocation during a request", async () => {
  const {app,id,ctx,state,grantId,send} = await setup();
  state.label = "other";
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow(/登录/);
  expect(send.mock.calls.some(c=>c[2]==="fetch")).toBe(false);
  state.label = "reader";
  state.afterFetch = ()=>changeGrant(app,"owner",id,{action:"pause",grantId});
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow();
  await expect(()=>changeGrant(app,userId,id,{action:"resume",grantId})).rejects.toThrow();
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow();
});

it("drops results on a profile change and never queries using a masked identity or another sender", async () => {
  const {app,id,ctx,state,send} = await setup();
  state.label = "[REDACTED]";
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow(/登录/);
  expect(send.mock.calls.some(c=>c[2]==="fetch")).toBe(false);
  state.label = "reader";
  state.afterFetch = async ()=>{ state.label = "other"; };
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow(/登录/);
  expect(send.mock.calls.filter(c=>c[2]==="fetch")).toHaveLength(1);
  await createUser(app, { id:"other", name:"小李" });
  await linkIdentity(app,"other","lark","ou_member");
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow(/授权/);
  expect(send.mock.calls.filter(c=>c[2]==="fetch")).toHaveLength(1);
});

it.each([true, false])("handles a shared read from its card using the callback value alone, approved=%s", async approved => {
  const {app,id,ctx,send} = await setup();
  app.config.credentials.lending = "confirm";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  expect(JSON.parse(await sharedQuery(ctx))[0].mode).toBe("confirm");
  const result = sharedQuery(ctx,id,input).catch(e => e.message);
  const ask = (await until(() => one<{id:string}>(app.db,"select id from asks where user_id='owner' and status='pending'")))!;
  const face = async () => JSON.stringify(await askCard(app, await getAsk(app, ask.id)));
  for (const s of ["要放行这次共享查询吗", "订单状态", "小林", "GET", "shop.example.test/orders", "order = 42", "前有效", "全局凭据出借", "允许在原群回答"])
    expect(await face()).toContain(s);
  expect(await face()).not.toContain("north");
  const message = "om_approval";
  await recordInteraction(app, {purpose:"ask", payload:{askId:ask.id}, messageId:message, chatId:null, conversationId:null,runId:null,allowed:["ou_owner"]});
  const click = (action:string, name?:string) => handleCardAction(app, { operator:{open_id:"ou_owner"}, context:{open_message_id:message},
    action:{name, value:{action}} });
  await expect(answerAsk(app,ask.id,{approved:true,by:userId})).rejects.toThrow();
  await click("approve","reject");
  await click("unknown");
  expect((await getAsk(app,ask.id)).status).toBe("pending");
  expect(send).not.toHaveBeenCalled();
  await click(approved ? "approve" : "reject", approved ? undefined : "btn_1");
  expect(await result).toContain(approved ? "sent" : "拒绝");
  expect(await face()).toContain(approved ? "已批准" : "已拒绝");
  expect(await face()).not.toContain("callback");
  await click("approve");
  expect((await getAsk(app,ask.id)).approved).toBe(approved);
  expect(send.mock.calls.filter(c => c[2] === "fetch")).toHaveLength(approved ? 1 : 0);
});

it.each(["approve", "reject", "revoke", "token"] as const)("uses the holder's answer during card delivery and rechecks the grant before querying (%s)", async action => {
  const {app,id,ctx,send,grantId} = await setup();
  app.config.credentials.lending = "confirm";
  const emit = app.emit.bind(app);
  const answered: string[] = [];
  vi.spyOn(app, "emit").mockImplementation(async event => {
    if (event.type === "ask" && event.status === "pending") {
      // Deliver a real answer before createAsk has returned its id to the query.
      const ask = await getAsk(app, event.id);
      expect(ask).toMatchObject({ handler: "queries-once", userId: "owner" });
      expect(send).not.toHaveBeenCalled();
      const answer = await answerAsk(app, ask.id, { by: "owner", approved: action !== "reject" });
      answered.push(answer.id);
      if (action === "token") await revokeToolToken(ctx.token!);
      if (action === "revoke") await changeGrant(app, "owner", id, {action:"revoke",grantId});
    }
    await emit(event);
  });
  const result = sharedQuery(ctx, id, input);
  if (action === "approve") {
    await expect(result).resolves.toContain("sent");
    expect(send.mock.calls.map(c => c[2])).toEqual(["tabs", "login-state", "fetch", "login-state"]);
  } else {
    await expect(result).rejects.toThrow(action === "reject" ? /拒绝/ : /授权/);
    expect(send).not.toHaveBeenCalled();
  }
  expect(answered).toHaveLength(1);
  expect(await getAsk(app, answered[0]!)).toMatchObject({ status: "answered", answeredBy: "owner", approved: action !== "reject" });
  const events = await all<{action:string}>(app.db, "select action from audit_events where actor=? and target=? and action like 'queries.%' order by action", userId, id);
  expect(events.map(e => e.action)).toEqual([action === "approve" ? "queries.done" : "queries.failed", "queries.start"]);
});

it("expires a pending single-use grant without making a request", async () => {
  const {app,id,ctx,send} = await setup();
  app.config.credentials.lending = "confirm";
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date"]});
  try {
    const result = sharedQuery(ctx,id,input).catch(e => e.message);
    const ask = (await until(() => one<{id:string}>(app.db,"select id from asks where user_id='owner' and status='pending'")))!;
    await vi.advanceTimersByTimeAsync(75001);
    expect(await result).toContain("超时");
    await expect(answerAsk(app,ask.id,{approved:true,by:"owner"})).rejects.toThrow();
    expect(JSON.stringify(await askCard(app,await getAsk(app,ask.id)))).toContain("已过期");
    expect(send).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("requires the holder's explicit approval when global lending is set to confirm", async () => {
  const {app,id,ctx,send} = await setup();
  app.config.credentials.lending = "confirm";
  const result = sharedQuery(ctx,id,input);
  expect(send).not.toHaveBeenCalled();
  const ask = (await until(() => one<{id:string}>(app.db,"select id from asks where user_id='owner' and status='pending'")))!;
  await answerAsk(app,ask.id,{approved:true,by:"owner"});
  expect(await result).toContain("sent");
  app.config.credentials.lending = "off";
  await expect(sharedQuery(ctx,id,input)).rejects.toThrow();
});

it("only extracts the holder's successful read requests without response or sensitive parameters", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  clean.push(()=>app.db.close());
  const dir = join(app.home,"recording");
  mkdirSync(join(dir,"evidence"),{recursive:true});
  writeFileSync(join(dir,"evidence/network.jsonl"),["/orders?id=1","/token?token=secret","/write","/error"].map((path,i)=>
    JSON.stringify({url:origin+path,method:i===2?"POST":"GET",status:i===3?403:200,body:"private"})).join("\n"));
  await createRecording(app,{id:"rec",userId:"owner",goal:"订单",kind:"browser",target:"shop",dir,conversationId:null});
  await updateRecording(app,"rec",{status:"done"});
  expect(await options(app,"owner","rec")).toEqual([{origin,path:"/orders",params:[{name:"id",mode:"fixed",value:"1"}],step:null}]);
  await expect(()=>options(app,userId,"rec")).rejects.toThrow();
});

it("limits a long list before field selection, never falls back on a malformed discriminator", async () => {
  const { filtered } = await import("../../../src/adapters/remote/queries/contract.ts");
  const filter = { array:"items", key:"id", equals:"123" };
  const rows = Array.from({length:190}, (_,id)=>({id,status:String(id)}));
  expect(project(filtered({items:rows},filter), fields)).toEqual({"items[].status":["123"]});
  expect(project(filtered({items:[]},filter), fields)).toEqual({"items[].status":[]});
  expect(()=>filtered({items:[...rows,{}]},filter)).toThrow();
  expect(()=>filtered({items:null},filter)).toThrow();
  expect(requestSchema.safeParse({...request,filter:{...filter,key:"password"}}).success).toBe(false);
  for (const patch of [{profile:"../demo"},{probe:"//example.test"},{probe:"/me?name=abc"},{field:"bad"}]) {
    expect(requestSchema.safeParse({...request,managed:{profile:"demo",probe:"/me",field:"$.id",...patch}}).success).toBe(false);
  }
});

it.runIf(process.platform==="linux")("runs on the holder's managed profile only after approval, rechecking the account before private delivery", async () => {
  const app = await testApp();
  const { readEndpoint } = await import("../../../src/adapters/remote/queries/browser.ts");
  const profiles = await import("../../../src/adapters/remote/profiles.ts");
  const tabs = await import("../../../src/adapters/remote/queries/tab.ts");
  const root = profiles.profilesRoot(app, "owner");
  const dir = join(root,"work");
  mkdirSync(dir,{recursive:true});
  mkdirSync(join(root,"@someone"));
  mkdirSync(join(root,"temporary"));
  profiles.markNew(join(root,"temporary"),1);
  expect((await list(app,"owner")).profiles).toEqual(["work"]);
  expect(await list(app,userId)).not.toHaveProperty("profiles");
  vi.spyOn(profiles,"alivePort").mockResolvedValue(6543);
  const managed = { profile:"work", probe:"/who", field:"$.id" };
  const spec = { ...request, browserId:"managed:work", managed, filter:{ array:"items", key:"type", equals:"delivery" } };
  const read = vi.fn(async (url:string, check:()=>void) => {
    check();
    return url.endsWith("/who") ? {id:"reader"} : {items:[{type:"other",status:"hidden"},{type:"delivery",status:"dispatched"}]};
  });
  const close = vi.fn(async()=>{});
  const tab = vi.spyOn(tabs,"queryTab").mockResolvedValue({read,close});
  const { readManaged } = await import("../../../src/adapters/remote/queries/managed.ts");
  const trial = await readManaged(app,spec,managed,parameters(spec,input),()=>{});
  expect(tab).toHaveBeenCalledWith(expect.stringMatching(/work$/),6543);
  expect(trial.identity.label).toBe("reader");
  const { ctx, id } = await setup("private",10,{app,spec,identity:trial.identity});
  read.mockClear();
  const answer = sharedQuery(ctx,id,input);
  expect(read).not.toHaveBeenCalled();
  const ask = (await until(() => one<{id:string}>(app.db,"select id from asks where user_id='owner' and status='pending'")))!;
  await answerAsk(app,ask.id,{approved:true,by:"owner"});
  expect(await answer).not.toContain("dispatched");
  expect(read.mock.calls.map(c=>c[0])).toEqual([origin+"/who",origin+"/orders?order=42&region=north",origin+"/who"]);
  expect((await one<{body:string}>(app.db,"select body from notifications where user_id=?",userId))?.body).toBe('{"items[].status":["dispatched"]}');
  read.mockResolvedValueOnce({id:"other"});
  await expect(readEndpoint(ctx,spec,input,()=>{},trial.identity)).rejects.toThrow(/登录/);
  expect(read).toHaveBeenCalledTimes(4);
  read.mockResolvedValueOnce({id:"reader"}).mockResolvedValueOnce({items:[]}).mockResolvedValueOnce({id:"other"});
  await expect(readEndpoint(ctx,spec,input,()=>{},trial.identity)).rejects.toThrow(/登录/);
  expect(close).toHaveBeenCalledTimes(4);
  profiles.markNew(dir,1);
  await expect(readEndpoint(ctx,spec,input,()=>{},trial.identity)).rejects.toThrow(/登录/);
  expect(tab).toHaveBeenCalledTimes(4);
});
