import { it, expect } from "vitest";
import { testApp } from "../../helpers.ts";
import { createApiToken, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { startWorker, stopWorker, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { browserBridge } from "../../../src/adapters/remote/bridge/browser-bridge.ts";

it("keeps the real trial behind owner routes and binds a single-use proof to the inspected request", async () => {
  const app = await testApp();
  const auth = app.config.token = "test-owner";
  const user = await createUser(app, { name: "小林", id: "sam" });
  const member = await createApiToken(app, user.id);
  const server = await startServer(app, { port: 0, quiet: true });
  const request = (path: string, body?: object, token = auth) =>
    fetch(app.baseUrl + "/api/queries/" + path, { method: body ? "POST" : "GET", headers: {
      authorization: "Bearer " + token, ...(body && { "content-type": "application/json" }),
    }, body: body && JSON.stringify(body) });
  const bridge = browserBridge(app, "owner");
  const origin = "https://shop.example.test", browserId = "test-browser";
  const args = { request: { origin, browserId, path: "/order", params: [{name:"id",mode:"integer"}] }, input: {id:"3245678"} };
  try {
    await startWorker(app);
    bridge.hello({ browserId, version: "1", sites: ["shop.example.test"], capabilities: ["bridge-v1:tabs","bridge-v1:fetch","bridge-v1:login-state"], name: "Chrome" });
    expect((await request("preview", args, member)).status).toBe(403);
    expect((await request("preview", {...args, input:{id:"1",extra:"2"}})).status).toBe(400);
    async function trialFor(path: string) {
      const response = request("preview", { ...args, request: { ...args.request, path } });
      let runId = "";
      for (const kind of ["tabs", "login-state", "fetch", "login-state"]) {
        const { tasks } = await bridge.poll(browserId, true, AbortSignal.timeout(8000));
        const task = tasks[0];
        expect(task?.kind).toBe(kind);
        runId = task.runId;
        if (kind === "fetch" && task.kind === "fetch") expect(task.args).toEqual({ origin, path, method: "GET", query: args.input });
        await bridge.result(task.taskId, { ok: true, result: kind === "tabs"
          ? { tabs:[{url:origin+"/order-page",active:true,tabId:9,title:"订单"}] }
          : kind === "fetch" ? {status:200,contentType:"application/json",text:JSON.stringify({state:"test-result",password:"private"})}
          : {profiles:[{id:"work",name:"工作",sites:[origin],identity:{url:origin+"/me",path:"$.name"},updatedAt:1,active:true}],
            identity:{label:"reader"},cookies:[],localStorage:[],sessionStorage:[]} });
      }
      const result = await response;
      const trial = await result.json();
      expect(result.status).toBe(200);
      expect(trial.fields).toEqual([{path:"state",type:"string",value:"test-result"}]);
      expect(JSON.stringify(await getRun(app,runId))).not.toMatch(/3245678|private|test-result/);
      return trial;
    }
    const trial = await trialFor("/order");
    const selection = { token:trial.token, name:"订单状态", fields:["state"] };
    const second = { ...selection, name:"物流记录", token:(await trialFor("/history")).token };
    const chat = "oc_demo";
    await createThread(app, {userId:user.id,spaceId:personalSpaceId(user.id),channel:"lark",key:chat,settings:{group:true}});
    const grant = { members:[user.id], chat, mode:"confirm", audience:"private", days:1, limit:5 };
    const save = { selections: [selection, second], grant };
    expect((await request("create", {selections:[selection,selection]})).status).toBe(400);
    expect((await request("create", save, member)).status).toBe(403);
    expect((await request("create", {selections:[selection, {...second,fields:["password"]}]})).status).toBe(400);
    expect((await request("create", {...save, grant:{...grant,chat:"oc_missing"}})).status).toBe(400);
    expect((await (await request("list")).json()).queries).toHaveLength(0);
    const saved = await request("create", save);
    expect(saved.status).toBe(200);
    const {ids} = await saved.json();
    expect(ids).toHaveLength(2);
    expect((await request("create", save)).status).toBe(409);
    const theirs = await (await request("list", undefined, member)).json();
    expect(theirs.available).toHaveLength(2);
    expect(JSON.stringify(theirs)).not.toMatch(/reader|shop.example|3245678/);
    const mine = await (await request("list")).json();
    const order = mine.queries.find((q:{id:string})=>q.id===ids[0]);
    expect(order.request).toEqual(args.request);
    expect(order.grants).toHaveLength(1);
    const original = order.grants[0];
    const direct = {action:"mode", grantId:original.id, since:original.since, mode:"auto"};
    const endpoint = ids[0]+"/grants";
    app.config.credentials.lending = "confirm";
    expect((await request(endpoint,direct)).status).toBe(403);
    app.config.credentials.lending = "auto";
    expect((await request(endpoint,direct,member)).status).toBe(403);
    expect((await request(endpoint,direct)).status).toBe(200);
    const current = (await (await request("list")).json()).queries.find((q:{id:string})=>q.id===ids[0]).grants[0];
    expect(current).toEqual({...original, mode:"auto", since:expect.any(Number)});
    expect(current.since).toBeGreaterThan(original.since);
    expect((await request(endpoint,direct)).status).toBe(409);
    const analyze = {action:"audience", grantId:original.id, since:current.since, audience:"group"};
    expect((await request(endpoint,analyze,member)).status).toBe(403);
    expect((await request(endpoint,{...analyze, audience:"other"})).status).toBe(400);
    expect((await request(endpoint,analyze)).status).toBe(200);
    expect((await request(endpoint,analyze)).status).toBe(409);
    const changed = (await (await request("list")).json()).queries.find((q:{id:string})=>q.id===ids[0]).grants[0];
    expect(changed).toEqual({...current, audience:"group", since:expect.any(Number)});
    expect(changed.since).toBeGreaterThan(current.since);
    expect((await request(endpoint,{...direct, since:current.since, mode:"confirm"})).status).toBe(409);
    expect((await request(endpoint,{...direct, since:changed.since, mode:"confirm"})).status).toBe(200);
    const change = {action:"revoke",grantId:original.id};
    expect((await request(ids[0]+"/grants",change,member)).status).toBe(403);
    expect((await request(ids[0]+"/grants",change)).status).toBe(200);
    expect((await (await request("list", undefined, member)).json()).available).toMatchObject([{id:ids[1]}]);
  } finally {
    stopWorker();
    await server.close();
    app.db.close();
  }
}, 45000);
