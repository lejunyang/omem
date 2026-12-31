import { afterEach, expect, it } from "vitest";
import { activeContextIds, followMe } from "../../../web/src/lib/caps.ts";
import { pageOn } from "../../../web/src/modules/pages.ts";
import { available, ops, ruleValue } from "../../../web/src/modules/topics/lib/model.ts";
import { examples } from "../../../src/context/topics/schema.ts";

afterEach(() => { activeContextIds.value = null; followMe(() => null); });

it("专题页跟随模块和种类开关，按主对象提供可比较字段", () => {
  const me = { role: "member", perms: [], spaces: ["shop"], modulesOff: [] as string[] };
  followMe(() => me);
  activeContextIds.value = new Set(["topics"]);
  expect(pageOn("/topics/id")).toBe(true);
  me.modulesOff = ["topics"];
  expect(pageOn("/topics")).toBe(false);
  me.modulesOff = [];
  activeContextIds.value = new Set(["items"]);
  expect(pageOn("/topics/id")).toBe(false);
  const fields = available({ scope: "personal", templates: [], fields: [
    { kind: "items", field: "items.status", label: "进展", type: "text", compare: ["eq"] },
    { kind: "flows", field: "flows.assignee", label: "阶段指派", type: "text", compare: ["eq"] },
  ] }, examples.warranty);
  expect(fields.map(f => f.field)).toContain("items.status");
  expect(fields.map(f => f.field)).not.toContain("flows.assignee");
  const end = fields.find(f => f.field === "records.through");
  expect(ops(end).map(o => o.value)).toContain("withinDays");
  expect(ruleValue({ op: "withinDays", field: "records.through" }, "7", end)).toBe(7);
  expect(ruleValue({ op: "in", field: "items.status" }, "open、waiting")).toEqual(["open", "waiting"]);
  expect(ruleValue({ op: "eq", field: "records.count" }, "", { field: "records.count", label: "个数", type: "number", kind: "records" })).toBe("");
});
