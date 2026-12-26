import { expect, it } from "vitest";
import { categoryIds, categoryInfo, copyPolicy, moveSource, previewUsage, removeCategory, validateNames, type CategoryView } from "../../web/src/modules/agent/lib/category-edit.ts";

const route = { id: "agent:schedule", home: "scheduled" };
const info = { description: "", roles: [], order: "choose" as const, kinds: [], builtin: true };
const view: CategoryView = {
  policy: { deny: [], classes: {}, assign: {} }, routes: [route],
  classes: { scheduled: { ...info, name: "定时报告", kinds: [route.id] }, agents: { ...info, name: "主动交办" } },
  usage: [
    { class: "agents", route: route.id, profile: "first", count: 3 }, // An old record, before the split.
    { class: "scheduled", route: route.id, profile: "first", count: 2 },
    { class: "scheduled", profile: "first", count: 1 }, // An explicit selection.
  ],
};

it("移动来源只统计自动归类的记录，删除类别后回到原处，不改变已保存的规则", () => {
  const id = "custom-summary";
  const draft = copyPolicy(view.policy);
  draft.categories[id] = { name: " 定时报告 ", description: "" };
  expect(validateNames(view, draft)).toContain("重复");
  draft.categories[id].name = "总结";
  draft.classes[id] = { order: "fixed", use: [], deny: ["ai:first"], strict: false, memberOwn: true, said: [] };
  expect(validateNames(view, draft)).toBe("");
  expect(categoryIds(view, draft)).toContain(id);
  moveSource(draft, route, id);
  const impact = previewUsage(view, draft, (policy, key, ai) => !!policy.classes[key]?.deny.includes("ai:" + ai.profile));
  expect(impact.summary).toContain("5 次会移到别类");
  expect(impact.summary).toContain("5 次原来的 AI 会超出范围");
  expect(impact.usage(id)).toMatchObject([{ profile: "first", count: 5 }]);
  expect(impact.usage("scheduled")).toMatchObject([{ profile: "first", count: 1 }]);
  expect(view.policy.assign).toEqual({});
  removeCategory(draft, id);
  expect(draft).toEqual(copyPolicy(view.policy));
  expect(previewUsage(view, draft, () => false).usage("scheduled")[0].count).toBe(6);
});

it("还原内置名称时按原名检查重名，保存前就能看到", () => {
  const renamed = structuredClone(view);
  renamed.classes.agents.original = { name: "主动调查与交办", description: "按来源" };
  const draft = copyPolicy(renamed.policy);
  draft.categories.agents = { name: "主动交办", description: "" };
  draft.categories["custom-work"] = { name: "主动调查与交办", description: "" };
  expect(validateNames(renamed, draft)).toBe("");
  delete draft.categories.agents;
  expect(categoryInfo(renamed, draft, "agents")).toEqual(renamed.classes.agents.original);
  expect(validateNames(renamed, draft)).toContain("重复");
});
