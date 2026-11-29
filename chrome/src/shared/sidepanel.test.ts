import { describe, expect, it } from "vitest";
import type { StorageAreaLike } from "./extension-storage";
import {
  isSidepanelMessage,
  loadPendingView,
  loadSidepanelView,
  normalizePendingView,
  normalizeSidepanelView,
  PENDING_VIEW_TTL_MS,
  saveSidepanelView,
  SIDEPANEL_PENDING_VIEW_KEY,
  SIDEPANEL_VIEW_STORAGE_KEY
} from "./sidepanel";

const known = ["pick", "record"] as const;

function memoryArea(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  const writes: Array<Record<string, unknown>> = [];
  const area: StorageAreaLike = {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(data);
      return Object.fromEntries(list.filter((key) => key in data).map((key) => [key, data[key]]));
    },
    async set(items) {
      writes.push(items);
      Object.assign(data, items);
    }
  };
  return { area, data, writes };
}

describe("侧边栏的页面", () => {
  it("只认注册过的页面 id", () => {
    expect(normalizeSidepanelView("record", known)).toBe("record");
    expect(normalizeSidepanelView("diagnose", known)).toBeNull();
    expect(normalizeSidepanelView({ 0: "pick" }, known)).toBeNull();
    expect(normalizeSidepanelView(undefined, known)).toBeNull();
  });

  it("读回上次停的页面；旧版本存的、数字键对象、没有这个 key 都当没存过，读的时候不回写", async () => {
    const saved = memoryArea();
    await saveSidepanelView(saved.area, "record", {});
    expect(saved.data[SIDEPANEL_VIEW_STORAGE_KEY]).toBe("record");
    await expect(loadSidepanelView(saved.area, known, {})).resolves.toBe("record");

    const removedPage = memoryArea({ [SIDEPANEL_VIEW_STORAGE_KEY]: "diagnose" });
    await expect(loadSidepanelView(removedPage.area, known, {})).resolves.toBeNull();

    const numeric = memoryArea({ [SIDEPANEL_VIEW_STORAGE_KEY]: { 0: "record" } });
    await expect(loadSidepanelView(numeric.area, known, {})).resolves.toBeNull();

    const empty = memoryArea();
    await expect(loadSidepanelView(empty.area, known, {})).resolves.toBeNull();
    expect(empty.writes).toEqual([]);
    expect(SIDEPANEL_VIEW_STORAGE_KEY in empty.data).toBe(false);
  });

  it("要求显示的那一页：过期、给别的窗口、页面不认识的都不算", () => {
    const now = 1_000_000;
    expect(normalizePendingView({ view: "pick", windowId: 3, at: now - 1000 }, known, 3, now)).toBe("pick");
    expect(normalizePendingView({ view: "pick", at: now }, known, 3, now)).toBe("pick");
    expect(normalizePendingView({ view: "pick", windowId: 4, at: now }, known, 3, now)).toBeNull();
    expect(normalizePendingView({ view: "pick", at: now - PENDING_VIEW_TTL_MS - 1 }, known, 3, now)).toBeNull();
    expect(normalizePendingView({ view: "nope", at: now }, known, 3, now)).toBeNull();
    expect(normalizePendingView({ view: "pick" }, known, 3, now)).toBeNull();
    expect(normalizePendingView(null, known, 3, now)).toBeNull();
  });

  it("从 session 里读要求的那一页", async () => {
    const now = Date.now();
    const session = memoryArea({ [SIDEPANEL_PENDING_VIEW_KEY]: { view: "record", windowId: 7, at: now } });
    await expect(loadPendingView(session.area, known, 7, now, {})).resolves.toBe("record");
    await expect(loadPendingView(memoryArea().area, known, 7, now, {})).resolves.toBeNull();
  });

  it("认出打开侧边栏的消息", () => {
    expect(isSidepanelMessage({ type: "omem-side:open", view: "pick" })).toBe(true);
    expect(isSidepanelMessage({ type: "omem-pick:start" })).toBe(false);
    expect(isSidepanelMessage(null)).toBe(false);
  });
});
