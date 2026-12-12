import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadRestoredTabTitles, saveRestoredTabTitles, TAB_RESTORED_KEY } from "./tab-tidy-restored.ts";
import type { StorageItems } from "../extension-storage.ts";
beforeEach(() => vi.stubGlobal('chrome', { runtime: {} }));
afterEach(() => vi.unstubAllGlobals());

it.each([undefined, null, false, 'bad', [null, {}, { tabId: 1, url: 'about:blank', title: '页面' }]])('恢复标题的坏值只读不回写：%j', async raw => {
  const area = { get: async () => ({ [TAB_RESTORED_KEY]: raw }), set: vi.fn() };
  expect(await loadRestoredTabTitles(area)).toEqual([]); expect(area.set).not.toHaveBeenCalled();
});
it('恢复标题兼容数字键对象；保存时清掉已关闭的编号并覆盖现有编号', async () => {
  let data: StorageItems = { [TAB_RESTORED_KEY]: { 0: { tabId: 1, url: 'https://example.com/one', title: '旧标题' },
    1: { tabId: 2, url: 'https://example.com/two', title: '已关闭' }, 2: {} } };
  const area = { get: async () => data, set: vi.fn(async (items: StorageItems) => { data = items; }) };
  expect(await loadRestoredTabTitles(area)).toHaveLength(2); expect(area.set).not.toHaveBeenCalled();
  const title = { tabId: 1, url: 'https://example.com/new', title: '新标题' };
  await saveRestoredTabTitles(area, [title], new Set([1]));
  expect(await loadRestoredTabTitles(area)).toEqual([title]);
});
