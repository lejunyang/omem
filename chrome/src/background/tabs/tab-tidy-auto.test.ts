import { afterEach, expect, it, vi } from "vitest";
import { createTabTidyService } from "./tab-tidy-service.ts";
import { TAB_AUTO_ALARM } from "./tab-tidy-auto.ts";
import { TAB_AUTO_KEY, TAB_STASH_KEY, type TabStash } from "../../shared/tabs/tab-tidy.ts";
import type { StorageItems } from "../../shared/extension-storage.ts";

const day = 86400000;
function event<T extends (...args: any[]) => void>() {
  const listeners = new Set<T>();
  return { addListener: (listener: T) => listeners.add(listener), emit: (...args: Parameters<T>) => {
    for (const listener of listeners) listener(...args);
  }, reset: () => listeners.clear() };
}
/** alarm 和存储属于浏览器；重启后台只替换监听，不能重置它们的执行时间。 */
function fixture() {
  const onChanged = event<(changes: Record<string, chrome.storage.StorageChange>, area: string) => void>();
  const onAlarm = event<(alarm: chrome.alarms.Alarm) => void>();
  const onMessage = event<() => void>(); const onConnect = event<() => void>();
  function area(name: string) {
    const data: StorageItems = {};
    return { data, async get() { return structuredClone(data); }, async set(items: StorageItems) {
      const changes = Object.fromEntries(Object.entries(items).map(([key, newValue]) => [key, { oldValue: data[key], newValue }]));
      Object.assign(data, structuredClone(items)); onChanged.emit(changes, name);
    } };
  }
  const local = area("local"); const session = area("session");
  const alarms = new Map<string, chrome.alarms.Alarm>(); const timers = new Map<string, ReturnType<typeof setTimeout>>();
  function schedule(alarm: chrome.alarms.Alarm) {
    timers.set(alarm.name, setTimeout(() => {
      onAlarm.emit({ ...alarm });
      alarm.scheduledTime += alarm.periodInMinutes! * 60000; schedule(alarm);
    }, alarm.scheduledTime - Date.now()));
  }
  const pages = new Map([1, 2].map(id => [id, { id, windowId: 1, index: id - 1, url: `https://example.com/${id}`, title: `页面 ${id}`,
    pinned: false, active: id === 2, audible: false, discarded: false, groupId: -1, lastAccessed: Date.now() - 8 * day }]));
  const api = {
    runtime: { onMessage, onConnect, getURL: (path: string) => "chrome-extension://test/" + path, sendMessage: vi.fn(async () => {}) },
    storage: { local, session, onChanged },
    alarms: { onAlarm, get: vi.fn(async (name: string) => structuredClone(alarms.get(name))),
      create: vi.fn(async (name: string, info: chrome.alarms.AlarmCreateInfo) => {
        clearTimeout(timers.get(name));
        const alarm = { name, periodInMinutes: info.periodInMinutes, scheduledTime: Date.now() + info.periodInMinutes! * 60000 };
        alarms.set(name, alarm); schedule(alarm);
      }), clear: vi.fn(async (name: string) => { clearTimeout(timers.get(name)); timers.delete(name); return alarms.delete(name); }) },
    windows: { getAll: vi.fn(async () => [{ id: 1, type: "normal", incognito: false, tabs: [...pages.values()] }]) },
    tabs: { get: vi.fn(async (id: number) => pages.get(id)), query: vi.fn(async () => [...pages.values()]),
      remove: vi.fn(async (id: number) => { pages.delete(id); }), create: vi.fn(async () => ({})) },
    permissions: { contains: vi.fn(async () => false) },
    action: { setBadgeText: vi.fn(async () => {}), getBadgeText: vi.fn(async () => "") },
  };
  vi.stubGlobal("chrome", api);
  let service = createTabTidyService(); service.install();
  return { api, local, alarms, pages, get service() { return service; }, restart() {
    onChanged.reset(); onAlarm.reset(); onMessage.reset(); onConnect.reset();
    service = createTabTidyService(); service.install();
  } };
}
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each(["后台重新安装", "保存地址详略设置"])("%s 保留原 alarm，在原截止时间自动收起", async action => {
  vi.useFakeTimers(); const f = fixture();
  await f.service.message({ type: "omem-tabs:settings:set", settings: { autoStash: true } });
  const scheduledTime = f.alarms.get(TAB_AUTO_ALARM)!.scheduledTime;
  f.api.alarms.get.mockClear(); f.api.alarms.create.mockClear();
  await vi.advanceTimersByTimeAsync(6 * 3600000);
  if (action === "后台重新安装") f.restart();
  else await f.service.message({ type: "omem-tabs:settings:set", settings: { urls: "origin" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.api.alarms.get).toHaveBeenCalledWith(TAB_AUTO_ALARM);
  expect(f.alarms.get(TAB_AUTO_ALARM)!.scheduledTime).toBe(scheduledTime);
  expect(f.api.alarms.create).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(scheduledTime - Date.now() - 1);
  expect(f.api.tabs.remove).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.api.tabs.remove).toHaveBeenCalledExactlyOnceWith(1);
  expect(f.pages.has(2)).toBe(true);
  expect((f.local.data[TAB_STASH_KEY] as TabStash[])[0]).toMatchObject({ source: "auto", tabs: [{ url: "https://example.com/1" }] });
  expect(f.local.data[TAB_AUTO_KEY]).toEqual({ at: scheduledTime, count: 1 });
});

it("启用时补建缺失 alarm，周期变化时重建，已有正确周期保留", async () => {
  vi.useFakeTimers(); const f = fixture();
  await f.service.message({ type: "omem-tabs:settings:set", settings: { autoStash: true } });
  expect(f.api.alarms.create).toHaveBeenCalledWith(TAB_AUTO_ALARM, { periodInMinutes: 1440 });
  await f.api.alarms.clear(TAB_AUTO_ALARM);
  await vi.advanceTimersByTimeAsync(3600000); f.api.alarms.create.mockClear();
  await f.service.auto.configure();
  expect(f.api.alarms.create).toHaveBeenCalledExactlyOnceWith(TAB_AUTO_ALARM, { periodInMinutes: 1440 });
  expect(f.alarms.get(TAB_AUTO_ALARM)!.scheduledTime).toBe(Date.now() + day);
  await f.api.alarms.create(TAB_AUTO_ALARM, { periodInMinutes: 60 }); f.api.alarms.create.mockClear();
  await f.service.auto.configure();
  expect(f.api.alarms.create).toHaveBeenCalledExactlyOnceWith(TAB_AUTO_ALARM, { periodInMinutes: 1440 });
  const scheduledTime = f.alarms.get(TAB_AUTO_ALARM)!.scheduledTime; f.api.alarms.create.mockClear();
  await vi.advanceTimersByTimeAsync(3600000); await f.service.auto.configure();
  expect(f.alarms.get(TAB_AUTO_ALARM)!.scheduledTime).toBe(scheduledTime);
  expect(f.api.alarms.create).not.toHaveBeenCalled();
});

it("关闭自动收起清除 alarm，不会在原截止时间执行", async () => {
  vi.useFakeTimers(); const f = fixture();
  await f.service.message({ type: "omem-tabs:settings:set", settings: { autoStash: true } });
  await vi.advanceTimersByTimeAsync(3600000);
  await f.service.message({ type: "omem-tabs:settings:set", settings: { autoStash: false } });
  expect(f.api.alarms.clear).toHaveBeenCalledWith(TAB_AUTO_ALARM); expect(f.alarms.has(TAB_AUTO_ALARM)).toBe(false);
  await vi.advanceTimersByTimeAsync(day); expect(f.api.tabs.remove).not.toHaveBeenCalled();
});
