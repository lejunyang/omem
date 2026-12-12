import { describe, expect, it } from "vitest";
import {
  adoptPatch, editableFile, hintText, mineEmpty, mineLead, mineQuery, placeText, referencePathError, shareBody, shareDefaults, shareErrors,
  sharedText, shareTargets, skillsView, statsSummary, usageLine,
} from "../../../web/src/modules/skills/lib/personal-skills.ts";

const own = { name: "weekly-report", description: "写周报", body: "先写结论。" };
const spaces = [{ id: "personal", name: "我的", kind: "personal" }, { id: "shop", name: "示例商城", kind: "project" }, { id: "refund", name: "退款改造", kind: "project" }];

describe("the address of 技能 → 我的 (web/src/lib/personal-skills.ts)", () => {
  it("reads which view the query names", () => {
    expect(skillsView({ tab: "skills" })).toEqual({ mine: false, name: null, creating: false });
    expect(skillsView({ tab: "skills", mine: "1" })).toEqual({ mine: true, name: null, creating: false });
    expect(skillsView({ tab: "skills", mine: "weekly-report" })).toEqual({ mine: true, name: "weekly-report", creating: false });
    expect(skillsView({ tab: "skills", mine: "1", new: "1" })).toEqual({ mine: true, name: null, creating: true });
    // Not a skill's name: only the segment.
    expect(skillsView({ tab: "skills", mine: "../x" })).toEqual({ mine: true, name: null, creating: false });
    expect(skillsView({ tab: "skills", mine: "" }).mine).toBe(false);
  });
  it("writes the query back, so a view survives the round trip", () => {
    expect(mineQuery()).toEqual({ tab: "skills", mine: "1" });
    expect(mineQuery({ name: "weekly-report" })).toEqual({ tab: "skills", mine: "weekly-report" });
    expect(mineQuery({ creating: true })).toEqual({ tab: "skills", mine: "1", new: "1" });
    for (const q of [mineQuery(), mineQuery({ name: "a-b" }), mineQuery({ creating: true })]) expect(skillsView(q).mine).toBe(true);
    expect(skillsView(mineQuery({ name: "a-b" })).name).toBe("a-b");
  });
});

describe("the list and its words", () => {
  it("counts against the limit only for a member", () => {
    expect(usageLine(3, 30, true)).toBe("已用 3 / 30 个");
    expect(usageLine(3, 30, false)).toBe("3 个");
  });
  it("names who else sees them, the owner by name to a member", () => {
    expect(mineLead(true, "阿青")).not.toContain("阿青");
    expect(mineLead(false, "阿青")).toContain("阿青看得到");
    expect(mineLead(false, "阿青")).not.toContain("本人");
    expect(mineEmpty(false, "阿青").text).toContain("阿青");
    expect(mineEmpty(true, "阿青").title).toBe("还没有自己的技能");
  });
  it("lets a member add only Markdown under references/", () => {
    expect(referencePathError("references/模板.md", true)).toBe("");
    expect(referencePathError("references/a/b.md", true)).toBe("");
    expect(referencePathError("run.sh", true)).toMatch(/references/);
    expect(referencePathError("references/x.txt", true)).toMatch(/Markdown/);
    expect(referencePathError("scripts/run.sh", false)).toBe("");
    expect(referencePathError("../x.md", false)).toMatch(/相对路径/);
    expect(referencePathError("SKILL.md", false)).toMatch(/正文/);
    expect(referencePathError("  ", true)).toBe("填一个相对路径");
    expect(editableFile("references/a.md")).toBe(true);
    expect(editableFile("assets/logo.png")).toBe(false);
  });
});

describe("提给团队", () => {
  it("offers the whole library and the non-personal spaces", () => {
    expect(shareTargets(spaces).map((t) => t.value)).toEqual(["all", "shop", "refund"]);
  });
  it("starts from the person's own skill", () => {
    expect(shareDefaults(own)).toEqual({ to: "all", name: "weekly-report", description: "写周报", body: "先写结论。", note: "" });
  });
  it("checks the form field by field", () => {
    expect(shareErrors(shareDefaults(own))).toEqual({});
    const bad = shareErrors({ to: "", name: "Weekly", description: " ", body: "", note: "x".repeat(501) });
    expect(Object.keys(bad).sort()).toEqual(["body", "description", "name", "note", "to"]);
    expect(shareErrors(shareDefaults(own), ["weekly-report"]).name).toMatch(/已经有/);
  });
  it("sends only what differs from the person's own", () => {
    expect(shareBody(shareDefaults(own), own)).toEqual({ to: "all" });
    expect(shareBody({ to: "shop", name: "team-weekly", description: "写周报", body: "先写结论。\n", note: " 大家都用得到 " }, own)).toEqual({ to: "shop", name: "team-weekly", note: "大家都用得到" });
  });
  it("tells what happened", () => {
    expect(sharedText({ applied: true, name: "weekly-report", where: "全库" })).toContain("已经是团队技能");
    expect(sharedText({ applied: false, name: "weekly-report", where: "示例商城" })).toContain("等采纳");
  });
});

describe("进化页: the share proposal", () => {
  const content = { name: "weekly-report", description: "写周报", body: "先写结论。", to: "*" };
  it("names the place", () => {
    expect(placeText("*", spaces)).toBe("全库");
    expect(placeText("shop", spaces)).toBe("示例商城");
    expect(placeText("gone", spaces)).toBe("gone");
  });
  it("adopts with only what was changed", () => {
    expect(adoptPatch(content, { name: "weekly-report", description: "写周报", body: "先写结论。", to: "all" })).toEqual({});
    expect(adoptPatch(content, { name: "team-weekly", description: "写周报", body: "先写结论，再列卡点。", to: "shop" })).toEqual({ name: "team-weekly", body: "先写结论，再列卡点。", to: "shop" });
  });
});

describe("数据页: personal skills", () => {
  const names = new Map([["xiaolin", "小林"], ["xiaowu", "小吴"]]);
  it("says each hint in words", () => {
    expect(hintText({ kind: "used", userId: "xiaolin", name: "weekly-report", runs: 7, lastAt: "2026-12-10T00:00:00Z" }, names)).toBe("小林的「weekly-report」最近用在 7 次运行里，可以提给团队");
    expect(hintText({ kind: "alike", skills: [{ userId: "xiaolin", name: "a", description: "" }, { userId: "xiaowu", name: "b", description: "" }], score: 0.9 }, names)).toContain("小林的「a」、小吴的「b」");
    expect(hintText({ kind: "team-alike", userId: "owner", name: "x", team: "y", score: 0.9 }, names)).toBe("你的「x」和团队的「y」很像，可以直接用团队的");
  });
  it("adds up the block, and has none without skills or offers", () => {
    expect(statsSummary({ people: [], hints: [], shares: {} })).toBeNull();
    expect(statsSummary({ people: [{ userId: "xiaolin", name: "小林", skills: 0, runs30: 0 }], hints: [], shares: {} })).toBeNull();
    expect(statsSummary({ people: [], hints: [], shares: { rejected: 1 } })?.offered).toBe(1);
    const s = statsSummary({ people: [{ userId: "xiaolin", name: "小林", skills: 3, runs30: 9 }, { userId: "xiaowu", name: "小吴", skills: 1, runs30: 2 }], hints: [{ kind: "used", userId: "xiaolin", name: "a", runs: 6, lastAt: "" }], shares: { pending: 1, applied: 2 } })!;
    expect(s).toMatchObject({ people: 2, skills: 4, runs30: 11, offered: 3, hints: 1, shares: { pending: 1, applied: 2, rejected: 0, expired: 0 } });
  });
});
