import { afterEach, describe, expect, it, vi } from "vitest";
import { applyTabPlan, undoTabApply, loadTabLastApply, type TabSelection } from "./tab-tidy-apply.ts";
import { archiveTabStash, createTabTidyLibrary, openStoredTabs } from "./tab-tidy-library.ts";
import { autoTabPlan, buildAutoTabSnapshot, createTabTidyAuto } from "./tab-tidy-auto.ts";
import { buildTabSnapshot } from "./tab-tidy-snapshot.ts";
import { createTabTidyStore } from "../../shared/tabs/tab-tidy-store.ts";
import { DEFAULT_TAB_SETTINGS as settings, TAB_STASH_KEY, TAB_CLOSED_KEY, type TabPlan, type TabStash } from "../../shared/tabs/tab-tidy.ts";
import type { StorageItems } from "../../shared/extension-storage.ts";
const now = Date.now();
const makeTab = (id: number, extra = {}) => ({ id, url: `https://example.com/${id}`, title: `页面 ${id}`, windowId: 1, index: id,
  pinned: false, active: false, audible: false, discarded: false, status: 'complete', groupId: -1, lastAccessed: now - 8 * 86400000, ...extra }) as chrome.tabs.Tab;
const plan: TabPlan = { groups: [], stash: [], close: [{ tabId: 1, reason: '不用了' }] };
const selection: TabSelection = { tabIds: [1], explicitTabIds: [] };
function area(events: string[], data: StorageItems = {}, fail = false) { return { data, async get() { return data; }, async set(items: StorageItems) {
  events.push('save:' + Object.keys(items)[0]); if (fail) throw Error('quota'); Object.assign(data, structuredClone(items)); } }; }
