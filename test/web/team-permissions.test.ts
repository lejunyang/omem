import { afterEach, expect, it } from "vitest";
import { activeContextIds, capIn, followMe, hasCap, settingsArea, type Me } from "../../web/src/lib/caps.ts";
import { groupPoints, lockedBy, memberPoints, pointTip, rolePermissions, rolePoints, type Capability, type RoleBook } from "../../web/src/modules/members/lib/capability-areas.ts";
import { pageOn } from "../../web/src/modules/pages.ts";
import { editableMetric } from "../../web/src/modules/insights/lib/metric-access.ts";

const cap = (key: string, extra: Partial<Capability> = {}): Capability => ({ key, name: key, description: `${key} 的说明`, scope: "space",
  area: key.split(".").slice(0, -1).join("."), action: "view", presets: ["owner"], assignment: "role", explicitOnly: false, ...extra });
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
  const catalog = Array.from({ length: 75 }, (_, i) => cap(keys[i % keys.length]));
  const groups = groupPoints(catalog.map(c => ({ key: c.key, name: c.name, description: "", scope: c.scope, cap: c })));
  expect(groups.some(g => g.label === "其他")).toBe(false);
  expect(groups.flatMap(g => g.points)).toHaveLength(75);
  expect(rolePermissions(keys, [], true)).toEqual(keys);
  expect(rolePermissions(keys, [], false)).toEqual(keys.slice(0, -2));
});

it("成员和角色按业务找到工具权限，空间角色不列个人账号权限", () => {
  const keys = {
    knowledge: ["sources.levels.edit"], work: ["items.repairs.view", "lark.notifications.edit"],
    flows: ["rules.delegation.use", "situations.start", "flows.templates"], coding: ["coding.repositories", "coding.push"],
    studies: ["studies.findings.decide"], assistant: ["media.images.generate", "improve.cases.edit", "profiles.proposals.edit"],
    outside: ["lark.send"], browser: ["browser.login.view", "browser.fetch.write"], remote: ["peers.pull", "desktop.recordings.bodies"],
  };
  const personal = new Set(["browser.login.view", "browser.fetch.write", "rules.delegation.use", "lark.send", "coding.repositories",
    "desktop.recordings.bodies", "profiles.proposals.edit", "media.images.generate", "improve.cases.edit", "flows.templates"]);
  const catalog = Object.values(keys).flat().map(k => cap(k, { scope: personal.has(k) ? "global" : "space" }));
  const book = { roles: [], global: {}, space: {} };
  for (const points of [memberPoints(catalog, book), rolePoints(catalog, book, "global")]) {
    const groups = groupPoints(points);
    expect(groups.flatMap(g => g.points)).toHaveLength(catalog.length);
    for (const [id, list] of Object.entries(keys)) expect(groups.find(g => g.id === id)?.points.map(p => p.key).sort()).toEqual([...list].sort());
  }
  expect(rolePoints(catalog, book, "space").map(p => p.key)).toEqual(catalog.filter(c => !personal.has(c.key)).map(c => c.key));
});

it("shows what a wider permission already gives, one group for each point, and explains it in the tooltip", () => {
  const book: RoleBook = {
    roles: [{ id: "admin", name: "管理员", description: "", scope: "global", builtin: true, permissions: [] }],
    global: { "agents.manage": "管理助手", "code.delegate": "交办编码（在本机跑）", "runs.read.all": "管所有人的运行" },
    space: { "space.read": "阅读空间", "code.delegate": "交办编码（在沙箱里跑）" },
    hints: { global: { "agents.manage": "改档案", "code.delegate": "在本机", "runs.read.all": "看和操作" }, space: { "space.read": "阅读", "code.delegate": "在沙箱" } },
  };
  const catalog = [cap("sources.view", { includedIn: ["space.read"] }), cap("runs.view", { includedIn: ["runs.read.all"] }), cap("runs.operate", { everyone: true }),
    cap("schedules.run", { scope: "global", explicitOnly: true, presets: ["owner", "admin"] }), cap("insights.all.view", { scope: "global", explicitOnly: true }),
    cap("sample.use"), cap("listen.own", { scope: "global", assignment: "member-assist" })];
  const global = rolePoints(catalog, book, "global"), space = rolePoints(catalog, book, "space");
  // A permission both scopes have is offered once each, in its own words; a space role has no instance-wide point.
  expect(global.filter(p => p.perm === "code.delegate").map(p => p.name)).toEqual(["交办编码（在本机跑）"]);
  expect(space.map(p => p.key)).toEqual(["space.read", "code.delegate", "sources.view", "runs.view", "runs.operate", "sample.use"]);
  expect(groupPoints(global).map(g => [g.id, g.points.map(p => p.key)])).toEqual([
    ["knowledge", ["space.read@*", "sources.view"]], ["flows", ["schedules.run"]], ["runs", ["runs.operate", "runs.view", "runs.read.all", "insights.all.view"]],
    ["coding", ["code.delegate"]], ["assistant", ["agents.manage"]], ["other", ["sample.use"]]]);

  const at = (key: string) => global.find(p => p.key === key)!;
  expect(lockedBy(at("sources.view"), [], book, "global")).toBe("");
  expect(lockedBy(at("sources.view"), ["space.read@*"], book, "global")).toBe("“阅读空间”已经带上了，不用单独勾。");
  expect(lockedBy(at("runs.view"), ["runs.read.all"], book, "global")).toContain("管所有人的运行");
  expect(lockedBy(at("runs.operate"), [], book, "global")).toBe("每个成员都有，不用勾。");
  const builtin = new Set(["admin"]);
  expect(pointTip(at("space.read@*"), global, builtin)).toEqual(["阅读", "自动带上：sources.view。", "对所有空间生效，不用先把他加进空间；别人的个人空间除外。"]);
  expect(pointTip(at("insights.all.view"), global, builtin).at(-1)).toContain("得单独勾上");
  // The built-in 管理员 has this one: saying no built-in role does would be wrong.
  expect(pointTip(at("schedules.run"), global, builtin)).toEqual(["schedules.run 的说明"]);
});
