import { seqMap } from "../../../../src/core/seq.ts";
import { expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { currentRules } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { findSkill, readSkillFile, saveSkill } from "../../../../src/kernel/agent/prompt/specs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { browserBridge, type BrowserTask } from "../../../../src/adapters/remote/bridge/browser-bridge.ts";
import { judgeBrowser, judgeSchema } from "../../../../src/adapters/remote/bridge/browser-bridge-gate.ts";
import { BROWSER_STEPS_FILE } from "../../../../src/adapters/remote/browser/browser-steps.ts";
import { replayFixture } from "./browser-replay-fixtures.ts";
import { run as dbRun } from "../../../../src/core/db.ts";
import { listNotifications } from "../../../../src/kernel/asks/notify.ts";
import { gateOperation } from "../../../../src/kernel/agent/commands/command-gate.ts";

async function fixture() {
  const f = await replayFixture();
  const name = 'save-order';
  const run = await createRun(f.app, { userId: "owner", kind: 'ask', title: '整理技能', input: {}, spaceId: 'personal' });
  await dbRun(f.app.db, "update runs set status='running' where id=?", run.id);
  const ctx: ToolContext = { app: f.app, runId: run.id, actor: 'agent', role: 'assistant', userId: 'owner', tools: null, spaces: null, spaceId: 'personal', browser: { id: 'desk', tabId: 7, url: `https://${f.site}/orders`, title: '订单' } };
  const bridge = browserBridge(f.app, "owner");
  bridge.hello({ browserId: 'desk', name: '浏览器', version: '1', sites: [f.site], capabilities: ['bridge-v1:tabs', 'bridge-v1:replay'] });
  const notice = async () => (await seqMap((await listNotifications(f.app, "owner")).filter(n => n.askId), n => getAsk(f.app, n.askId!))).find(a => a.handler === 'behavior-change' && a.status === 'pending')!;
  const update = async (data = f.data) => {
    const result = await callTool(ctx, 'save_skill', { name, description: '保存订单', body: '填写并保存', attach: false, from_recording: f.recording.id, browser_steps: data });
    expect(result.isError, result.text).toBe(false);
    return notice();
  };
  const replay = async () => {
    const result = callTool(ctx, 'browser_replay', { skill: name, inputs: { order: '8812' } });
    const discovery = (await bridge.poll('desk', false)).tasks[0]!;
    expect(discovery.kind).toBe('tabs');
    await bridge.result(discovery.taskId, { ok: true, result: { tabs: [{ tabId: 7, title: '订单', url: `https://${f.site}/orders`, active: true }] } });
    const task = (await bridge.poll('desk', false)).tasks[0]! as BrowserTask;
    const judged = await judgeBrowser(f.app, "owner", judgeSchema.parse({ browserId: 'desk', taskId: task.taskId, runId: run.id, presence: false, method: 'POST', url: `https://${f.site}/orders/8812/save`, progress: { stoppedAt: 'save', steps: [{ id: 'edit', ok: true, actionDone: true }], text: '订单待保存' } }));
    if (judged.decision === 'allow') await bridge.result(task.taskId, { ok: true, result: { steps: [{ id: 'edit', ok: true, actionDone: true }, { id: 'save', ok: true, actionDone: true }] } });
    await result;
    return judged;
  };
  const approve = async () => {
    const ask = (await listAsks(f.app, { status: 'pending' })).find(a => a.handler === 'browser-skill-writes')!;
    await answerAsk(f.app, ask.id, { by: 'owner', choice: 0 });
  };
  return { ...f, name, ctx, update, replay, approve, notice };
}

it("通知撤回添加的写接口后，新开同名回放仍会提交，但重新等待审批", async () => {
  const f = await fixture();
  const prior = { ...f.data, writes: [] };
  await saveSkill(f.app, { name: f.name, description: '保存订单', body: '填写并保存', files: { [BROWSER_STEPS_FILE]: JSON.stringify(prior) } }, 'user');
  const notice = await f.update();
  await f.approve();
  expect(await f.replay()).toMatchObject({ decision: 'allow', reason: 'rule' });
  await answerAsk(f.app, notice.id, { by: 'owner', choice: 0 });
  expect((await getAsk(f.app, notice.id)).result).toBe('本人撤回了这次改动。');
  expect(JSON.parse(readSkillFile(f.app, f.name, BROWSER_STEPS_FILE))).toEqual(prior);
  expect(currentRules(f.app)).toEqual([]);
  expect(await f.replay()).toMatchObject({ decision: 'pending', askId: expect.any(String) });
});

it.each([
  ['普通 JSON 附件', Buffer.from('{}\r\n')],
  ['非 JSON 附件', Buffer.from('操作笔记\r\n')],
  ['非 UTF-8 附件', Buffer.from([0xff, 0x00, 0xfe])],
])("撤回固定步骤升级时原样恢复%s，清理授权和待确认清单，并报告成功", async (_, prior) => {
  const f = await fixture();
  await saveSkill(f.app, { name: f.name, description: '保存订单', body: '填写并保存' }, 'user');
  const file = join(f.app.libraryDir, '_skills', f.name, BROWSER_STEPS_FILE);
  mkdirSync(join(file, '..'), { recursive: true });
  // Skill adoption copied historical attachments as-is, without the replay schema.
  writeFileSync(file, prior);
  await f.update();
  await f.approve();
  expect(await f.replay()).toMatchObject({ decision: 'allow', reason: 'rule' });
  await f.update({ ...f.data, steps: [...f.data.steps, { id: 'logout', sourceStep: 3, action: 'fill', locator: { css: '#login' }, value: '{{secret}}' }],
    inputs: [...f.data.inputs, { name: 'secret', label: '受保护输入' }], writes: [...f.data.writes, { method: 'DELETE', host: f.site, pathRegex: '^/sessions/[^/]+$' }] });
  const pending = (await listAsks(f.app, { status: 'pending' })).find(a => a.handler === 'browser-skill-writes')!;
  const notice = await f.notice();
  await answerAsk(f.app, notice.id, { by: 'owner', choice: 0 });
  expect(readFileSync(file)).toEqual(prior);
  expect(await getAsk(f.app, notice.id)).toMatchObject({ status: 'answered', result: '本人撤回了这次改动。' });
  expect(currentRules(f.app)).toEqual([]);
  expect((await getAsk(f.app, pending.id)).status).toBe('cancelled');
  expect((await listAsks(f.app, { status: 'pending' })).filter(a => a.handler === 'browser-skill-writes')).toEqual([]);
  expect(await gateOperation(f.app, f.ctx, { kind: 'http', source: 'browser', method: 'POST', url: `https://${f.site}/orders/8812/save` },
    { browser: { browserId: 'desk', present: false, skill: f.name, requestKey: 'after-attachment-undo', expiresAt: Date.now() + 60_000 } })).toMatchObject({ decision: 'pending', askId: expect.any(String) });
});

it.each(['skill', 'steps'])("撤回创建的 %s 时，清理技能授权和未回答清单", async mode => {
  const f = await fixture();
  if (mode === 'steps') await saveSkill(f.app, { name: f.name, description: '保存订单', body: '填写并保存' }, 'user');
  const notice = await f.update();
  await f.approve();
  // The same coalesced change adds a second interface and leaves its approval pending.
  await f.update({ ...f.data, steps: [...f.data.steps, { id: 'logout', sourceStep: 3, action: 'fill', locator: { css: '#login' }, value: '{{secret}}' }],
    inputs: [...f.data.inputs, { name: 'secret', label: '受保护输入' }], writes: [...f.data.writes, { method: 'DELETE', host: f.site, pathRegex: '^/sessions/[^/]+$' }] });
  const freshNotice = await f.notice();
  // The notice still waits for its time of day: it takes the second write too.
  expect(freshNotice.id).toBe(notice.id);
  const pending = (await listAsks(f.app, { status: 'pending' })).find(a => a.handler === 'browser-skill-writes')!;
  await answerAsk(f.app, freshNotice.id, { by: 'owner', choice: 0 });
  expect(currentRules(f.app)).toEqual([]);
  expect((await getAsk(f.app, pending.id)).status).toBe('cancelled');
  if (mode === 'skill') expect(findSkill(f.app, f.name)).toBeNull();
  else expect(() => readSkillFile(f.app, f.name, BROWSER_STEPS_FILE)).toThrow(/文件不存在/);
});

it("撤回后保留旧清单有效授权，取消新清单确认，并为恢复的未批准接口重新确认", async () => {
  const f = await fixture();
  await saveSkill(f.app, { name: f.name, description: '保存订单', body: '填写并保存', files: { [BROWSER_STEPS_FILE]: JSON.stringify(f.data) } }, 'user');
  await f.approve();
  const approved = currentRules(f.app)[0]!;
  const notice = await f.update({ ...f.data, steps: [...f.data.steps, { id: 'logout', sourceStep: 3, action: 'fill', locator: { css: '#login' }, value: '{{secret}}' }],
    inputs: [...f.data.inputs, { name: 'secret', label: '受保护输入' }], writes: [...f.data.writes, { method: 'DELETE', host: f.site, pathRegex: '^/sessions/[^/]+$' }] });
  const pending = (await listAsks(f.app, { status: 'pending' })).find(a => a.handler === 'browser-skill-writes')!;
  await answerAsk(f.app, notice.id, { by: 'owner', choice: 0 });
  expect(currentRules(f.app)).toEqual([approved]);
  expect((await getAsk(f.app, pending.id)).status).toBe('cancelled');
  const removed = await f.update({ ...f.data, writes: [] });
  expect(currentRules(f.app)).toEqual([]);
  await answerAsk(f.app, removed.id, { by: 'owner', choice: 0 });
  expect(JSON.parse(readSkillFile(f.app, f.name, BROWSER_STEPS_FILE))).toEqual(f.data);
  expect(currentRules(f.app)).toEqual([]);
  expect((await listAsks(f.app, { status: 'pending' })).filter(a => a.handler === 'browser-skill-writes')).toHaveLength(1);
});

it("只撤回正文不重发已经暂不批准的同一接口清单", async () => {
  const f = await fixture();
  await saveSkill(f.app, { name: f.name, description: '保存订单', body: '填写并保存', files: { [BROWSER_STEPS_FILE]: JSON.stringify(f.data) } }, 'user');
  const checklist = (await listAsks(f.app, { status: 'pending' })).find(a => a.handler === 'browser-skill-writes')!;
  await answerAsk(f.app, checklist.id, { by: 'owner', choice: 1 });
  const edited = await callTool(f.ctx, 'save_skill', { name: f.name, description: '保存订单', body: '先核对再填写并保存', attach: false });
  expect(edited.isError, edited.text).toBe(false);
  await answerAsk(f.app, (await f.notice()).id, { by: 'owner', choice: 0 });
  expect((await listAsks(f.app)).filter(a => a.handler === 'browser-skill-writes').map(a => a.id)).toEqual([checklist.id]);
  expect(JSON.parse(readSkillFile(f.app, f.name, BROWSER_STEPS_FILE))).toEqual(f.data);
  expect(currentRules(f.app)).toEqual([]);
});

it("只撤回正文保留逐次记住的未列清单请求授权", async () => {
  const f = await fixture();
  const data = { ...f.data, writes: [] };
  await saveSkill(f.app, { name: f.name, description: '保存订单', body: '填写并保存', files: { [BROWSER_STEPS_FILE]: JSON.stringify(data) } }, 'user');
  const request = await f.replay();
  expect(request).toMatchObject({ decision: 'pending' });
  await answerAsk(f.app, request.askId!, { by: 'owner', approved: true, choice: 1 });
  const before = currentRules(f.app);
  expect(before).toMatchObject([{ id: expect.stringMatching(/^browser\//), scope: { skill: f.name } }]);
  const edited = await callTool(f.ctx, 'save_skill', { name: f.name, description: '保存订单', body: '先核对再填写并保存', attach: false });
  expect(edited.isError, edited.text).toBe(false);
  await answerAsk(f.app, (await f.notice()).id, { by: 'owner', choice: 0 });
  expect(currentRules(f.app)).toEqual(before);
  expect(await gateOperation(f.app, f.ctx, { kind: 'http', source: 'browser', method: 'POST', url: `https://${f.site}/orders/8812/save` },
    { browser: { browserId: 'desk', present: false, skill: f.name, requestKey: 'after-body-undo', expiresAt: Date.now() + 60_000 } })).toMatchObject({ decision: 'allow', reason: 'rule' });
});
