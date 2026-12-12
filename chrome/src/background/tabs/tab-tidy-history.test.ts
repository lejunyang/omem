import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadTabLastApply, consumeStashedUndo } from "./tab-tidy-history.ts";
import { TAB_LAST_APPLY_KEY, type TabStash } from "../../shared/tabs/tab-tidy.ts";
import type { StorageItems } from "../../shared/extension-storage.ts";

const tabs = [1, 2, 3].map(i => ({ url: `https://example.com/${i}`, title: `页面 ${i}`, pinned: false }));
const stash: TabStash[] = [{ id: 'group', name: '文档', createdAt: 1, source: 'plan', tabs: tabs.slice(0, 2) }];
const result = { grouped: 0, closed: 1, stashed: 2, skipped: [], decision: 'applied' };
function area(value: unknown) {
  const data: StorageItems = { [TAB_LAST_APPLY_KEY]: value }; const writes: StorageItems[] = [];
  return { writes, async get() { return data; }, async set(items: StorageItems) { writes.push(items); Object.assign(data, structuredClone(items)); } };
}
beforeEach(() => vi.stubGlobal('chrome', { runtime: {} }));
afterEach(() => vi.unstubAllGlobals());
describe('撤销记录归一化', () => {
  it.each([undefined, null, 1, 'bad', [], {}, { result: {} }].map(raw => [raw]))('坏数据安全读取且不写回（%j）', async raw => {
    const session = area(raw); expect(await loadTabLastApply(session, stash)).toBeNull(); expect(session.writes).toEqual([]);
  });
  it('新形状过滤坏引用和坏页面，数字键列表可读且不写回', async () => {
    const session = area({ result, closedTabs: { 0: tabs[2], 1: {} }, stashIds: { 0: 'group', 1: 1 }, stashedTabs: {
      0: { stashId: 'group', tabIndex: 1 }, 1: { stashId: 'group', tabIndex: -1 }, 2: { stashId: 'other', tabIndex: 0 }, 3: null,
    } });
    expect(await loadTabLastApply(session, stash)).toEqual({ result, closedTabs: [tabs[2]], stashIds: ['group'], stashedTabs: [{ stashId: 'group', tabIndex: 1 }] });
    expect(session.writes).toEqual([]);
  });
  it('旧混合记录按执行顺序拆分，只对应仍在收起列表中的完整条目，不写回', async () => {
    const session = area({ result, tabs, stashIds: ['group'] });
    expect(await loadTabLastApply(session, [{ ...stash[0], tabs: [tabs[1]] }])).toEqual({ result, closedTabs: [tabs[2]], stashIds: ['group'],
      stashedTabs: [{ stashId: 'group', tabIndex: 0 }] });
    expect(session.writes).toEqual([]);
    await consumeStashedUndo(session, stash, 'group', undefined, false);
    expect(await loadTabLastApply(session, stash)).toEqual({ result, closedTabs: [tabs[2]], stashIds: [], stashedTabs: [] });
  });
});
