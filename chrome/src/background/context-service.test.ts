import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorageAreaLike } from "../shared/extension-storage";
import { DEFAULT_HERE_SETTINGS, type HereSettings } from "../shared/here/here-settings";
import { PAGE_CONTEXT_DWELL_MS, PAGE_CONTEXT_TTL_MS, type PageContextStateMessage } from "../shared/here/page-context";
import { type ContextServiceDeps, createContextService, type TabInfo } from "./context-service";

/** 假的 chrome.storage.session（Promise 风格）。 */
function memoryArea(): StorageAreaLike {
  const data: Record<string, unknown> = {};
  return {
    get: async (keys) => Object.fromEntries((Array.isArray(keys) ? keys : [keys as string]).filter((k) => k in data).map((k) => [k, data[k]])),
    set: async (items) => void Object.assign(data, items)
  } as StorageAreaLike;
}

const answer = { groups: [{ id: "url-sources", total: 2, items: [{ type: "source", id: "s-1", title: "退款操作说明", kind: "web", spaceId: "p", updatedAt: "" }] }] };

/** 已对所有网站同意过的设置：同意之外的那些用例照旧（同意本身另有一组用例） */
const consented = (patch: Partial<HereSettings> = {}): HereSettings => ({ ...DEFAULT_HERE_SETTINGS, allowAll: true, ...patch });

function setup(tabs: TabInfo[], settings: HereSettings = consented()) {
  let active = tabs[0];
  let now = 1_000_000;
  let loggedIn = true;
  let recording = false;
  const badges = new Map<number, string>();
  const fetchContext = vi.fn(async (_connectionId: string, _body: { url: string; title?: string; heading?: string }): Promise<unknown> => answer);
  const deps: ContextServiceDeps = {
    activeTab: async () => active,
    heading: async () => "退款管理",
    fetchContext,
    cache: memoryArea(),
    runtime: {},
    now: () => now,
    ownPageUrl: "chrome-extension://ext/sidepanel.html",
    backgroundConnection: async () => (loggedIn ? { connectionId: "c-bg" } : null),
    setBadge: (tabId, text) => badges.set(tabId, text),
    globalBadgeBusy: async () => recording
  };
  const service = createContextService(deps);
  // 设置同步生效（windowIds 为空，不触发 refresh）
  void service.setSettings(settings, []);
  const messages: PageContextStateMessage[] = [];
  let onMessage: (message: unknown) => void = () => undefined;
  let onDisconnect: () => void = () => undefined;
  service.connect({
    postMessage: (message) => messages.push(message as PageContextStateMessage),
    onMessage: { addListener: (fn) => (onMessage = fn) },
    onDisconnect: { addListener: (fn) => (onDisconnect = fn) }
  });
  return {
    fetchContext,
    messages,
    statuses: () => messages.map((m) => m.state?.status ?? "none"),
    watch: (connected = true) => onMessage({ type: "omem-here:watch", windowId: 1, connected, connectionId: "c1" }),
    switchTo: async (tab: TabInfo) => {
      active = tab;
      await service.refresh(1);
    },
    close: () => onDisconnect(),
    service,
    badges,
    logout: () => (loggedIn = false),
    setRecording: (on: boolean) => (recording = on),
    advance: (ms: number) => (now += ms)
  };
}

