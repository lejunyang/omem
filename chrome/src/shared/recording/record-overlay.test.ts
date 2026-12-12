import { describe, expect, it } from "vitest";
import type { StorageAreaLike } from "../extension-storage";
import { DEFAULT_RECORD_OVERLAY, formatElapsed, loadRecordOverlay, normalizeRecordOverlay, RECORD_OVERLAY_STORAGE_KEY, saveRecordOverlay } from "./record-overlay";

/** 一个 Promise 形态的假 storage，记下写了几次 */
function memoryArea(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  let writes = 0;
  const area: StorageAreaLike = {
    get: async (keys) => {
      const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(data);
      return Object.fromEntries(list.filter((key) => key in data).map((key) => [key, data[key]]));
    },
    set: async (items) => {
      writes += 1;
      Object.assign(data, items);
    }
  };
  return { area, data, writes: () => writes };
}

describe("录制时页面上的控制条和红框（omem.record.overlay）", () => {
  it("没存过、类型不对时两样都开", () => {
    for (const value of [undefined, null, "on", 1, []]) expect(normalizeRecordOverlay(value)).toEqual(DEFAULT_RECORD_OVERLAY);
    expect(normalizeRecordOverlay({ bar: "no", frame: 0 })).toEqual(DEFAULT_RECORD_OVERLAY);
  });

  it("只存了一项时另一项用默认值", () => {
    expect(normalizeRecordOverlay({ frame: false })).toEqual({ bar: true, frame: false });
    expect(normalizeRecordOverlay({ bar: false })).toEqual({ bar: false, frame: true });
  });

  it("认一个布尔（两样一起开关）", () => {
    expect(normalizeRecordOverlay(false)).toEqual({ bar: false, frame: false });
    expect(normalizeRecordOverlay(true)).toEqual({ bar: true, frame: true });
  });

  it("数字键对象按没存过处理", () => {
    expect(normalizeRecordOverlay({ 0: { bar: false } })).toEqual(DEFAULT_RECORD_OVERLAY);
  });

  it("读的时候没存过不回写", async () => {
    const storage = memoryArea();
    await expect(loadRecordOverlay(storage.area, {})).resolves.toEqual(DEFAULT_RECORD_OVERLAY);
    expect(storage.writes()).toBe(0);
    expect(RECORD_OVERLAY_STORAGE_KEY in storage.data).toBe(false);
  });

  it("整份写进一个键，读回来一样", async () => {
    const storage = memoryArea();
    await saveRecordOverlay(storage.area, { bar: true, frame: false }, {});
    expect(storage.data[RECORD_OVERLAY_STORAGE_KEY]).toEqual({ bar: true, frame: false });
    await expect(loadRecordOverlay(storage.area, {})).resolves.toEqual({ bar: true, frame: false });
  });
});

describe("录了多久", () => {
  it("不到一小时写分和秒，过了一小时带上小时", () => {
    expect(formatElapsed(0)).toBe("00:00");
    expect(formatElapsed(133_000)).toBe("02:13");
    expect(formatElapsed(3_723_000)).toBe("1:02:03");
    expect(formatElapsed(-5)).toBe("00:00");
  });
});
