import { describe, expect, it } from "vitest";
import { resolveSetting, selfAssistSchema, spaceSessionOthers } from "../../../src/kernel/config/setting-levels.ts";

describe("setting levels", () => {
  it("keeps an explicit off and falls back when cleared", () => {
    expect(resolveSetting("members.assist.push", true, { personal: false })).toEqual({ level: "personal", value: false });
    expect(resolveSetting("members.assist.push", true, { personal: null })).toEqual({ level: "instance", value: true });
  });

  it("ignores values at undeclared levels, including saved data from an older client", () => {
    const stored = JSON.parse('{"personal": false, "space": false}');
    expect(resolveSetting("members.assist.routine", true, stored)).toEqual({ level: "instance", value: true });
    expect(resolveSetting("members.assist.today", true, { ...stored, personal: null }).value).toBe(true);
    expect(selfAssistSchema.safeParse({ push: false, perDay: 100 }).success).toBe(false);
    expect(spaceSessionOthers({ sessionOthers: "invalid" })).toBeNull();
  });

  it("resolves only the current space and the turn author's choice", () => {
    const current = (personal: "separate" | null) => resolveSetting("sessions.others", "follow", { space: "material", personal });
    expect(current("separate")).toEqual({ level: "personal", value: "separate" });
    expect(current(null)).toEqual({ level: "space", value: "material" });
    expect(resolveSetting("sessions.others", "follow")).toEqual({ level: "instance", value: "follow" });
  });
});