function fixture(tabs = [makeTab(1), makeTab(2)], fail = false, permitted = true) {
  const events: string[] = []; const local = area(events, {}, fail); const session = area(events); const pages = new Map(tabs.map(t => [t.id!, t])); let next = 100;
  const api = { runtime: {}, storage: { local, session }, permissions: { contains: vi.fn(async () => permitted) },
    tabs: { get: vi.fn(async (id: number) => { if (!pages.has(id)) throw Error('gone'); return { ...pages.get(id)! }; }),
      query: vi.fn(async (q: { windowId?: number }) => [...pages.values()].filter(t => q.windowId === undefined || t.windowId === q.windowId)),
      remove: vi.fn(async (id: number) => { events.push('remove:' + id); pages.delete(id); }),
      create: vi.fn(async (props: Record<string, unknown>) => { events.push('create'); const t = makeTab(next++, { ...props, windowId: props.windowId ?? 1 }); pages.set(t.id!, t); return t; }),
      group: vi.fn(async ({ tabIds, createProperties }: { tabIds: number[]; createProperties?: { windowId?: number } }) => {
        for (const id of tabIds) { if (!pages.has(id)) throw Error('gone'); pages.get(id)!.windowId = createProperties?.windowId ?? 99; } return 7; }),
      // 模拟 Chromium：未提交导航会丢失；休眠会替换 id，旧 id 无法再分组。
      discard: vi.fn(async (id: number) => { const old = pages.get(id)!; const tab = { ...old, id: next++, discarded: true };
        if (!old.url) { tab.url = ''; delete tab.pendingUrl; } pages.delete(id); pages.set(tab.id, tab); return tab; }) },
    tabGroups: { get: vi.fn(async () => ({ id: 7, title: '文档', color: 'blue' })), update: vi.fn(async () => {}) },
    windows: { create: vi.fn(async () => ({ id: 3 })) }, alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), clear: vi.fn(async () => true) } };
  vi.stubGlobal('chrome', api);
  const record = buildTabSnapshot([{ id: 1, type: 'normal', tabs } as chrome.windows.Window], settings, [], now);
  const store = createTabTidyStore(local, session, {});
  return { api, pages, events, local, session, record, store, apply: (p = plan, s = selection) => applyTabPlan({ plan: p, snapshotAt: now, selection: s }, record, store, session) };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe('应用和恢复', () => {
  it.each(['gone', 'navigated', 'unchecked', 'protected'] as const)('跳过 %s', async why => {
    const f = fixture(); let s = selection;
    if (why === 'gone') f.pages.delete(1); if (why === 'navigated') f.pages.get(1)!.url = 'https://example.com/changed';
    if (why === 'unchecked') s = { ...selection, tabIds: [] }; if (why === 'protected') f.pages.get(1)!.pinned = true;
    expect((await f.apply(plan, s)).skipped).toEqual([{ tabId: 1, why }]); expect(f.api.tabs.remove).not.toHaveBeenCalled();
  });
  it('片段变化可关，明确勾选可操作保护项；写最近关闭后再关', async () => {
    const f = fixture([makeTab(1, { pinned: true }), makeTab(2)]); f.pages.get(1)!.url += '#part';
    expect((await f.apply(plan, { ...selection, explicitTabIds: [1] })).closed).toBe(1);
    expect(f.events.indexOf('save:' + TAB_CLOSED_KEY)).toBeLessThan(f.events.indexOf('remove:1')); expect((await f.store.closed())[0].url).toContain('#part');
  });
  it('收起写成功才关，写失败一个都不关', async () => {
    const p = { groups: [], close: [], stash: [{ name: '文档', tabIds: [1, 2] }] }; const f = fixture();
    expect((await f.apply(p, { tabIds: [1, 2], explicitTabIds: [] })).stashed).toBe(2);
    expect(f.events.indexOf('save:' + TAB_STASH_KEY)).toBeLessThan(f.events.indexOf('remove:1'));
    const failed = fixture(undefined, true); const r = await failed.apply(p, { tabIds: [1, 2], explicitTabIds: [] });
    expect(r.warnings).toContain('storage_failed'); expect(r.skipped.every(s => s.why === 'failed')).toBe(true); expect(failed.api.tabs.remove).not.toHaveBeenCalled();
  });
  it('关闭 API 和最近关闭写失败都返回 failed，写失败不关闭', async () => {
    const f = fixture(); f.api.tabs.remove.mockRejectedValueOnce(Error('busy')); expect((await f.apply()).skipped).toEqual([{ tabId: 1, why: 'failed' }]);
    const broken = fixture(undefined, true); expect((await broken.apply()).closed).toBe(0); expect(broken.api.tabs.remove).not.toHaveBeenCalled();
  });
  it('窗口关空之前开替代页，撤销重新打开并只消费一次', async () => {
    const f = fixture([makeTab(1)]); await f.apply(); expect(f.events.indexOf('create')).toBeLessThan(f.events.indexOf('remove:1'));
    expect((await undoTabApply(f.store, f.session)).opened).toBe(1); expect((await undoTabApply(f.store, f.session)).opened).toBe(0);
  });
  it.each([false, true])('收起整组打开后撤销不开新页（保留副本：%s）', async keep => {
    const f = fixture(); await f.apply({ groups: [], close: [], stash: [{ name: '文档', tabIds: [1, 2] }] }, { tabIds: [1, 2], explicitTabIds: [] });
    const id = (await f.store.stash())[0].id; const lib = createTabTidyLibrary(f.store, f.session);
    await lib.stashCommand({ action: 'open', id, keep }); const count = f.api.tabs.create.mock.calls.length;
    expect((await undoTabApply(f.store, f.session)).opened).toBe(0);
    expect(f.api.tabs.create).toHaveBeenCalledTimes(count);
    expect(await f.store.stash()).toHaveLength(keep ? 1 : 0);
  });
  it.each(['open', 'remove'] as const)('收起整组%s消耗撤销记录，关掉的页仍恢复', async action => {
    const f = fixture([makeTab(1), makeTab(2), makeTab(3), makeTab(4)]);
    await f.apply({ groups: [], close: [{ tabId: 3, reason: '不用了' }], stash: [{ name: '文档', tabIds: [1, 2] }] }, { tabIds: [1, 2, 3], explicitTabIds: [] });
    const id = (await f.store.stash())[0].id;
    const before = await loadTabLastApply(f.session, await f.store.stash());
    expect(before?.closedTabs.map(t => t.url)).toEqual(['https://example.com/3']); expect(before?.stashedTabs).toHaveLength(2);
    await createTabTidyLibrary(f.store, f.session).stashCommand({ action, id }); f.api.tabs.create.mockClear();
    expect((await undoTabApply(f.store, f.session)).opened).toBe(1);
    expect(f.api.tabs.create.mock.calls.map(([props]) => props.url)).toEqual(['https://example.com/3']);
  });
  it.each([{ action: 'open' as const, keep: false }, { action: 'open' as const, keep: true }, { action: 'remove' as const }])('单页操作只消耗对应位置（%j），相同地址的其他记录仍恢复', async operation => {
    const f = fixture([makeTab(1), makeTab(2, { url: 'https://example.com/1' }), makeTab(3), makeTab(4)]);
    await f.apply({ groups: [], close: [], stash: [{ name: '文档', tabIds: [1, 2, 3] }] }, { tabIds: [1, 2, 3], explicitTabIds: [] });
    const id = (await f.store.stash())[0].id;
    await createTabTidyLibrary(f.store, f.session).stashCommand({ ...operation, id, tabIndex: 0 }); f.api.tabs.create.mockClear();
    expect((await undoTabApply(f.store, f.session)).opened).toBe(2);
    expect(f.api.tabs.create.mock.calls.map(([props]) => props.url)).toEqual(['https://example.com/1', 'https://example.com/3']);
    expect((await f.store.stash()).flatMap(g => g.tabs).map(t => t.title)).toEqual(operation.keep ? ['页面 1'] : []);
  });
  it('打开保留单页后再删除前项，剩余索引跟随移动；改名不消费，其他组保留', async () => {
    const f = fixture([makeTab(1), makeTab(2), makeTab(3), makeTab(4)]);
    await f.apply({ groups: [], close: [], stash: [{ name: '文档', tabIds: [1, 2, 3] }] }, { tabIds: [1, 2, 3], explicitTabIds: [] });
    const group = (await f.store.stash())[0]; const lib = createTabTidyLibrary(f.store, f.session);
    await f.store.saveStash([group, { ...group, id: 'other' }]);
    await lib.stashCommand({ action: 'rename', id: group.id, name: '项目 A' });
    await lib.stashCommand({ action: 'open', id: group.id, tabIndex: 1, keep: true });
    await lib.stashCommand({ action: 'remove', id: group.id, tabIndex: 0 }); f.api.tabs.create.mockClear();
    expect((await undoTabApply(f.store, f.session)).opened).toBe(1);
    expect(f.api.tabs.create.mock.calls.map(([props]) => props.url)).toEqual(['https://example.com/3']);
    expect((await f.store.stash()).map(g => [g.name, g.tabs.map(t => t.title)])).toEqual([['项目 A', ['页面 2']], ['文档', ['页面 1', '页面 2', '页面 3']]]);
  });
  it('归档后没有真正关闭的页不进撤销，归档项仍保留', async () => {
    const f = fixture(); f.api.tabs.remove.mockRejectedValueOnce(Error('busy'));
    await f.apply({ groups: [], close: [], stash: [{ name: '文档', tabIds: [1, 2] }] }, { tabIds: [1, 2], explicitTabIds: [] });
    f.api.tabs.create.mockClear(); expect((await undoTabApply(f.store, f.session)).opened).toBe(1);
    expect(f.api.tabs.create.mock.calls.map(([props]) => props.url)).toEqual(['https://example.com/2']);
    expect((await f.store.stash())[0].tabs.map(t => t.url)).toEqual(['https://example.com/1']);
  });
  it('删除写失败不消费撤销；打开成功但列表写失败仍消费已打开的页', async () => {
    const f = fixture([makeTab(1), makeTab(2), makeTab(3)]);
    await f.apply({ groups: [], close: [], stash: [{ name: '文档', tabIds: [1, 2] }] }, { tabIds: [1, 2], explicitTabIds: [] });
    const group = (await f.store.stash())[0]; const save = f.store.saveStash;
    f.store.saveStash = vi.fn().mockRejectedValue(Error('quota')); const lib = createTabTidyLibrary(f.store, f.session);
    await expect(lib.stashCommand({ action: 'remove', id: group.id, tabIndex: 0 })).rejects.toThrow('quota');
    expect((await loadTabLastApply(f.session, await f.store.stash()))?.stashedTabs).toHaveLength(2);
    await expect(lib.stashCommand({ action: 'open', id: group.id, tabIndex: 0 })).rejects.toThrow('quota');
    f.store.saveStash = save; f.api.tabs.create.mockClear();
    expect((await undoTabApply(f.store, f.session)).opened).toBe(1);
    expect(f.api.tabs.create.mock.calls.map(([props]) => props.url)).toEqual(['https://example.com/2']);
  });
  it('导航尚在 pendingUrl 时也跳过；自动收起执行前再次保护新分组', async () => {
    const f = fixture(); Object.assign(f.pages.get(1)!, { pendingUrl: 'https://example.com/new' });
    expect((await f.apply()).skipped).toEqual([{ tabId: 1, why: 'navigated' }]);
    const grouped = fixture(); grouped.pages.get(1)!.groupId = 7;
    const plan = { groups: [], close: [], stash: [{ name: '收起的', tabIds: [1] }] };
    const result = await applyTabPlan({ plan, snapshotAt: now, selection }, grouped.record, grouped.store, grouped.session, undefined, 'auto');
    expect(result.skipped).toEqual([{ tabId: 1, why: 'protected' }]); expect(grouped.api.tabs.remove).not.toHaveBeenCalled();
  });
  it('跨窗口各建一组；无权限仍分组并提示', async () => {
    const p = { groups: [{ title: '文档', color: 'blue' as const, tabIds: [1, 2] }], close: [], stash: [] }; const s = { tabIds: [1, 2], explicitTabIds: [] };
    const f = fixture([makeTab(1), makeTab(2, { windowId: 2 })]); expect((await f.apply(p, s)).grouped).toBe(2); expect(f.api.tabs.group).toHaveBeenCalledTimes(2);
    expect(f.api.tabs.group.mock.calls).toEqual([[{ tabIds: [1], createProperties: { windowId: 1 } }], [{ tabIds: [2], createProperties: { windowId: 2 } }]]);
    expect([...f.pages.values()].map(t => t.windowId)).toEqual([1, 2]);
    expect(f.api.tabGroups.update).toHaveBeenCalledWith(7, { title: '文档', color: 'blue' });
    const absent = fixture(undefined, false, false); expect((await absent.apply(p, s)).warnings).toEqual(['tab_groups_permission_required']); expect(absent.api.tabGroups.update).not.toHaveBeenCalled();
    expect(absent.api.tabs.group).toHaveBeenCalledWith({ tabIds: [1, 2], createProperties: { windowId: 1 } });
  });
  it('最终核对已拖到另一个窗口的标签页，按最新窗口重新分批', async () => {
    const f = fixture([makeTab(1), makeTab(2, { windowId: 2 })]); const get = f.api.tabs.get.getMockImplementation()!;
    let calls = 0; f.api.tabs.get.mockImplementation(async id => { if (++calls === 3) f.pages.get(1)!.windowId = 2; return get(id); });
    const result = await f.apply({ groups: [{ title: '文档', tabIds: [1, 2] }], close: [], stash: [] }, { tabIds: [1, 2], explicitTabIds: [] });
    expect(result.grouped).toBe(2); expect(result.skipped).toEqual([]);
    expect(f.api.tabs.group.mock.calls).toEqual([[{ tabIds: [1, 2], createProperties: { windowId: 2 } }]]);
  });
  it.each([false, true])('恢复分组固定打开时的窗口（新窗口：%s），不跟随用户切换', async newWindow => {
    const f = fixture(); const create = f.api.tabs.create.getMockImplementation()!;
    f.api.tabs.create.mockImplementation(async props => create({ ...props, windowId: props.windowId ?? 5 }));
    await openStoredTabs(Array.from({ length: 3 }, (_, i) => ({ url: 'https://example.com/' + i, title: '页面', pinned: false,
      group: { title: '文档', color: 'blue' as const } })), newWindow);
    const windowId = newWindow ? 3 : 5;
    expect(f.api.tabs.create.mock.calls.slice(1).every(([props]) => props.windowId === windowId)).toBe(true);
    expect(f.api.tabs.group).toHaveBeenCalledWith({ tabIds: [100, 101, 102], createProperties: { windowId } });
    expect([...f.pages.values()].filter(t => t.id! >= 100).every(t => t.windowId === windowId)).toBe(true);
  });
  it('超过十项先等地址提交再休眠，用休眠的新 id 恢复分组', async () => {
    vi.useFakeTimers();
    const f = fixture(); const tabs = Array.from({ length: 11 }, (_, i) => ({ url: 'https://example.com/' + i + '?token=secret', title: '页面', pinned: false, group: { title: '文档', color: 'blue' as const } }));
    const create = f.api.tabs.create.getMockImplementation()!;
    f.api.tabs.create.mockImplementation(async props => { const tab = await create(props);
      if (!props.active) { tab.pendingUrl = tab.url; tab.url = ''; tab.status = 'loading'; setTimeout(() => { tab.url = tab.pendingUrl; delete tab.pendingUrl; }, 100); } return tab; });
    const opened = openStoredTabs(tabs); await vi.runAllTimersAsync(); await opened;
    expect(f.api.tabs.discard).toHaveBeenCalledTimes(10); expect(f.api.tabs.create.mock.calls.map(c => c[0].url)).toEqual(tabs.map(t => t.url));
    const restored = [...f.pages.values()].filter(t => t.id! >= 100);
    expect(restored.map(t => t.url)).toEqual(tabs.map(t => t.url)); expect(restored.slice(1).every(t => t.discarded)).toBe(true);
    expect(f.api.tabs.group).toHaveBeenCalledWith({ tabIds: restored.map(t => t.id), createProperties: { windowId: 1 } });
    expect(f.api.tabGroups.update).toHaveBeenCalledWith(7, { title: '文档', color: 'blue' });
  });
  it.each(['完整网址', '省略协议的网址', '空标题', '加载完成', '中文查询', '中文路径', '空格'] as const)('地址提交后继续等标题（%s）再休眠', async kind => {
    vi.useFakeTimers(); const f = fixture(); const create = f.api.tabs.create.getMockImplementation()!;
    const tabs = Array.from({ length: 11 }, (_, i) => ({ url: 'https://example.com/' + i + (kind === '中文查询' ? '?q=%E9%A1%B9%E7%9B%AE' : kind === '中文路径' ? '/%E9%A1%B9%E7%9B%AE' : kind === '空格' ? '?q=a%20b' : ''), title: '项目 A 文档', pinned: false }));
    f.api.tabs.create.mockImplementation(async props => {
      const tab = await create(props);
      if (!props.active) {
        tab.pendingUrl = tab.url; tab.url = ''; tab.status = 'loading';
        tab.title = ['中文查询', '中文路径', '空格'].includes(kind) ? decodeURI(String(props.url)).replace(/^https?:\/\//, '') : kind === '空标题' ? '' : kind === '省略协议的网址' ? String(props.url).replace(/^https?:\/\//, '') : String(props.url);
        setTimeout(() => { tab.url = tab.pendingUrl; delete tab.pendingUrl; }, 100);
        setTimeout(() => { if (kind === '加载完成') tab.status = 'complete'; else tab.title = '项目 A 文档'; }, 250);
      }
      return tab;
    });
    const opened = openStoredTabs(tabs);
    await vi.advanceTimersByTimeAsync(100); expect(f.api.tabs.discard).not.toHaveBeenCalled();
    await vi.runAllTimersAsync(); expect((await opened).opened).toBe(11);
    const restored = [...f.pages.values()].filter(t => t.discarded);
    expect(restored).toHaveLength(10);
    expect(restored.every(t => kind === '加载完成' ? t.status === 'complete' : t.title === '项目 A 文档')).toBe(true);
  });
  it('地址和标题共用五秒期限，标题超时但地址已提交仍休眠', async () => {
    vi.useFakeTimers(); const startedAt = Date.now(); const f = fixture(); const create = f.api.tabs.create.getMockImplementation()!;
    const tabs = Array.from({ length: 11 }, (_, i) => ({ url: 'https://example.com/' + i, title: '页面', pinned: false }));
    f.api.tabs.create.mockImplementation(async props => {
      const tab = await create(props);
      if (props.url === tabs[1].url) {
        tab.pendingUrl = tab.url; tab.url = ''; tab.title = String(props.url); tab.status = 'loading';
        setTimeout(() => { tab.url = tab.pendingUrl; delete tab.pendingUrl; }, 4500);
      }
      return tab;
    });
    const opened = openStoredTabs(tabs); await vi.runAllTimersAsync(); await opened;
    expect(Date.now() - startedAt).toBe(5000); expect(f.api.tabs.discard).toHaveBeenCalledTimes(10);
    expect([...f.pages.values()].find(t => t.discarded && t.url === tabs[1].url)).toMatchObject({ title: tabs[1].url });
    // 等待超时无法设置标签栏标题；不唤醒就再次收起时，保存的记录仍用原有标题。
    const restored = [...f.pages.values()].filter(t => t.discarded);
    const record = buildTabSnapshot([{ id: 1, type: 'normal', tabs: restored } as chrome.windows.Window], settings);
    const tabIds = restored.map(t => t.id!);
    await applyTabPlan({ plan: { groups: [], close: [], stash: [{ name: '再次收起', tabIds }] }, snapshotAt: record.snapshot.takenAt,
      selection: { tabIds, explicitTabIds: [] } }, record, f.store, f.session);
    expect((await f.store.stash())[0].tabs.find(t => t.url === tabs[1].url)?.title).toBe('页面');
  });
  it('加载中标题与保存的标题不同，即使不是网址也等到期限；已唤醒或换地址时用当前标题', async () => {
    vi.useFakeTimers(); const f = fixture(); const create = f.api.tabs.create.getMockImplementation()!;
    const tabs = Array.from({ length: 11 }, (_, i) => ({ url: 'https://example.com/' + i, title: '原有标题', pinned: false }));
    f.api.tabs.create.mockImplementation(async props => { const t = await create(props); if (!props.active) Object.assign(t, { status: 'loading', title: '中间标题' }); return t; });
    const started = Date.now(); const opened = openStoredTabs(tabs); await vi.runAllTimersAsync(); await opened;
    expect(Date.now() - started).toBe(50000);
    const restored = [...f.pages.values()].filter(t => t.discarded);
    Object.assign(restored[0], { discarded: false, title: '唤醒后的标题' });
    Object.assign(restored[1], { url: 'https://example.com/changed', title: '新页面标题' });
    const record = buildTabSnapshot([{ id: 1, type: 'normal', tabs: restored } as chrome.windows.Window], settings);
    const tabIds = restored.map(t => t.id!);
    await applyTabPlan({ plan: { groups: [], stash: [], close: tabIds.map(tabId => ({ tabId, reason: '不用了' })) },
      snapshotAt: record.snapshot.takenAt, selection: { tabIds, explicitTabIds: [] } }, record, f.store, f.session);
    const closed = await f.store.closed();
    expect(closed.map(t => t.title).slice(0, 2)).toEqual(['唤醒后的标题', '新页面标题']);
    expect(closed.slice(2).every(t => t.title === '原有标题')).toBe(true);
  });
  it('地址提交超时继续加载，不调用休眠；discard 没返回标签页时沿用原 id', async () => {
    vi.useFakeTimers(); const f = fixture(); const create = f.api.tabs.create.getMockImplementation()!;
    f.api.tabs.create.mockImplementation(async props => { const tab = await create(props); if (!props.active) { tab.pendingUrl = tab.url; tab.url = ''; } return tab; });
    const tabs = Array.from({ length: 11 }, (_, i) => ({ url: 'https://example.com/' + i, title: '页面', pinned: false }));
    const opened = openStoredTabs(tabs); await vi.runAllTimersAsync(); expect((await opened).opened).toBe(11);
    expect(f.api.tabs.discard).not.toHaveBeenCalled(); expect([...f.pages.values()].filter(t => t.pendingUrl)).toHaveLength(10);
    const fallback = fixture(); fallback.api.tabs.discard.mockResolvedValue(undefined as never);
    await openStoredTabs(tabs.map(t => ({ ...t, group: { title: '文档', color: 'blue' as const } })));
    expect(fallback.api.tabs.group).toHaveBeenCalledWith({ tabIds: Array.from({ length: 11 }, (_, i) => 100 + i), createProperties: { windowId: 1 } });
  });
  it.each(['等待途中', '休眠前'] as const)('恢复时在%s激活页面，不休眠正在看的页，后续页和分组照常恢复', async moment => {
    vi.useFakeTimers(); const f = fixture(); const create = f.api.tabs.create.getMockImplementation()!;
    const tabs = Array.from({ length: 11 }, (_, i) => ({ url: 'https://example.com/' + i, title: '保存的标题', pinned: false,
      group: { title: '文档', color: 'blue' as const } }));
    f.api.tabs.create.mockImplementation(async props => {
      const t = await create(props);
      if (t.id === 101 && moment === '等待途中') {
        Object.assign(t, { status: 'loading', title: t.url });
        setTimeout(() => { t.active = true; }, 100);
        setTimeout(() => { t.title = '保存的标题'; t.status = 'complete'; }, 250);
      }
      return t;
    });
    if (moment === '休眠前') {
      const get = f.api.tabs.get.getMockImplementation()!; let calls = 0;
      f.api.tabs.get.mockImplementation(async id => { if (id === 101 && ++calls === 2) f.pages.get(id)!.active = true; return get(id); });
    }
    const opening = openStoredTabs(tabs); await vi.runAllTimersAsync(); expect((await opening).opened).toBe(11);
    expect(f.api.tabs.discard).not.toHaveBeenCalledWith(101); expect(f.pages.get(101)).toMatchObject({ active: true, discarded: false });
    expect(f.api.tabs.discard).toHaveBeenCalledTimes(9); expect(f.api.tabs.create).toHaveBeenCalledTimes(11);
    const restored = [...f.pages.values()].filter(t => t.id! >= 100);
    expect(f.api.tabs.group).toHaveBeenCalledWith({ tabIds: restored.map(t => t.id), createProperties: { windowId: 1 } });
    expect(f.api.tabGroups.update).toHaveBeenCalledWith(7, { title: '文档', color: 'blue' });
  });
  it('休眠被拒绝时保留原编号，继续后续页面和分组恢复', async () => {
    const f = fixture(); f.api.tabs.discard.mockRejectedValueOnce(Error('cannot discard'));
    const tabs = Array.from({ length: 11 }, (_, i) => ({ url: 'https://example.com/' + i, title: '页面', pinned: false,
      group: { title: '文档', color: 'blue' as const } }));
    await expect(openStoredTabs(tabs)).resolves.toMatchObject({ opened: 11 });
    expect(f.api.tabs.discard).toHaveBeenCalledTimes(10); expect(f.api.tabs.create).toHaveBeenCalledTimes(11);
    expect(f.pages.get(101)).toMatchObject({ url: tabs[1].url, discarded: false });
    const restored = [...f.pages.values()].filter(t => t.id! >= 100);
    expect(restored.slice(2).every(t => t.discarded)).toBe(true);
    expect(f.api.tabs.group).toHaveBeenCalledWith({ tabIds: restored.map(t => t.id), createProperties: { windowId: 1 } });
    expect(f.api.tabGroups.update).toHaveBeenCalledWith(7, { title: '文档', color: 'blue' });
  });
  it('撤销超过十页的收起，所有地址和分组保留，成功后才移除收起记录', async () => {
    const f = fixture(Array.from({ length: 12 }, (_, i) => makeTab(i + 1, { groupId: 7 })));
    const tabIds = [...f.pages.keys()]; await f.apply({ groups: [], close: [], stash: [{ name: '文档', tabIds }] }, { tabIds, explicitTabIds: [] });
    expect((await f.store.stash())[0].tabs).toHaveLength(12);
    expect((await undoTabApply(f.store, f.session)).opened).toBe(12);
    expect([...f.pages.values()].filter(t => t.url?.startsWith('https://example.com/') && t.url !== 'https://example.com/100').map(t => t.url))
      .toEqual(tabIds.map(id => 'https://example.com/' + id));
    expect(await f.store.stash()).toEqual([]); expect(f.api.tabs.discard).toHaveBeenCalledTimes(11);
  });
  it('组改名、删除单项、打开默认移除，可保留；最近关掉打开和清空', async () => {
    const f = fixture(); await f.apply({ groups: [], close: [], stash: [{ name: '文档', tabIds: [1, 2] }] }, { tabIds: [1, 2], explicitTabIds: [] });
    const lib = createTabTidyLibrary(f.store, f.session); const id = (await f.store.stash())[0].id;
    await lib.stashCommand({ action: 'rename', id, name: '项目 A' }); expect((await f.store.stash())[0].name).toBe('项目 A');
    await lib.stashCommand({ action: 'open', id, tabIndex: 0, keep: true }); expect((await f.store.stash())[0].tabs).toHaveLength(2);
    await lib.stashCommand({ action: 'remove', id, tabIndex: 0 }); expect((await f.store.stash())[0].tabs).toHaveLength(1);
    await lib.stashCommand({ action: 'open', id }); expect(await f.store.stash()).toEqual([]);
    await f.store.saveClosed([{ id: 'closed', closedAt: now, url: 'https://example.com', title: '页面' }]); await lib.closedCommand({ action: 'open', id: 'closed' });
    await lib.closedCommand({ action: 'clear' }); expect(await f.store.closed()).toEqual([]);
  });
  it('200 组和每组 300 的上限拒绝，不丢旧组', async () => {
    const f = fixture(); const group: TabStash = { id: 'one', name: '文档', createdAt: now, source: 'manual', tabs: [{ url: 'https://example.com', title: '页面', pinned: false }] };
    await f.store.saveStash(Array.from({ length: 200 }, () => group)); await expect(archiveTabStash(f.store, group)).rejects.toMatchObject({ reason: 'stash_full' }); expect(await f.store.stash()).toHaveLength(200);
    await f.store.saveStash([]); await expect(archiveTabStash(f.store, { ...group, tabs: Array.from({ length: 301 }, () => group.tabs[0]) })).rejects.toMatchObject({ reason: 'stash_group_full' });
  });
  it('自动收起不动保护项或已有组，空结果不建组；默认关，打开后每天', async () => {
    const f = fixture([makeTab(1), makeTab(2, { active: true }), makeTab(3, { pinned: true }), makeTab(4, { audible: true }), makeTab(5, { groupId: 7 })]);
    expect(autoTabPlan(f.record.snapshot, settings, [5]).stash[0].tabIds).toEqual([1]); expect(autoTabPlan({ ...f.record.snapshot, tabs: [] }, settings, []).stash).toEqual([]);
    const run = vi.fn(async () => null); const auto = createTabTidyAuto(f.store, run); await auto.configure(); await auto.tick(); expect(run).not.toHaveBeenCalled(); expect(f.api.alarms.clear).toHaveBeenCalled();
    await f.store.saveSettings({ ...settings, autoStash: true }); await auto.configure(); await auto.tick(); expect(f.api.alarms.create).toHaveBeenCalledWith('omem.tabs.auto-stash', { periodInMinutes: 1440 }); expect(run).toHaveBeenCalledOnce();
  });
  it('自动收起先筛闲置，最近三百页不会挤掉旧页，仍遵守单组上限', () => {
    const recent = Array.from({ length: 300 }, (_, i) => makeTab(i + 1, { lastAccessed: now }));
    const old = makeTab(999);
    const windows = [{ id: 1, type: 'normal', tabs: [...recent, old] }] as chrome.windows.Window[];
    expect(buildTabSnapshot(windows, settings, [], now).snapshot.tabs.some(t => t.tabId === 999)).toBe(false);
    expect(buildAutoTabSnapshot(windows, settings, now).snapshot.tabs.map(t => t.tabId)).toEqual([999]);
    const many = [{ id: 1, type: 'normal', tabs: Array.from({ length: 301 }, (_, i) => makeTab(i + 1)) }] as chrome.windows.Window[];
    const record = buildAutoTabSnapshot(many, settings, now);
    expect(record.snapshot.tabs).toHaveLength(300); expect(record.snapshot.omitted).toBe(1);
  });
});
