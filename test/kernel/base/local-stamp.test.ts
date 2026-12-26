import { describe, expect, it, vi } from "vitest";
import { localStamp, zonedParts } from "../../../src/core/util.ts";

describe("localStamp", () => {
  it("shows stored UTC times in the owner's time zone", () => {
    expect(localStamp("2026-11-11T19:33:00.000Z", "Asia/Shanghai")).toBe("2026-11-12 03:33");
    expect(localStamp(Date.parse("2026-11-11T19:33:05Z"), "UTC", { seconds: true })).toBe("2026-11-11 19:33:05");
    expect(localStamp("2026-11-11T19:33:00Z", "Asia/Shanghai", { short: true })).toBe("11-12 03:33");
  });
  it("leaves unparsable input as it was", () => {
    expect(localStamp("not a time", "Asia/Shanghai")).toBe("not a time");
  });
  it("同一时区复用格式器，冬夏两次仍按各自的偏移换算", () => {
    const zone = "America/St_Johns";
    const show = (t: string) => [zonedParts(t, zone).hour, localStamp(t, zone), localStamp(t, zone, { seconds: true, short: true })];
    expect(show("2026-01-01T01:02:03Z")).toEqual([21, "2025-12-31 21:32", "12-31 21:32:03"]);
    const Format = Intl.DateTimeFormat;
    const create = vi.spyOn(Intl, "DateTimeFormat").mockImplementation((...args) => new Format(...args));
    try {
      expect(show("2026-06-03T03:15:17Z")).toEqual([0, "2026-06-03 00:45", "06-03 00:45:17"]);
      expect(create).not.toHaveBeenCalled();
    } finally { create.mockRestore(); }
  });
});
