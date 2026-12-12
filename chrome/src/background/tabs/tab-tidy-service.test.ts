import { afterEach, expect, it, vi } from "vitest";
import { createTabTidyService } from "./tab-tidy-service.ts";
import { askTabPlan } from "./tab-tidy-assistant.ts";
import { OmemError } from "../../shared/omem-client.ts";
import { TAB_PROPOSAL_KEY, type TabSnapshot } from "../../shared/tabs/tab-tidy.ts";
import type { BrowserTask } from "../../shared/bridge/bridge-protocol.ts";
import type { TaskControl } from "../bridge/bridge-client.ts";
function area() { const data: Record<string, unknown> = {}; return { data, async get() { return structuredClone(data); }, async set(items: Record<string, unknown>) { Object.assign(data, structuredClone(items)); } }; }
function setup() {
  const local = area(); const session = area(); const tabs = new Map([[1, { id: 1, windowId: 1, index: 0, url: 'https://example.com/a?token=secret', title: '文档', active: false, pinned: false, discarded: false, groupId: -1, lastAccessed: Date.now() - 100000 }]]);
  const listeners: Function[] = []; const ports: Function[] = []; const event = { addListener: vi.fn() };
  const api = { runtime: { getURL: (path: string) => 'chrome-extension://test/' + path, sendMessage: vi.fn(async () => {}), onMessage: { addListener: (fn: Function) => listeners.push(fn) }, onConnect: { addListener: (fn: Function) => ports.push(fn) } },
    storage: { local, session, onChanged: event }, windows: { getAll: vi.fn(async () => [{ id: 1, type: 'normal', incognito: false, tabs: [...tabs.values()] }]) }, permissions: { contains: vi.fn(async () => false) },
    tabs: { get: vi.fn(async (id: number) => { if (!tabs.has(id)) throw Error('gone'); return tabs.get(id); }), query: vi.fn(async () => [...tabs.values()]), remove: vi.fn(async (id: number) => { tabs.delete(id); }), group: vi.fn(async () => 1), create: vi.fn(async () => ({})), discard: vi.fn(async () => {}) },
    action: { setBadgeText: vi.fn(async () => {}), getBadgeText: vi.fn(async () => '') }, alarms: { onAlarm: event, get: vi.fn(async () => undefined), create: vi.fn(async () => {}), clear: vi.fn(async () => {}) } };
  vi.stubGlobal('chrome', api); const service = createTabTidyService(); return { service, api, local, session, tabs, listeners, ports };
}
const task = (kind: BrowserTask['kind'], args = {}, ms = 10000): BrowserTask => ({ kind, taskId: crypto.randomUUID(), runId: 'run', args, expiresAt: Date.now() + ms });
const control = (): TaskControl => ({ signal: new AbortController().signal, state: {} as TaskControl['state'], update: vi.fn(async () => {}), checkpoint: vi.fn(async () => {}) });
const plan = { groups: [], stash: [], close: [{ tabId: 1, reason: '不用了' }] };
async function propose(f: ReturnType<typeof setup>, ms = 10000) {
  await f.service.message({ type: 'omem-tabs:settings:set', settings: { allowAssistant: true } }); await f.service.execute(task('tabs-overview'), control());
  const pending = f.service.execute(task('tabs-propose', { plan }, ms), control()); await vi.waitFor(() => expect(f.session.data[TAB_PROPOSAL_KEY]).toBeTruthy()); return { pending };
}
const current = (f: ReturnType<typeof setup>) => f.session.data[TAB_PROPOSAL_KEY] as { id: string; snapshotAt: number };
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
it('两种通道任务默认拒绝，CDP 开着先拒绝', async () => {
  const f = setup(); for (const kind of ['tabs-overview', 'tabs-propose'] as const) expect(await f.service.execute(task(kind), control())).toEqual({ ok: true, result: { refused: 'not_allowed' } });
  await f.local.set({ 'omem.cdpMode': 'on' }); await expect(f.service.execute(task('tabs-overview'), control())).rejects.toMatchObject({ reason: 'cdp' }); expect(f.api.tabs.remove).not.toHaveBeenCalled();
});
it('读取清单期间被取消，交回前再次检查而不返回清单', async () => {
  const f = setup(); await f.service.message({ type: 'omem-tabs:settings:set', settings: { allowAssistant: true } });
  let release!: () => void;
  f.api.windows.getAll.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return [{ id: 1, type: 'normal', incognito: false, tabs: [...f.tabs.values()] }]; });
  const abort = new AbortController(); const c = { ...control(), signal: abort.signal, checkpoint: async () => abort.signal.throwIfAborted() };
  const pending = f.service.execute(task('tabs-overview'), c);
  await vi.waitFor(() => expect(f.api.windows.getAll).toHaveBeenCalledOnce()); abort.abort(Error('已取消')); release();
  await expect(pending).rejects.toThrow('已取消');
});
it('通道不能触发分组、收起或关闭；期限前五秒 pending，方案留着', async () => {
  vi.useFakeTimers(); const f = setup(); const { pending } = await propose(f, 6000);
  expect(f.api.tabs.remove).not.toHaveBeenCalled(); expect(f.api.tabs.group).not.toHaveBeenCalled(); expect(f.local.data['omem.tabs.stash']).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000); expect((await pending).result).toMatchObject({ decision: 'pending' }); expect(current(f)).toBeTruthy();
});
it('新提案替换旧提案，旧任务 dismissed；关闭新提案同样回 dismissed', async () => {
  const f = setup(); const { pending: first } = await propose(f); const oldId = current(f).id;
  const second = f.service.execute(task('tabs-propose', { plan }), control()); await vi.waitFor(() => expect(current(f).id).not.toBe(oldId));
  expect((await first).result).toMatchObject({ decision: 'dismissed' }); await f.service.message({ type: 'omem-tabs:proposal:dismiss', id: current(f).id });
  expect((await second).result).toMatchObject({ decision: 'dismissed' }); expect(f.api.action.setBadgeText).toHaveBeenCalledWith({ text: '1' }); expect(f.api.tabs.remove).not.toHaveBeenCalled();
});
it('UI apply 才执行，编辑决定交回；并发应用串行只关一次', async () => {
  const f = setup(); const { pending } = await propose(f); const p = current(f);
  const input = { type: 'omem-tabs:apply', plan: { ...plan, note: '本人改过' }, snapshotAt: p.snapshotAt, proposalId: p.id, selection: { tabIds: [1], explicitTabIds: [] } };
  const [a, b] = await Promise.all([f.service.message(input), f.service.message(input)]);
  expect(a).toMatchObject({ ok: true, result: { closed: 1, decision: 'edited' } }); expect(b).toMatchObject({ ok: false, reason: 'proposal_changed' });
  expect((await pending).result).toMatchObject({ closed: 1, decision: 'edited' }); expect(f.api.tabs.remove).toHaveBeenCalledOnce();
});
it('网页发来的命令、坏消息、不在清单的方案均拒绝', async () => {
  const f = setup(); f.service.install(); const reply = vi.fn(); f.listeners[0]({ type: 'omem-tabs:apply' }, { url: 'https://example.com/' }, reply);
  expect(reply).toHaveBeenCalledWith(expect.objectContaining({ reason: 'invalid_message' })); expect(await f.service.message({ type: 'omem-tabs:settings:set', settings: { idleDays: 0 } })).toMatchObject({ reason: 'invalid_message' });
  const s = await f.service.message({ type: 'omem-tabs:snapshot' }) as { snapshot: TabSnapshot };
  expect(await f.service.message({ type: 'omem-tabs:apply', snapshotAt: s.snapshot.takenAt, plan: { ...plan, close: [{ tabId: 9, reason: '错页' }] }, selection: { tabIds: [9], explicitTabIds: [] } })).toMatchObject({ reason: 'invalid_plan' }); expect(f.api.tabs.remove).not.toHaveBeenCalled();
});
it('已经打开的侧边栏只发换页消息，不自动开窗口', async () => {
  const f = setup(); f.service.install(); let notify!: Function;
  f.ports[0]({ name: 'omem-bridge:side', sender: { url: 'chrome-extension://test/sidepanel.html' }, onMessage: { addListener: (fn: Function) => { notify = fn; } }, onDisconnect: { addListener() {} } }); notify({ type: 'omem-bridge:watch', windowId: 1 });
  const { pending } = await propose(f); await f.service.message({ type: 'omem-tabs:proposal:dismiss', id: current(f).id }); await pending;
  expect(f.api.runtime.sendMessage).toHaveBeenCalledWith({ type: 'omem-side:open', view: 'tabs', windowId: 1, onlyIfOpen: true }); expect(f.api.action.setBadgeText).not.toHaveBeenCalledWith({ text: '1' });
});
it('ask 发遮盖清单、browser 和指令，间隔 1500ms 并校验', async () => {
  const f = setup(); const s = await f.service.message({ type: 'omem-tabs:snapshot' }) as { snapshot: TabSnapshot };
  const request = vi.fn().mockResolvedValueOnce({ runId: 'run' }).mockResolvedValueOnce({ status: 'running' }).mockResolvedValueOnce({ status: 'done', plan }); const wait = vi.fn(async (_ms: number, _signal: AbortSignal) => {});
  expect(await askTabPlan(s.snapshot, '只收文档', { request, browser: 'browser', owner: 'owner' }, new AbortController().signal, wait)).toEqual(plan);
  expect(request.mock.calls[0][1].body).toEqual({ snapshot: s.snapshot, instruction: '只收文档', browser: 'browser' }); expect(wait.mock.calls[0][0]).toBe(1500); expect(JSON.stringify(request.mock.calls)).not.toContain('secret');
});
it('方案已取回、session 正在提交时不再报告网络取消成功', async () => {
  vi.useFakeTimers(); const f = setup();
  await f.local.set({ 'omem.connections': [{ id: 'test', name: '测试', kind: 'local', url: 'https://omem.example.test', token: 'om_fixture', createdAt: 1 }], 'omem.connection.active': 'test' });
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ runId: 'run' })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'done', plan })));
  vi.stubGlobal('fetch', fetch);
  const original = f.session.set; let writing = false; let release!: () => void;
  vi.spyOn(f.session, 'set').mockImplementation(async patch => {
    if (TAB_PROPOSAL_KEY in patch) { writing = true; await new Promise<void>(resolve => { release = resolve; }); }
    await original(patch);
  });
  const response = f.service.message({ type: 'omem-tabs:ask' });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1)); await vi.advanceTimersByTimeAsync(1500);
  await vi.waitFor(() => expect(writing).toBe(true));
  expect(await f.service.message({ type: 'omem-tabs:ask:cancel' })).toEqual({ ok: true, cancelled: false });
  release(); expect(await response).toMatchObject({ ok: true, proposal: { from: 'ask' } });
});
it.each(['not_connected', 'old_version', 'timeout', 'failed', 'invalid_plan', 'cancelled'] as const)('ask 固定原因 %s', async reason => {
  const snapshot: TabSnapshot = { takenAt: Date.now(), tabs: [], urls: 'redacted', omitted: 0 }; const abort = new AbortController(); let now = Date.now();
  const request = vi.fn().mockResolvedValueOnce({ runId: 'run' }).mockResolvedValueOnce({ status: 'done', plan: { groups: [], close: [], stash: [] } });
  const wait = async () => { if (reason === 'timeout') now += 120000; if (reason === 'cancelled') abort.abort(); };
  if (reason === 'old_version') request.mockReset().mockRejectedValue(new OmemError('missing', 404));
  if (reason === 'failed') request.mockReset().mockResolvedValueOnce({ runId: 'run' }).mockResolvedValueOnce({ status: 'failed', error: '失败' });
  if (reason === 'invalid_plan') request.mockReset().mockResolvedValueOnce({ runId: 'run' }).mockResolvedValueOnce({ status: 'done', plan });
  await expect(askTabPlan(snapshot, undefined, reason === 'not_connected' ? null : { request, owner: 'owner' }, abort.signal, wait, () => now)).rejects.toMatchObject({ reason });
});
