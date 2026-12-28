import { expect, it } from "vitest";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { callTool, contextToolNames, type ToolContext } from "../../../../src/agents/tools.ts";
import { saveSkill, setSkillStatus } from "../../../../src/kernel/agent/prompt/specs.ts";
import { run } from "../../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { browserBridge, type BrowserTask } from "../../../../src/adapters/remote/bridge/browser-bridge.ts";
import { judgeBrowser, judgeSchema } from "../../../../src/adapters/remote/bridge/browser-bridge-gate.ts";
import { replayArguments } from "../../../../src/adapters/remote/browser/browser-replay.ts";
import { BROWSER_STEPS_FILE } from "../../../../src/adapters/remote/browser/browser-steps.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { replayFixture } from "./browser-replay-fixtures.ts";

async function fixture() {
  const f=await replayFixture();
  const skill='save-order';
  await saveSkill(f.app,{name:skill,description:'保存订单',body:'输入订单号并保存',files:{[BROWSER_STEPS_FILE]:JSON.stringify(f.data)}});
  await run(f.app.db,"insert into runs(id,kind,status,title,input,created_at) values('turn','ask','running','','{}',?)",new Date().toISOString());
  const ctx:ToolContext={app:f.app,runId:'turn',actor:'agent',role:'assistant',userId:'owner',tools:null,spaces:null,spaceId:'personal',browser:{id:'desk',tabId:7,url:`https://${f.site}/orders`,title:'订单'}};
  const bridge=browserBridge(f.app, "owner");
  const info={browserId:'desk',name:'浏览器',version:'1',sites:[f.site],capabilities:['tabs','act','replay'].map(k=>'bridge-v1:'+k)};
  bridge.hello(info);
  const successful=(id:string)=>({id,ok:true,actionDone:true});
  const progress={stoppedAt:'save',steps:[successful('edit')],text:'订单待保存'};
  async function start(args:Record<string,unknown>={}, tool='browser_replay') {
    const result=callTool(ctx,tool,tool==='browser_replay'?{skill,...{inputs:{order:'9234'},...args}}:args);
    const discovery=(await bridge.poll('desk',false)).tasks[0]!;
    expect(discovery.kind).toBe('tabs');
    await bridge.result(discovery.taskId,{ok:true,result:{tabs:[{tabId:7,title:'订单',url:`https://${f.site}/orders`,active:true},{tabId:8,title:'另页',url:`https://${f.site}/orders`,active:false}]}});
    const task=(await bridge.poll('desk',false)).tasks[0]! as BrowserTask;
    return {task,result};
  }
  const judge=(task:BrowserTask,changes:Record<string,unknown>={})=>judgeBrowser(f.app, "owner", judgeSchema.parse({browserId:'desk',taskId:task.taskId,runId:'turn',method:'POST',url:`https://${f.site}/orders/9234/save`,presence:false,progress,...changes}));
  return {...f,skill,ctx,bridge,info,start,judge,progress,successful};
}
it("回放通过工具发独立任务，替换输入，完整交回每步结果", async () => {
  const f=await fixture();
  const {task,result}=await f.start();
  expect(task).toMatchObject({kind:'replay',skill:f.skill,runId:'turn',tabId:7,args:{origin:`https://${f.site}`,site:f.site,from:'edit',startStep:1,totalSteps:2,steps:[{id:'edit',value:'9234'},{id:'save'}]}});
  expect(task.args.skill).toBeUndefined();
  await f.bridge.result(task.taskId,{ok:true,result:{steps:[f.successful('edit'),{...f.successful('save'),data:{status:201}}]}});
  const value=JSON.parse((await result).text.split('\n').at(-1)!);
  expect(value).toMatchObject({ok:true,result:{skill:f.skill,steps:[{id:'edit',actionDone:true},{id:'save',data:{status:201}}]}});
});
it("缺输入、未知输入、无效 from 或非固定技能在派任务前返回可操作错误", async () => {
  const f=await fixture();
  for(const [args,error] of [
    [{inputs:{}},'请提供输入 order'],
    [{inputs:{order:'9234',wrong:'1'}},'技能没有输入 wrong'],
    [{from:'no-step'},'from 请填步骤 id'],
  ] as const) {
    const r=await callTool(f.ctx,'browser_replay',Object.assign({skill:f.skill,inputs:{order:'9234'}},args));
    expect(r.isError).toBe(true); expect(r.text).toContain(error);
  }
  await saveSkill(f.app,{name:'markdown-only',description:'分析',body:'自己判断内容'});
  expect((await callTool(f.ctx,'browser_replay',{skill:'markdown-only',inputs:{}})).text).toContain('browser_act');
  setSkillStatus(f.app,f.skill,'draft');
  expect((await callTool(f.ctx,'browser_replay',{skill:f.skill,inputs:{order:'1'}})).text).toContain('先启用');
});
it("输入支持数值与布尔，示例不作默认值，可选缺值替换为空串", async () => {
  const f=await fixture();
  const data={...f.data,inputs:[...f.data.inputs,{name:'note',label:'备注',required:false},{name:'flag',label:'开关'}],
    steps:[{...f.data.steps[0]!,value:'{{order}}:{{note}}:{{flag}}'}]};
  expect(replayArguments(data,{order:1234,flag:false}).steps[0]!.value).toBe('1234::false');
  expect(()=>replayArguments(f.data,{})).toThrow('请提供输入');
});
it("from 从指定 id 开始，tab/browser 使用调用参数，定位和预期也替换输入", async () => {
  const f=await fixture();
  const {task,result}=await f.start({from:'save',tab:8,browser:'desk'});
  expect(task).toMatchObject({kind:'replay',tabId:8,args:{from:'save',startStep:2,totalSteps:2,steps:[{id:'save'}]}});
  await f.bridge.result(task.taskId,{ok:false,error:'预期未满足',result:{steps:[{id:'save',ok:false,actionDone:true}],stoppedAt:'save',reason:'expectation',text:'保存请求已成功，页面没有成功提示'}});
  const value=JSON.parse((await result).text.split('\n').at(-1)!);
  expect(value.result).toMatchObject({stoppedAt:'save',stepNumber:2,step:{id:'save',action:'click'},hint:expect.stringContaining('避免重复提交')});
  const templated={...f.data,steps:[{...f.data.steps[0]!,locator:{name:'订单 {{order}}'},expect:{urlPattern:'^https://example.test/{{order}}$'}}]};
  const parsed=replayArguments(templated,{order:'8812'});
  expect(parsed.steps[0]).toMatchObject({locator:{name:'订单 8812'},expect:{urlPattern:'^https://example.test/8812$'}});
});
it.each(['missing','ambiguous','expectation','page_error','login','timeout'])("%s 停下带当前步骤、页面文字、候选、截图及接手提示", async reason => {
  const f=await fixture(); const {task,result}=await f.start();
  const candidates=reason==='ambiguous'?[{locator:{role:'button',name:'保存',css:'#save-primary'},description:'主表单'}]:undefined;
  await f.bridge.result(task.taskId,{ok:false,error:'在保存处停下',result:{...f.progress,reason,candidates,screenshot:'AAAA'}});
  const output=await result;
  expect(output.image).toMatchObject({data:'AAAA',mimeType:'image/png'});
  const value=JSON.parse(output.text.split('\n').at(-1)!);
  expect(value).toMatchObject({ok:false,result:{stoppedAt:'save',reason,stepNumber:2,step:{id:'save',action:'click'},text:'订单待保存',hint:expect.stringContaining('browser_act')}});
  expect(value.result.step.value).toBeUndefined();
  if(candidates) expect(value.result.candidates).toEqual(candidates);
});
it("确认的规则只在该技能的回放命中，临场操作、别的技能和谎报名字不命中", async () => {
  const f=await fixture(); await answerAsk(f.app,(await listAsks(f.app,{status:'pending'}))[0]!.id,{by:'owner',choice:0});
  const replay=await f.start();
  expect(await f.judge(replay.task,{skill:'lie'})).toMatchObject({decision:'allow',reason:'rule'});
  expect(await judgeBrowser(f.app, "owner", judgeSchema.parse({browserId:'desk',runId:'turn',skill:f.skill,method:'POST',url:`https://${f.site}/orders/9234/save`,presence:false,progress:f.progress}))).toMatchObject({decision:'deny'});
  await f.bridge.result(replay.task.taskId,{ok:true,result:{steps:[f.successful('edit'),f.successful('save')]}}); await replay.result;
  const act=await f.start({steps:[{id:'save',action:'click',locator:{css:'#save'}}]},'browser_act');
  expect(await f.judge(act.task,{skill:f.skill})).toMatchObject({decision:'pending',reason:'default'});
  await act.result; await f.app.emit({type:'run',runId:'turn',status:'cancelled'});
  expect(await f.judge(replay.task,{skill:f.skill})).toMatchObject({decision:'deny'});
  const g=await fixture();
  await answerAsk(g.app,(await listAsks(g.app,{status:'pending'}))[0]!.id,{by:'owner',choice:0});
  await saveSkill(g.app,{name:'another-skill',description:'别的技能',body:'保存',files:{[BROWSER_STEPS_FILE]:JSON.stringify(g.data)}});
  const other=await g.start({skill:'another-skill'});
  expect(await g.judge(other.task,{skill:g.skill})).toMatchObject({decision:'pending'});
  await other.result; await g.app.emit({type:'run',runId:'turn',status:'cancelled'});
  expect(await judgeBrowser(g.app, "owner", judgeSchema.parse({browserId:'desk',skill:g.skill,method:'POST',url:`https://${g.site}/orders/8812/save`,presence:false}))).toMatchObject({decision:'pending'});
});
it("未批准的写请求暂停并保持任务，批准后 browser_wait 领取最终结果", async () => {
  const f=await fixture(); const {task,result}=await f.start();
  const held=await f.judge(task);
  expect(held).toMatchObject({decision:'pending',askId:expect.any(String)});
  expect(JSON.parse((await result).text.split('\n').at(-1)!)).toMatchObject({ok:false,askId:held.askId,taskId:task.taskId,result:{reason:'pending',stepNumber:2,step:{id:'save'},hint:expect.stringContaining('browser_wait')}});
  await answerAsk(f.app,held.askId!,{by:'owner',approved:true,choice:0});
  expect(await f.judge(task,{askId:held.askId})).toMatchObject({decision:'allow',reason:'approval'});
  await f.bridge.result(task.taskId,{ok:true,result:{steps:[f.successful('edit'),f.successful('save')]}});
  const waited=await callTool(f.ctx,'browser_wait',{taskId:task.taskId});
  expect(JSON.parse(waited.text.split('\n').at(-1)!)).toMatchObject({ok:true,result:{skill:f.skill,steps:[{id:'edit'},{id:'save'}]}});
});
it("扩展通过 HTTP 按回放协议领任务，伪造步骤结果被拒，可重新上交正确结果", async () => {
  const f=await fixture(); const server=await startServer(f.app,{port:0,quiet:true});
  const headers={authorization:'Bearer '+await createApiToken(f.app,'owner')};
  const post=(name:string,payload:object)=>server.inject({method:'POST',url:'/api/browser/bridge/'+name,headers,payload});
  try {
    const tool=callTool(f.ctx,'browser_replay',{skill:f.skill,inputs:{order:'8812'}});
    const first=(await server.inject({url:'/api/browser/bridge/poll?browser=desk&presence=0',headers})).json().tasks[0];
    await post('result',{taskId:first.taskId,ok:true,result:{tabs:[{tabId:7,title:'订单',url:`https://${f.site}/orders`,active:true}]}});
    const task=(await server.inject({url:'/api/browser/bridge/poll?browser=desk&presence=0',headers})).json().tasks[0];
    expect(task).toMatchObject({kind:'replay',skill:f.skill});
    for(const result of [
      {steps:[f.successful('save')]},
      {steps:[f.successful('edit')]},
      {steps:[{id:'edit',ok:true,actionDone:false},f.successful('save')]},
    ]) expect((await post('result',{taskId:task.taskId,ok:true,result})).statusCode).toBe(400);
    for (const result of [
      {...f.progress,stoppedAt:'unknown',reason:'missing'},
      {...f.progress,text:undefined,reason:'missing'},
      {...f.progress,reason:'ambiguous'},
      {...f.progress,steps:[],reason:'missing'},
      {...f.progress,steps:[f.successful('edit'),f.successful('save')],reason:'missing'},
    ]) expect((await post('result',{taskId:task.taskId,ok:false,result})).statusCode).toBe(400);
    expect((await post('judge',{browserId:'desk',taskId:task.taskId,skill:f.skill,presence:false,method:'POST',url:`https://${f.site}/orders/8812/save`})).statusCode).toBe(400);
    expect((await post('result',{taskId:task.taskId,ok:true,result:{steps:[f.successful('edit'),f.successful('save')]}})).statusCode).toBe(200);
    expect((await tool).isError).toBe(false);
  } finally {await server.close();}
});
it("回放保持所有步骤的结果，超大的提取字段单独截断", async () => {
  const f=await fixture(); const {task,result}=await f.start();
  await f.bridge.result(task.taskId,{ok:true,result:{steps:[{...f.successful('edit'),data:{text:'大'.repeat(200_000)}},f.successful('save')]}});
  const value=JSON.parse((await result).text.split('\n').at(-1)!);
  expect(value.result.steps).toHaveLength(2); expect(value.truncated).toContain('steps.data');
  expect(value.result.jsonPrefix).toBeUndefined();
});
it("仅本人的主助手可回放，旧扩展返回更新提示", async () => {
  const f=await fixture();
  expect(await contextToolNames(f.ctx)).toContain('browser_replay');
  const user=await createUser(f.app,{name:'成员'});
  expect((await callTool({...f.ctx,userId:user.id},'browser_replay',{skill:f.skill,inputs:{order:'1'}})).isError).toBe(true);
  f.bridge.hello({...f.info,capabilities:['bridge-v1:tabs']});
  const tool=callTool(f.ctx,'browser_replay',{skill:f.skill,inputs:{order:'1'}});
  const discovery=(await f.bridge.poll('desk',false)).tasks[0]!;
  await f.bridge.result(discovery.taskId,{ok:true,result:{tabs:[{tabId:7,title:'订单',url:`https://${f.site}/orders`,active:true}]}});
  expect((await tool).text).toContain('更新 Chrome 扩展');
});
