import { seqEvery, seqMap } from "../../../src/core/seq.ts";
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { stagePlugin } from "./flow-plugin-fixture.ts";
import { forgetPlugin, loadPlugins, trustPlugin } from "../../../src/kernel/modules/plugins/registry.ts";
import { createRun, registerHandler, getRun, startWorker, stopWorker, updateQueuedRun } from "../../../src/kernel/agent/run/runs.ts";
import { itemProgress } from "../../../src/loops/chat/progress.ts";
import { one, run, dbTurn } from "../../../src/core/db.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { flowView, startFlow, stopFlow } from "../../../src/loops/flows/engine.ts";
import { upsertItem } from "../../../src/context/items/store.ts";

const app = await testApp();
const modes = ["isolated", "inprocess"] as const;
const root = join(app.home, "plugins");
const cases: {item:string; id:string; file:string}[] = [];
beforeAll(async () => {
  for (const mode of modes) {
    const dir = join(root, mode);
    mkdirSync(dir, {recursive:true});
    writeFileSync(join(dir,"plugin.yaml"), JSON.stringify({id:mode, name:mode, permissions:{flow:{run:true,signal:true,gate:true}}}));
    writeFileSync(join(dir,"server.mjs"), stagePlugin);
  }
  await loadPlugins(app, [{dir:root,source:"data"}]);
  for (const mode of modes) {
    const data = join(app.home,"plugin-data",mode);
    mkdirSync(data,{recursive:true});
    if (mode === "inprocess") vi.stubEnv("OMEM_PLUGIN_DATA",data);
    await trustPlugin(app,mode,mode);
    const flow = JSON.stringify({id:mode,name:mode,stages:[{id:"job",name:"作业",by:{runner:mode+":job"}}]});
    await expect(() => saveFlow(app,flow,"member")).rejects.toThrow("本人确认");
    await saveFlow(app,flow,"owner",true);
    const item = await upsertItem(app,undefined,{title:"恢复作业",spaceId:"personal"},"user");
    const view = await dbTurn(() => startFlow(app,item.id,mode,{actor:"owner"}));
    const id = view.stages[0].by!, file = join(data,id);
    // Crash snapshot: the external write happened, the running row has no receipt yet.
    writeFileSync(file,id);
    utimesSync(file,1,1);
    await run(app.db,"update runs set status='running',started_at=CURRENT_TIMESTAMP where id=?",id);
    cases.push({item:item.id,id,file});
  }
  await startWorker(app);
});
afterAll(async () => {
  stopWorker();
  for (const mode of modes) forgetPlugin(mode);
  await app.events.emit("close");
  vi.unstubAllEnvs();
});

it("宿主恢复两种插件中断的运行，使用原键排队续查并只写一次文件", async () => {
  for (const {item,id,file} of cases) {
    await vi.waitFor(async () => expect(await getRun(app,id)).toMatchObject({status:"queued",input:{restarted:expect.anything()},
      output:{runnerResult:{ref:id,status:"running"}}}),{timeout:5000});
    expect((await one<{at:string}>(app.db,"select not_before at from runs where id=?",id))?.at).toBeTruthy();
    expect(await updateQueuedRun(app,id,{notBefore:new Date().toISOString()})).toBe(true);
    await vi.waitFor(async () => expect((await getRun(app,id)).status).toBe("done"),{timeout:5000});
    expect(statSync(file).mtimeMs).toBe(1000);
    expect((await flowView(app,item)).stages[0]).toMatchObject({by:id,state:"done",evidence:[id],pluginEvidence:[{text:"标记"}]});
    expect((await itemProgress(app,item,{user:"owner"})).find(v => v.kind === "flow")?.tasks[0].attempts.some(a => a.runId === id)).toBe(true);
  }
});
it.each(modes)("等待续查时停止会取消已保存的外部作业 %s", async mode => {
  const item = await upsertItem(app,undefined,{title:"等待续查的作业",spaceId:"personal"},"user");
  const view = await dbTurn(() => startFlow(app,item.id,mode,{actor:"owner"}));
  const id = view.stages[0].by!;
  await vi.waitFor(async () => expect(await getRun(app,id)).toMatchObject({status:"queued",output:{runnerResult:{ref:id,status:"running"}}}));
  await stopFlow(app,item.id, "owner");
  expect((await getRun(app,id)).status).toBe("cancelled");
  expect(readFileSync(join(app.home,"plugin-data",mode,id+".cancel"),"utf8")).toBe("cancel");
});

it.each(modes)("后台槽全满时独立巡检仍会取消到期作业 %s", async mode => {
  const flow = {id:"limited",name:"限时作业",stages:[{id:"job",name:"作业",by:{runner:mode+":job"},budget:{minutes:0.05}}]};
  await saveFlow(app,JSON.stringify(flow),"owner",true);
  const item = await upsertItem(app,undefined,{title:"等待到期",spaceId:"personal"},"user");
  const view = await dbTurn(() => startFlow(app,item.id,flow.id,{actor:"owner"}));
  const id = view.stages[0].by!;
  await vi.waitFor(async () => expect(await getRun(app,id)).toMatchObject({status:"queued",output:{runnerResult:{ref:id,status:"running"}}}));
  let release!: () => void;
  const gate = { promise: new Promise<void>(r => { release = r; }), resolve: () => release() };
  registerHandler("brief", () => gate.promise);
  const blockers = await seqMap(Array.from({length:app.config.concurrency}), () => createRun(app,{userId:"owner",kind:"brief",title:"占用后台槽"}));
  try {
    const expectBusy = async () => expect(await seqEvery(blockers, async b => (await getRun(app,b.id)).status === "running")).toBe(true);
    await vi.waitFor(expectBusy);
    await vi.waitFor(async () => expect((await flowView(app,item.id)).stages[0]).toMatchObject({state:"blocked",waitingOn:"owner"}),{timeout:6000});
    await expectBusy();
    expect(await getRun(app,id)).toMatchObject({status:"failed",error:"已到阶段时限"});
    expect(readFileSync(join(app.home,"plugin-data",mode,id+".cancel"),"utf8")).toBe("cancel");
  } finally { gate.resolve(); }
}, 10000);

it("处理器到期与同时运行的巡检共用一次外部取消", async () => {
  const flow = {id:"concurrent",name:"取消慢作业",stages:[{id:"job",name:"作业",by:{runner:"inprocess:job"},budget:{minutes:0.04}}]};
  await saveFlow(app,JSON.stringify(flow),"owner",true);
  const item = await upsertItem(app,undefined,{title:"取消慢作业",spaceId:"personal"},"user");
  const view = await dbTurn(() => startFlow(app,item.id,flow.id,{actor:"owner"}));
  const id = view.stages[0].by!, path = join(app.home,"plugin-data","inprocess",id);
  await vi.waitFor(async () => expect(await getRun(app,id)).toMatchObject({status:"queued",output:{runnerResult:{ref:id,status:"running"}}}));
  writeFileSync(path+".slow","");
  expect(await updateQueuedRun(app,id,{notBefore:new Date().toISOString()})).toBe(true);
  await vi.waitFor(async () => expect((await getRun(app,id)).status).toBe("running"));
  await vi.waitFor(async () => expect((await flowView(app,item.id)).stages[0].state).toBe("blocked"),{timeout:6500});
  await vi.waitFor(async () => expect(await getRun(app,id)).toMatchObject({status:"failed",error:"已到阶段时限"}));
  expect(readFileSync(path+".cancel","utf8")).toBe("cancel");
}, 10000);
