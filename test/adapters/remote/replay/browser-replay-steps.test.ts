import { readFileSync } from "node:fs";
import { z } from "zod";
import { expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { readSkillFile, saveSkill, saveSkillFile } from "../../../../src/kernel/agent/prompt/specs.ts";
import { BROWSER_STEPS_FILE, browserStepsSchema, validateBrowserSteps } from "../../../../src/adapters/remote/browser/browser-steps.ts";
import { readRecording, verifySkillBrowserSteps } from "../../../../src/adapters/remote/recording/recordings.ts";
import { replayFixture } from "./browser-replay-fixtures.ts";

it("步骤文件和 JSON Schema 一致", () => {
  expect(JSON.parse(readFileSync(new URL('../../../../skills/omem/references/browser-steps.schema.json', import.meta.url), 'utf8'))).toEqual(z.toJSONSchema(browserStepsSchema, { reused: 'ref' }));
});
it("步骤文件覆盖全部动作和预期", async () => {
  const { data } = await replayFixture();
  for (const action of browserStepsSchema.shape.steps.element.shape.action.options) {
    const s = { id: action, action, locator: { css: '#target' }, value: action === 'navigate' || action === 'open_tab' ? '/orders' : action === 'scroll' ? 'down' : 'value', extract: { field: '#target' },
      ...(action === 'drag' ? { to: { point: { x: 100, y: 200 } }, mode: 'auto' } : {}),
      ...(action === 'upload' ? { files: [{ ref: 'attachment-ref', name: '示例.csv' }] } : {}),
      expect: { urlPattern: '^https://', appears: { role: 'status' }, request: { method: 'GET', urlPattern: '^https://', status: 200 } } };
    expect(validateBrowserSteps({ ...data, steps: [s] }).steps[0]!.action).toBe(action);
  }
});
it.each([
  ['200 步上限', (d: any) => { d.steps = Array.from({length:201}, (_,i)=>({...d.steps[0],id:String(i)})); }],
  ['文件 256K 上限', (d: any) => { d.extra = 'x'.repeat(256*1024); }],
  ['空步骤', (d: any) => { d.steps = []; }],
  ['重复 id', (d: any) => { d.steps[1].id = d.steps[0].id; }],
  ['重复输入', (d: any) => { d.inputs.push(d.inputs[0]); }],
  ['未声明引用', (d: any) => { d.steps[0].value = '{{missing}}'; }],
  ['不完整引用', (d: any) => { d.steps[0].value = '{{order'; }],
  ['无定位', (d: any) => { delete d.steps[0].locator; }],
  ['空定位', (d: any) => { d.steps[0].locator = {}; }],
  ['无值', (d: any) => { delete d.steps[0].value; }],
  ['非法动作', (d: any) => { d.steps[0].action = 'script'; }],
  ['非法主机', (d: any) => { d.site = 'https://example.test'; }],
  ['读接口', (d: any) => { d.writes[0].method = 'GET'; }],
  ['非法模式', (d: any) => { d.writes[0].pathRegex = '['; }],
  ['重复接口', (d: any) => { d.writes.push(d.writes[0]); }],
  ['无提取字段', (d: any) => { d.steps[0].action = 'extract'; }],
  ['非法地址', (d: any) => { d.steps[0].action = 'navigate'; d.steps[0].value = 'javascript:alert(1)'; }],
  ['地址账号', (d: any) => { d.steps[0].action = 'navigate'; d.steps[0].value = 'https://name:pass@example.test'; }],
])("拒绝%s", async (_, mutate) => {
  const { data } = await replayFixture(); mutate(data); expect(() => validateBrowserSteps(data)).toThrow();
});
it.each([
  ['受保护定位', (d: any) => { d.steps[0].locator = {css:'input[type=password]'}; d.steps[0].value = 'literal'; }],
  ['输入示例', (d: any) => { d.inputs[0].label = '密码'; }],
  ['Bearer', (d: any) => { d.steps[0].value = 'Bearer test-token-value'; }],
  ['JWT', (d: any) => { d.steps[0].value = 'eyJhbGciOiJIUzI1NiJ9.payload.signature'; }],
  ['密钥', (d: any) => { d.steps[0].value = 'sk-1234567890abcdefghijkl'; }],
  ['敏感字段', (d: any) => { d.steps[0].value = 'token=literal'; }],
  ['说明里的密钥', (d: any) => { d.steps[0].description = 'password=literal'; }],
])("拒绝持久保存%s", async (_, mutate) => {
  const { data } = await replayFixture(); mutate(data); expect(() => validateBrowserSteps(data)).toThrow();
});
it("扩展录制草稿保留定位、输入值和响应参数线索，保护输入只留引用", async () => {
  const { app, recording, site } = await replayFixture();
  const draft = JSON.parse(await readRecording(app, recording.id, 'owner', {part:'replay',limit:100}));
  expect(draft.browser_steps).toMatchObject({site,recording:recording.id,steps:[
    {id:'step-0',sourceStep:0,action:'navigate'},
    {id:'step-1',sourceStep:1,action:'fill',value:'8812',locator:{role:'textbox',name:'订单号',css:'#order'}},
    {id:'step-2',sourceStep:2,action:'click'},
    {id:'step-3',sourceStep:3,action:'fill',value:'{{input_3}}'},
  ]});
  expect(draft.variableHints.inputs).toContainEqual({sourceStep:1,field:'value',protected:false});
  expect(draft.variableHints.responses).toContainEqual(expect.objectContaining({requestId:'req-2',part:'body',path:'id'}));
  expect(JSON.stringify(draft)).not.toContain('never-keep-this');
  expect(validateBrowserSteps(draft.browser_steps)).toBeTruthy();
  const page = JSON.parse(await readRecording(app, recording.id, 'owner', {part:'replay',from:2,limit:1}));
  expect(page).toMatchObject({totalSteps:4,nextFrom:3,browser_steps:{steps:[{id:'step-1'}]}});
});
it("保存技能核对每一步和接口出处，失败保持旧技能", async () => {
  const { app, recording, data } = await replayFixture();
  const ctx: ToolContext = {userId: "owner", app,actor:'agent',role:'assistant',runId:null,spaceId:'personal',spaces:null,tools:null};
  const args = {name:'save-order',description:'保存订单',body:'填写订单号并保存',attach:false,from_recording:recording.id,browser_steps:data};
  expect((await callTool(ctx,'save_skill',args)).isError).toBe(false);
  const before = readSkillFile(app,args.name,BROWSER_STEPS_FILE);
  for (const mutate of [
    (d: any)=>{d.steps[0].locator.css='#invented';},
    (d: any)=>{delete d.steps[0].sourceStep;},
    (d: any)=>{d.recording='other';},
    (d: any)=>{d.site='other.example.test';},
    (d: any)=>{d.writes[0].pathRegex='^/invented$';},
    (d: any)=>{d.writes[0].pathRegex='.*';},
    (d: any)=>{d.writes.push({method:'DELETE',host:data.site,pathRegex:'^/sessions/[^/]+$'});},
  ]) {
    const changed=structuredClone(data); mutate(changed);
    expect((await callTool(ctx,'save_skill',{...args,browser_steps:changed})).isError).toBe(true);
    expect(readSkillFile(app,args.name,BROWSER_STEPS_FILE)).toBe(before);
  }
  const protectedFill = {...data,steps:[{id:'login',sourceStep:3,action:'fill' as const,locator:{css:'#login'},value:'literal'}],writes:[]};
  await expect(verifySkillBrowserSteps(app,recording.id,'owner',protectedFill)).rejects.toThrow(/受保护/);
  await expect(verifySkillBrowserSteps(app,recording.id,'someone',data)).rejects.toThrow(/没有录制/);
  const otherFile = await callTool(ctx,'save_skill',{...args,browser_steps:undefined,files:{[BROWSER_STEPS_FILE]:JSON.stringify({...data,writes:[{...data.writes[0],pathRegex:'.*'}]})}});
  expect(otherFile.isError).toBe(true);
});
it("技能文件编辑也校验，拒绝秘密或超限文件", async () => {
  const {app,data}=await replayFixture();
  await saveSkill(app,{name:'sample',description:'示例',body:'正文',files:{[BROWSER_STEPS_FILE]:JSON.stringify(data)}});
  await expect(()=>saveSkillFile(app,'sample',BROWSER_STEPS_FILE,JSON.stringify({...data,steps:[{...data.steps[0],value:'token=literal'}]}))).rejects.toThrow();
  expect(()=>validateBrowserSteps('{')).toThrow(/JSON/);
});
