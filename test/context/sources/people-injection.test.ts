import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { createUser } from "../../../src/core/users.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { peopleChatsContext, peopleChatsPayload, type ContextOptions } from "../../../src/context/sources/run-context.ts";
import { registerPeopleContextInjections, type PeopleContextColdInput, type PeopleContextTaskInput } from "../../../src/context/sources/injection.ts";
import { clearContextRegistryForTests, contextInjection, contextPredicate } from "../../../src/kernel/modules/context-registry.ts";

const app = testApp();
let restore = () => {};
afterEach(() => restore());
const member = createUser(app, { name: "示例成员" });
const common = { app, runId: null, beneficiary: "owner", spaceId: "personal", readable: null, tools: new Set<string>(), scene: ["chat"] };
for (const name of ["小王", "小林", "小李"]) {
  writePage(app, "personal", `people/${name}`, { meta: { title: name, summary: `${name}负责项目 A 验收。`.repeat(10) }, body: "## 职责\n\n核对验收口径。" }, { actor: "user" });
}
const subjects = { people: [{ name: "小王" }, { name: "小林" }, { name: "小王" }, { name: "小李" }] };

it.each([2400, 1800, 1500, 1200, 200, 1])("task/cold 和旧入口按字节一致：预算 %i", maxChars => {
  restore = clearContextRegistryForTests();
  registerPeopleContextInjections();
  for (const heading of [undefined, "## 这个群和常和本人打交道的人", false] as const) {
    for (const userId of ["owner", member.id]) {
      const opts: ContextOptions = { maxChars, maxPeople: 2, lines: false, heading };
      const reader = { userId };
      const context = peopleChatsPayload(app, subjects, reader, opts);
      const expected = peopleChatsContext(app, subjects, reader, opts);
      const task: PeopleContextTaskInput = { ...common, slot: "task", context };
      const cold: PeopleContextColdInput = { ...common, slot: "cold", context, chatId: "oc_demo", hasReader: true };
      expect(Buffer.from(contextInjection<"task", PeopleContextTaskInput>("people.context", "task")!.value.render(task) as string)).toEqual(Buffer.from(expected));
      expect(Buffer.from(contextInjection<"cold", PeopleContextColdInput>("people.context", "cold")!.value.render(cold))).toEqual(Buffer.from(expected));
      expect(contextPredicate<"task", PeopleContextTaskInput>("people.contextAvailable", "task")!.value(task)).toBe(!!expected);
      if (userId === member.id) expect(expected).toBe("");
      else if (maxChars >= 1200) {
        expect(expected).toContain("小王");
        expect(expected).toContain("小林");
        expect(expected).not.toContain("小李负责");
        expect(expected).toContain("还有 1 个群或人");
      }
    }
  }
});

it("cold 独立要求群和 reader，task 只要求已取到的段", () => {
  restore = clearContextRegistryForTests();
  registerPeopleContextInjections();
  const context = { parts: ["群画像", "人\n- 小王：验收"], left: 2, heading: "## 背景" };
  const task: PeopleContextTaskInput = { ...common, slot: "task", context };
  const cold: PeopleContextColdInput = { ...common, slot: "cold", context, chatId: "oc_demo", hasReader: true };
  const allow = contextPredicate<"cold", PeopleContextColdInput>("people.contextAvailable", "cold")!.value;
  expect(allow(cold)).toBe(true);
  expect(allow({ ...cold, chatId: "" })).toBe(false);
  expect(allow({ ...cold, hasReader: false })).toBe(false);
  expect(allow({ ...cold, context: { ...context, parts: [] } })).toBe(false);
  expect(contextPredicate<"task", PeopleContextTaskInput>("people.contextAvailable", "task")!.value(task)).toBe(true);
  expect(contextInjection<"cold", PeopleContextColdInput>("people.context", "cold")!.value.render(cold)).toBe("## 背景\n\n群画像\n\n人\n- 小王：验收\n\n（还有 2 个群或人没有列出，需要时用 read_profile 读）");
});