const tab = (id: number, url: string, extra: Partial<TabInfo> = {}): TabInfo => ({ id, windowId: 1, url, title: "退款管理 · 示例商城后台", incognito: false, ...extra });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("「这一页」的查询", () => {
  it("侧边栏连上后先显示地址，停留 3 秒才查，带上标题和 h1", async () => {
    const t = setup([tab(7, "https://shop.example.test/admin/refunds?utm_source=x")]);
    t.watch();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.statuses()).toEqual(["waiting"]);
    expect(t.messages[0].state?.url).toBe("shop.example.test/admin/refunds");
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.statuses()).toEqual(["waiting", "loading", "ready"]);
    expect(t.fetchContext).toHaveBeenCalledWith("c1", { url: "https://shop.example.test/admin/refunds", title: "退款管理 · 示例商城后台", heading: "退款管理" });
    expect(t.messages[2].state?.result?.groups[0].total).toBe(2);
  });

  it("3 秒内又换了页：前一页不查", async () => {
    const t = setup([tab(7, "https://shop.example.test/a")]);
    t.watch();
    await vi.advanceTimersByTimeAsync(1000);
    await t.switchTo(tab(8, "https://shop.example.test/b"));
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).toHaveBeenCalledTimes(1);
    expect(t.fetchContext.mock.calls[0][1]).toMatchObject({ url: "https://shop.example.test/b" });
  });

  it("15 分钟内回到同一页用缓存，不再查；过了 15 分钟重查", async () => {
    const t = setup([tab(7, "https://shop.example.test/a")]);
    t.watch();
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    await t.switchTo(tab(8, "https://shop.example.test/a/?utm_medium=y"));
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).toHaveBeenCalledTimes(1);
    expect(t.statuses().at(-1)).toBe("ready");
    t.advance(PAGE_CONTEXT_TTL_MS);
    await t.switchTo(tab(7, "https://shop.example.test/a"));
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).toHaveBeenCalledTimes(2);
  });

  it("不是网页、无痕窗口、没连上 omem：只显示地址，不查", async () => {
    const t = setup([tab(7, "chrome://extensions")]);
    t.watch();
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    await t.switchTo(tab(8, "https://shop.example.test/a", { incognito: true }));
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    // 连接断了：侧边栏再发一次 watch，后台马上重看；紧接着又换页，只留最后一次的结果
    t.watch(false);
    await t.switchTo(tab(9, "https://shop.example.test/b"));
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).not.toHaveBeenCalled();
    const skips = t.messages.map((m) => m.state?.skip);
    expect(skips.slice(0, 2)).toEqual(["not-web", "incognito"]);
    expect(skips.at(-1)).toBe("offline");
  });

  it("侧边栏关了（连接断开）就不再查", async () => {
    const t = setup([tab(7, "https://shop.example.test/a")]);
    t.watch();
    await vi.advanceTimersByTimeAsync(1000);
    t.close();
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).not.toHaveBeenCalled();
  });

  it("查询失败：报 error（侧边栏只显示地址），不缓存，下次再查", async () => {
    const t = setup([tab(7, "https://shop.example.test/a")]);
    t.fetchContext.mockRejectedValueOnce(new Error("连不上"));
    t.watch();
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.statuses().at(-1)).toBe("error");
    await t.switchTo(tab(7, "https://shop.example.test/a"));
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).toHaveBeenCalledTimes(2);
    expect(t.statuses().at(-1)).toBe("ready");
  });

  it("切到侧边栏自己的页面（当成标签页打开时）不算换页", async () => {
    const t = setup([tab(7, "https://shop.example.test/a")]);
    t.watch();
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    const before = t.messages.at(-1);
    await t.switchTo(tab(3, "chrome-extension://ext/sidepanel.html"));
    expect(t.messages.at(-1)).toEqual(before);
    expect(t.messages.at(-1)?.state?.url).toBe("shop.example.test/a");
  });

  it("本人排除的站点、搜索结果页不查；搜索页那一项关掉以后照查", async () => {
    const t = setup([tab(7, "https://admin.example.test/a")]);
    await t.service.setSettings(consented({ background: false, excluded: ["*.example.test"], skipSearch: true }), []);
    t.watch();
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    await t.switchTo(tab(8, "https://www.bing.com/search?q=%E9%80%80%E6%AC%BE"));
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).not.toHaveBeenCalled();
    expect(t.messages.map((m) => m.state?.skip)).toEqual(["excluded", "search"]);
    await t.service.setSettings(consented({ background: false, excluded: [], skipSearch: false }), [1]);
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).toHaveBeenCalledTimes(1);
  });
});

