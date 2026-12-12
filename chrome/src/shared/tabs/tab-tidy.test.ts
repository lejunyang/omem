import { describe, expect, it } from "vitest";
import { DEFAULT_TAB_SETTINGS as settings, normalizeTabSettings, normalizeTabStash, normalizeClosedTabs, normalizeTabProposal, tabPlanSchema,
  duplicateTabPlan, idleTabPlan, siteTabPlan, CLOSED_TTL, TAB_SETTINGS_KEY, TAB_STASH_KEY, TAB_CLOSED_KEY, TAB_PROPOSAL_KEY } from "./tab-tidy.ts";
import { createTabTidyStore } from "./tab-tidy-store.ts";
import { buildTabSnapshot } from "../../background/tabs/tab-tidy-snapshot.ts";
import type { StorageItems } from "../extension-storage.ts";
const now = Date.now();
const tab = (id: number, url = 'https://www.example.com/a?token=secret', extra = {}) => ({ id, url, title: '项目 A', windowId: 1, index: id,
  pinned: false, active: false, audible: false, discarded: false, lastAccessed: now - id * 60000, ...extra }) as chrome.tabs.Tab;
const window = (tabs: chrome.tabs.Tab[], extra = {}) => ({ id: 1, type: 'normal', incognito: false, tabs, ...extra }) as chrome.windows.Window;
const stash = { id: 'one', name: '项目 A', source: 'manual', createdAt: now, tabs: [{ url: 'https://example.com/?token=secret', title: '页面', pinned: false }] };
function area(data: StorageItems = {}) { const writes: StorageItems[] = []; return { writes, async get() { return data; }, async set(items: StorageItems) { writes.push(items); Object.assign(data, items); } }; }
describe('清单和本地规则', () => {
  it('无痕、非 http 和非普通窗口跳过，两档地址都不泄露凭据', () => {
    const windows = [window([tab(1), tab(2, 'chrome://newtab')]), window([tab(3)], { incognito: true }), window([tab(4)], { type: 'popup' })];
    const redacted = buildTabSnapshot(windows, settings, [], now);
    expect(redacted.snapshot.skipped).toEqual({ incognito: 1, nonHttp: 1 });
    expect(redacted.snapshot.tabs[0].url).not.toContain('secret'); expect(redacted.urls[1]).toContain('secret');
    expect(buildTabSnapshot(windows, { ...settings, urls: 'origin' }, [], now).snapshot.tabs[0].url).toBe('https://www.example.com');
  });
  it('按遮盖前地址忽略片段找最近重复；不同敏感值不会被合成重复', () => {
    const s = buildTabSnapshot([window([tab(1), tab(2, 'https://www.example.com/a?token=secret#part'), tab(3, 'https://www.example.com/a?token=other')])], settings, [], now).snapshot;
    expect(s.tabs[1].duplicateOf).toBe(1); expect(s.tabs[2].duplicateOf).toBeUndefined();
    expect(duplicateTabPlan(s, settings).close).toEqual([{ tabId: 2, reason: '和另一个标签页重复' }]);
  });
  it('截断到最近访问的 300 项，分组和闲置分钟可读', () => {
    const s = buildTabSnapshot([window(Array.from({ length: 305 }, (_, i) => tab(i + 1, 'https://example.com/' + i, { groupId: 7 })))], settings,
      [{ id: 7, title: '文档', color: 'blue' } as chrome.tabGroups.TabGroup], now).snapshot;
    expect(s.tabs).toHaveLength(300); expect(s.omitted).toBe(5); expect(s.tabs[0].group?.title).toBe('文档'); expect(s.tabs[0].idleMinutes).toBe(1);
  });
  it('闲置只收非保护的，按站点分组不动已有组，空结果不建组', () => {
    const tabs = [tab(1, 'https://www.example.com/a'), tab(2, 'https://example.com/b'), tab(3, 'https://example.com/c', { groupId: 7 }),
      ...['active', 'pinned', 'audible'].map((key, i) => tab(4 + i, 'https://other.com/', { [key]: true }))];
    const s = buildTabSnapshot([window(tabs.map(t => ({ ...t, lastAccessed: now - 8 * 86400000 })))], settings,
      [{ id: 7, title: '文档', color: 'blue' } as chrome.tabGroups.TabGroup], now).snapshot;
    expect(idleTabPlan(s, settings).stash[0].tabIds).toEqual([1, 2, 3]);
    expect(siteTabPlan(s, settings).groups[0]).toEqual({ title: 'example.com', tabIds: [1, 2] });
    expect(idleTabPlan({ ...s, tabs: [] }, settings).stash).toEqual([]);
  });
  it('没有分组元数据权限仍跳过已有组，同名分组重复 id 被拦', () => {
    const record = buildTabSnapshot([window([tab(1, 'https://example.com/a', { groupId: 7 }), tab(2, 'https://example.com/b'), tab(3, 'https://example.com/c')])], settings, [], now);
    expect(record.snapshot.tabs[0].group).toBeUndefined();
    expect(siteTabPlan({ ...record.snapshot, groupedIds: record.groupedIds }, settings).groups[0].tabIds).toEqual([2, 3]);
    expect(tabPlanSchema.safeParse({ groups: [{ title: '文档', tabIds: [1, 1] }], stash: [], close: [] }).success).toBe(false);
  });
});
describe('存储迁移', () => {
  it('所有键的缺键、坏数据和数字键对象安全读取，不回写', async () => {
    for (const raw of [undefined, null, 1, 'bad', [], [stash], { '0': stash }]) {
      const local = area({ [TAB_SETTINGS_KEY]: raw, [TAB_STASH_KEY]: raw, [TAB_CLOSED_KEY]: raw }); const session = area({ [TAB_PROPOSAL_KEY]: raw });
      const store = createTabTidyStore(local, session, {});
      await store.settings(); await store.stash(); await store.closed(); await store.proposal(); await store.snapshots();
      expect(local.writes).toEqual([]); expect(session.writes).toEqual([]);
    }
    expect(normalizeTabStash({ '0': stash })).toEqual([stash]);
    expect(normalizeTabSettings({ idleDays: -1, autoStash: 'yes', urls: 'full' })).toEqual(settings);
    expect(normalizeTabProposal({})).toBeNull();
  });
  it('收起不截掉旧组，完整地址保留；最近关闭七天、最多 500 条', () => {
    expect(normalizeTabStash(Array.from({ length: 201 }, () => stash))).toHaveLength(201);
    expect(normalizeTabStash([stash])[0].tabs[0].url).toContain('secret');
    const closed = Array.from({ length: 502 }, (_, i) => ({ id: String(i), closedAt: now + i, url: 'https://example.com', title: '页面' }));
    expect(normalizeClosedTabs([{ ...closed[0], closedAt: now - CLOSED_TTL - 1 }, ...closed], now)).toHaveLength(500);
    expect(normalizeClosedTabs(closed, now)[0].id).toBe('2');
  });
  it('读时清理过期，缺键仍不写；写后核对内容而非只检查 key', async () => {
    const local = area({ [TAB_CLOSED_KEY]: [{ id: 'old', closedAt: now - CLOSED_TTL - 1, url: 'https://example.com', title: '旧页' }] });
    expect(await createTabTidyStore(local, area(), {}).closed()).toEqual([]); expect(local.writes).toHaveLength(1);
    const broken = { async get() { return { [TAB_STASH_KEY]: [] }; }, async set() {} };
    await expect(createTabTidyStore(broken, area(), {}).saveStash([stash as never])).rejects.toThrow('核对失败');
  });
  it('Chrome 重排对象键仍算写成功，改值才算失败；方案和清单可跨 worker 读取', async () => {
    const data: StorageItems = {};
    const sorted = { async get() { return data; }, async set(items: StorageItems) {
      data[TAB_STASH_KEY] = [{ tabs: [{ title: '页面', url: 'https://example.com/?token=secret', pinned: false }], source: 'manual', name: '项目 A', createdAt: now, id: 'one' }];
    } };
    await expect(createTabTidyStore(sorted, area(), {}).saveStash([stash as never])).resolves.toBeUndefined();
    const session = area(); const store = createTabTidyStore(area(), session, {});
    const record = buildTabSnapshot([window([tab(1)])], settings, [], now); await store.saveSnapshot({ ...record, assistant: true });
    const proposal = { id: 'one', plan: { groups: [], close: [], stash: [] }, snapshotAt: now, from: 'assistant' as const, taskId: 'task' };
    await store.saveProposal(proposal); expect(await createTabTidyStore(area(), session, {}).proposal()).toEqual(proposal);
    expect((await store.snapshots())[0].assistant).toBe(true);
    expect(normalizeTabProposal(proposal)).toEqual(proposal);
    expect(normalizeClosedTabs({ '0': { id: 'one', closedAt: now, url: 'https://example.com', title: '页面' } }, now)).toHaveLength(1);
  });
});
