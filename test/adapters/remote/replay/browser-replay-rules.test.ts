import { expect, it } from "vitest";
import { answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { gateOperation } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { currentRules, decide, saveOperationRules } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { deleteSkill, deleteSkillFile, readSkillFile, saveSkill, saveSkillFile } from "../../../../src/kernel/agent/prompt/specs.ts";
import { operationRulesSchema } from "../../../../src/core/config.ts";
import { BROWSER_STEPS_FILE } from "../../../../src/adapters/remote/browser/browser-steps.ts";
import { replayFixture } from "./browser-replay-fixtures.ts";
import { startServer } from "../../../../src/app/http/server.ts";

async function fixture() {
  const f = await replayFixture();
  const name = 'save-order';
  const save = (data=f.data) => saveSkill(f.app,{name,description:'保存订单',body:'填写并保存',files:{[BROWSER_STEPS_FILE]:JSON.stringify(data)}});
  const ctx: ToolContext = {userId: "owner", app:f.app,runId:null,actor:'agent',role:'assistant',spaceId:'personal',spaces:null,tools:null};
  const gate = (skill?: string, path='/orders/1234/save', presence=false) => gateOperation(f.app,ctx,
    {kind:'http',source:'browser',method:'POST',url:`https://${f.site}${path}`},
    {browser:{browserId:'desk',present:presence,requestKey:Math.random().toString(),expiresAt:Date.now()+60_000,skill}});
  return {...f,name,save,ctx,gate};
}
it("保存技能先出确认，批准前保持通用审批，只有本人才可确认", async () => {
  const f=await fixture(); await f.save();
  const [ask]=await listAsks(f.app,{status:'pending'});
  expect(ask!.question).toContain('技能〈save-order〉');
  expect(ask!.ui!.view).toMatchObject([{type:'table',columns:['方法','主机','路径模式','说明'],rows:[['POST',f.site,'^/orders/[^/]+/save$','']]}]);
  expect(currentRules(f.app)).toEqual([]);
  expect(await f.gate(f.name)).toMatchObject({decision:'pending',reason:'default'});
  await expect(answerAsk(f.app,ask!.id,{by:'member',choice:0})).rejects.toThrow(/只有本人/);
  await answerAsk(f.app,ask!.id,{by:'owner',choice:0});
  expect(currentRules(f.app)).toMatchObject([{action:'allow',scope:{skill:f.name,members:['owner']},match:{kind:'http',source:'browser',methods:['POST'],host:f.site,pathRegex:'^/orders/[^/]+/save$'}}]);
  expect(await f.gate(f.name)).toMatchObject({decision:'allow',reason:'rule'});
  expect(await f.gate()).toMatchObject({decision:'pending',reason:'default'});
  expect(await f.gate('another-skill')).toMatchObject({decision:'pending',reason:'default'});
  expect(await f.gate(f.name,'/orders/1234/delete')).toMatchObject({decision:'pending'});
  expect(operationRulesSchema.parse(currentRules(f.app))[0]!.scope!.skill).toBe(f.name);
  expect(decide(f.app,{kind:'http',source:'executor',method:'POST',url:`https://${f.site}/orders/1234/save`},{member:'owner',skill:f.name}).rule).toBeUndefined();
});
it("暂不批准仍保存技能，同一清单的重复保存复用未回答卡片", async () => {
  const f=await fixture(); await f.save(); await f.save();
  expect(await listAsks(f.app,{status:'pending'})).toHaveLength(1);
  const [ask]=await listAsks(f.app,{status:'pending'});
  await answerAsk(f.app,ask!.id,{by:'owner',choice:1});
  expect(readSkillFile(f.app,f.name,BROWSER_STEPS_FILE)).toContain('订单号');
  expect(currentRules(f.app)).toEqual([]);
  expect(await f.gate(f.name)).toMatchObject({decision:'pending'});
});
it("批准后的同一接口不会重问，增加接口只问新增项，移除接口撤销相应放行", async () => {
  const f=await fixture(); await f.save();
  await answerAsk(f.app,(await listAsks(f.app,{status:'pending'}))[0]!.id,{by:'owner',choice:0});
  await f.save({...f.data,writes:[{...f.data.writes[0]!,note:'补充说明'}]});
  expect(await listAsks(f.app,{status:'pending'})).toHaveLength(0);
  const added={method:'DELETE' as const,host:f.site,pathRegex:'^/sessions/[^/]+$'};
  const expanded={...f.data,writes:[...f.data.writes,added]};
  await f.save(expanded);
  const [ask]=await listAsks(f.app,{status:'pending'});
  expect(ask!.ui!.view).toMatchObject([{rows:[['DELETE',f.site,added.pathRegex,'']]}]);
  expect(currentRules(f.app)).toHaveLength(1);
  await answerAsk(f.app,ask!.id,{by:'owner',choice:0});
  expect(currentRules(f.app)).toHaveLength(2);
  await f.save({...f.data,writes:[added]});
  expect(currentRules(f.app)).toHaveLength(1);
  expect(currentRules(f.app)[0]!.match).toMatchObject({methods:['DELETE']});
  expect(await f.gate(f.name)).toMatchObject({decision:'pending'});
});
it.each(['file','skill'])("删除 %s 清理技能规则和待确认卡，普通规则保留", async mode => {
  const f=await fixture(); await f.save();
  await answerAsk(f.app,(await listAsks(f.app,{status:'pending'}))[0]!.id,{by:'owner',choice:0});
  const rule=currentRules(f.app)[0]!;
  await saveOperationRules(f.app,[...currentRules(f.app),{...rule,id:'ordinary',scope:undefined}]);
  await f.save({...f.data,writes:[...f.data.writes,{method:'DELETE',host:f.site,pathRegex:'^/sessions/[^/]+$'}]});
  const [ask]=await listAsks(f.app,{status:'pending'});
  if(mode==='file') await deleteSkillFile(f.app,f.name,BROWSER_STEPS_FILE);
  else await deleteSkill(f.app,f.name);
  expect(currentRules(f.app).map(r=>r.id)).toEqual(['ordinary']);
  expect((await getAsk(f.app,ask!.id)).status).toBe('cancelled');
  await expect(answerAsk(f.app,ask!.id,{by:'owner',choice:0})).rejects.toThrow(/失效/);
});
it("文件编辑改变 writes 会取消旧卡和旧规则，并为新接口出确认", async () => {
  const f=await fixture(); await f.save();
  const old=(await listAsks(f.app,{status:'pending'}))[0]!;
  await saveSkillFile(f.app,f.name,BROWSER_STEPS_FILE,JSON.stringify({...f.data,writes:[]}));
  expect((await getAsk(f.app,old.id)).status).toBe('cancelled');
  await saveSkillFile(f.app,f.name,BROWSER_STEPS_FILE,JSON.stringify(f.data));
  const [fresh]=await listAsks(f.app,{status:'pending'});
  await answerAsk(f.app,fresh!.id,{by:'owner',choice:0});
  await saveSkillFile(f.app,f.name,BROWSER_STEPS_FILE,JSON.stringify({...f.data,writes:[]}));
  expect(currentRules(f.app)).toEqual([]);
});
it("通用的拒绝或在场审批规则保持优先，技能确认不改变规则顺序", async () => {
  const f=await fixture();
  await saveOperationRules(f.app,[{id:'confirm',enabled:true,revision:1,action:'approve',whenPresent:'ask',match:{kind:'http',source:'browser',host:f.site}}]);
  await f.save(); await answerAsk(f.app,(await listAsks(f.app,{status:'pending'}))[0]!.id,{by:'owner',choice:0});
  expect(currentRules(f.app).map(r=>r.id)[0]).toBe('confirm');
  expect(await f.gate(f.name,'/orders/1/save',true)).toMatchObject({decision:'pending',reason:'rule'});
  await saveOperationRules(f.app,currentRules(f.app).map(r=>r.id==='confirm'?{...r,action:'deny'}:r));
  expect(await f.gate(f.name)).toMatchObject({decision:'deny'});
});
it("save_skill 用原运行建立确认卡，写入不会等待确认", async () => {
  const f=await fixture();
  const result=await callTool(f.ctx,'save_skill',{name:f.name,description:'保存订单',body:'填写并保存',attach:false,from_recording:f.recording.id,browser_steps:f.data});
  expect(result).toMatchObject({isError:false});
  expect(await listAsks(f.app,{status:'pending'})).toHaveLength(1);
  expect(currentRules(f.app)).toEqual([]);
});

it("旧设置页保存时省略技能范围，宿主保留已有范围，临场请求仍逐次审批", async () => {
  const f=await fixture(); await f.save();
  await answerAsk(f.app,(await listAsks(f.app,{status:'pending'}))[0]!.id,{by:'owner',choice:0});
  const server=await startServer(f.app,{port:0,quiet:true});
  try {
    const rules=currentRules(f.app).map(r=>({...r,scope:{members:['owner']}}));
    const reply=await server.inject({method:'PUT',url:'/api/security/operation-rules',payload:{rules}});
    expect(reply.statusCode).toBe(200);
    expect(reply.json().rules[0].scope).toMatchObject({skill:f.name,members:['owner']});
    expect(await f.gate(f.name)).toMatchObject({decision:'allow',reason:'rule'});
    expect(await f.gate()).toMatchObject({decision:'pending'});
  } finally { await server.close(); }
});

it.each(['file', 'skill', 'writes'])("旧设置草稿在 %s 撤销技能授权后保存，不恢复放行", async mode => {
  const f = await fixture(); await f.save();
  await answerAsk(f.app, (await listAsks(f.app, { status: 'pending' }))[0]!.id, { by: 'owner', choice: 0 });
  const server = await startServer(f.app, { port: 0, quiet: true });
  try {
    const draft = (await server.inject({ method: 'GET', url: '/api/security/operation-rules' })).json().rules
      .map((r: any) => ({ ...r, scope: { members: ['owner'] } }));
    if (mode === 'file') await deleteSkillFile(f.app, f.name, BROWSER_STEPS_FILE);
    else if (mode === 'skill') await deleteSkill(f.app, f.name);
    else await saveSkillFile(f.app, f.name, BROWSER_STEPS_FILE, JSON.stringify({ ...f.data, writes: [] }));
    expect(currentRules(f.app)).toEqual([]);
    const ordinary = { id: 'ordinary', revision: 1, enabled: true, action: 'deny', title: '其他站点', match: { kind: 'http', host: 'other.example.test' } };
    const reply = await server.inject({ method: 'PUT', url: '/api/security/operation-rules', payload: { rules: [...draft, ordinary] } });
    expect(reply.statusCode).toBe(200);
    expect(reply.json().rules.map((r: any) => r.id)).toEqual(['ordinary']);
    expect(await f.gate()).toMatchObject({ decision: 'pending', reason: 'default' });
    expect(await f.gate(f.name)).toMatchObject({ decision: 'pending', reason: 'default' });
  } finally { await server.close(); }
});

it.each(['/orders/1234/save', '/orders/a+b/save'])("只改步骤说明保留逐次审批记住的具体路径 %s，移除接口才撤销", async path => {
  const f = await fixture(); await f.save();
  await answerAsk(f.app, (await listAsks(f.app, { status: 'pending' }))[0]!.id, { by: 'owner', choice: 1 });
  const request = await f.gate(f.name, path);
  expect(request).toMatchObject({ decision: 'pending' });
  expect((await getAsk(f.app, request.askId!)).options[1]!.label).toBe('以后不再审批');
  await answerAsk(f.app, request.askId!, { by: 'owner', choice: 1, approved: true });
  const [rule] = currentRules(f.app);
  expect(rule!.id).toMatch(/^browser\//);
  expect(rule!.scope).toMatchObject({ skill: f.name });
  expect(await f.gate(f.name, path)).toMatchObject({ decision: 'allow', reason: 'rule' });
  const edited = { ...f.data, steps: f.data.steps.map(s => ({ ...s, description: '补充步骤说明' })) };
  await saveSkillFile(f.app, f.name, BROWSER_STEPS_FILE, JSON.stringify(edited));
  expect(currentRules(f.app)).toEqual([rule]);
  expect(await f.gate(f.name, path)).toMatchObject({ decision: 'allow', reason: 'rule' });
  expect(await f.gate(f.name, '/orders/5678/save')).toMatchObject({ decision: 'pending' });
  expect(await f.gate(undefined, path)).toMatchObject({ decision: 'pending' });
  await saveSkillFile(f.app, f.name, BROWSER_STEPS_FILE, JSON.stringify({ ...edited, writes: [] }));
  expect(currentRules(f.app)).toEqual([]);
  expect(await f.gate(f.name, path)).toMatchObject({ decision: 'pending' });
});

it("具体路径授权按现有清单覆盖范围保留，不将旧的接口模式当成具体路径", async () => {
  const f = await fixture(); await f.save();
  await answerAsk(f.app, (await listAsks(f.app, { status: 'pending' }))[0]!.id, { by: 'owner', choice: 0 });
  const pattern = currentRules(f.app)[0]!;
  await saveOperationRules(f.app, [pattern, { ...pattern, id: 'browser/exact-path', match: { ...pattern.match, kind: 'http', host: f.site, pathRegex: '^/orders/1234/save$' } }]);
  await f.save({ ...f.data, writes: [{ ...f.data.writes[0]!, pathRegex: '^/orders/(1234|5678)/save$' }] });
  expect(currentRules(f.app).map(r => r.id)).toEqual(['browser/exact-path']);
  expect(await f.gate(f.name)).toMatchObject({ decision: 'allow' });
  await f.save({ ...f.data, writes: [{ ...f.data.writes[0]!, pathRegex: '^/orders/5678/save$' }] });
  expect(currentRules(f.app)).toEqual([]);
  expect(await f.gate(f.name)).toMatchObject({ decision: 'pending' });
});