describe("侧边栏关着也查", () => {
  it("默认关：侧边栏没开的窗口不查，也不标数", async () => {
    const t = setup([tab(7, "https://shop.example.test/a")]);
    await t.service.refresh(1);
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).not.toHaveBeenCalled();
    expect(t.badges.size).toBe(0);
  });

  it("开了以后用当前选中的连接查，有内容在图标上标数；关掉时清掉角标", async () => {
    const t = setup([tab(7, "https://shop.example.test/a")]);
    await t.service.setSettings(consented({ background: true, excluded: [], skipSearch: true }), [1]);
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).toHaveBeenCalledWith("c-bg", expect.objectContaining({ url: "https://shop.example.test/a" }));
    expect(t.badges.get(7)).toBe("2");
    // 没有内容的一页：清掉之前没标过的不调用
    t.fetchContext.mockResolvedValueOnce({ groups: [] });
    await t.switchTo(tab(8, "https://shop.example.test/b"));
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.badges.has(8)).toBe(false);
    await t.service.setSettings(consented({ background: false, excluded: [], skipSearch: true }), [1]);
    expect(t.badges.get(7)).toBe("");
  });

  it("录制中不标数（REC 优先），已标的清掉；录完标回来", async () => {
    const t = setup([tab(7, "https://shop.example.test/a")]);
    await t.service.setSettings(consented({ background: true, excluded: [], skipSearch: true }), [1]);
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.badges.get(7)).toBe("2");
    t.setRecording(true);
    await t.service.recheckBadges();
    expect(t.badges.get(7)).toBe("");
    await t.switchTo(tab(7, "https://shop.example.test/a"));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.badges.get(7)).toBe("");
    t.setRecording(false);
    await t.service.recheckBadges();
    expect(t.badges.get(7)).toBe("2");
  });

  it("没登录（没有可用的连接）不查", async () => {
    const t = setup([tab(7, "https://shop.example.test/a")]);
    t.logout();
    await t.service.setSettings(consented({ background: true, excluded: [], skipSearch: true }), [1]);
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).not.toHaveBeenCalled();
  });
});

describe("按站点同意", () => {
  it("没同意过的站点：不查，状态带 consent 和要问的站点；同意这个站点后不等 3 秒立刻查", async () => {
    const t = setup([tab(7, "https://shop.example.com/orders?id=1")], DEFAULT_HERE_SETTINGS);
    t.watch();
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).not.toHaveBeenCalled();
    expect(t.messages.at(-1)?.state).toMatchObject({ status: "skipped", skip: "consent", site: "shop.example.com" });
    await t.service.setSettings({ ...DEFAULT_HERE_SETTINGS, allowed: ["shop.example.com"] }, [1]);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.fetchContext).toHaveBeenCalledTimes(1);
    expect(t.statuses().at(-1)).toBe("ready");
  });

  it("同意过的站点换页照常等 3 秒；别的站点再问；非默认端口算进站点", async () => {
    const t = setup([tab(7, "https://shop.example.com/a")], { ...DEFAULT_HERE_SETTINGS, allowed: ["shop.example.com"] });
    t.watch();
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    await t.switchTo(tab(7, "https://shop.example.com/b"));
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS - 1);
    expect(t.fetchContext).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.fetchContext).toHaveBeenCalledTimes(2);
    await t.switchTo(tab(8, "http://127.0.0.1:5173/x"));
    expect(t.messages.at(-1)?.state).toMatchObject({ skip: "consent", site: "127.0.0.1:5173" });
  });

  it("排除赢过同意；侧边栏关着也查同样只查同意过的", async () => {
    const t = setup([tab(7, "https://shop.example.com/a")], { ...DEFAULT_HERE_SETTINGS, allowAll: true, excluded: ["shop.example.com"] });
    t.watch();
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.messages.at(-1)?.state?.skip).toBe("excluded");
    t.close();
    await t.service.setSettings({ ...DEFAULT_HERE_SETTINGS, background: true }, [1]);
    await vi.advanceTimersByTimeAsync(PAGE_CONTEXT_DWELL_MS);
    expect(t.fetchContext).not.toHaveBeenCalled();
    expect(t.badges.size).toBe(0);
  });
});
