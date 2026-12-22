import { afterEach, expect, it } from "vitest";
import { activeContextIds, capIn, followMe, hasCap, settingsArea, type Me } from "../../web/src/lib/caps.ts";
import { groupCapabilities, rolePermissions } from "../../web/src/modules/members/lib/capability-areas.ts";
import { pageOn } from "../../web/src/modules/pages.ts";
import { editableMetric } from "../../web/src/modules/insights/lib/metric-access.ts";

const member = (extra: Partial<Me> = {}): Me => ({ role: "member", perms: [], spaces: ["a", "b"], caps: [], spaceCaps: {}, ...extra });
afterEach(() => { activeContextIds.value = null; followMe(() => null); });

it("keeps personal usage reachable independently of work metrics and honors both switches", () => {
  const me = member({ modulesOff: ["metrics"] });
  followMe(() => me);
  expect(pageOn("/insights")).toBe(true);
  me.modulesOff = ["insights"];
  expect(pageOn("/insights")).toBe(false);
  me.spaceCaps = { "metrics.view": ["b"] };
  expect(pageOn("/insights")).toBe(true);
  activeContextIds.value = new Set();
  expect(pageOn("/insights")).toBe(false);
  expect(hasCap("insights.all.view")).toBe(false);
  expect(hasCap("insights.all.view", member({ role: "owner" }))).toBe(true);
  expect(hasCap("insights.all.view", member({ role: "admin", caps: undefined, perms: ["users.manage"] }))).toBe(false);
  expect(capIn("wiki.review.view", "a", {}, member({ spaceCaps: undefined }))).toBe(false);
});

it("separates roster and settings, and checks a metric in its own space", () => {
  const me = member({ caps: ["settings.members"], spaceCaps: { "metrics.view": "*", "metrics.edit": ["a"] } });
  followMe(() => me);
  expect(settingsArea("members", "view")).toBe(false);
  me.caps = ["settings.members.view"];
  expect(hasCap("settings.members")).toBe(false);
  expect(settingsArea("members", "view")).toBe(true);
  expect(settingsArea("members", "edit")).toBe(false);
  expect(editableMetric({ source: "sample", spaceId: "a" })).toBe(true);
  expect(editableMetric({ source: "sample", spaceId: "b" })).toBe(false);
  expect(editableMetric({ spaceId: "a", source: "omem" })).toBe(false);
  me.spaceCaps = undefined;
  expect(editableMetric({ source: "sample", spaceId: "a" })).toBe(false);
});

it("groups nested permissions without truncation and preserves legacy grants only on edit", () => {
  const keys = ["insights.all.view", "wiki.review.view", "metrics.edit", "agents.view", "profiles.proposals.decide", "settings.members.view", "settings.members.edit", "listen.own", "skills.own"];
  const catalog = Array.from({ length: 75 }, (_, i) => ({ area: keys[i % keys.length].split(".").slice(0, -1).join(".") }));
  const groups = groupCapabilities(catalog);
  expect(groups.some(g => g.label === "其他")).toBe(false);
  expect(groups.flatMap(g => g.caps)).toHaveLength(75);
  expect(rolePermissions(keys, [], true)).toEqual(keys);
  expect(rolePermissions(keys, [], false)).toEqual(keys.slice(0, -2));
});
