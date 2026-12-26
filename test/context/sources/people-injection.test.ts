import { afterEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { run } from "../../../src/core/db.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { peopleChatsContext, peopleChatsPayload, type ContextOptions } from "../../../src/context/sources/run-context.ts";
import { registerPeopleContextInjections, type PeopleContextColdInput, type PeopleContextTaskInput } from "../../../src/context/sources/injection.ts";
import { clearContextRegistryForTests, contextInjection, contextPredicate } from "../../../src/kernel/modules/context-registry.ts";

const app = await testApp();
let restore = () => {};
afterEach(() => restore());
const member = await createUser(app, { name: "示例成员" });
const common = { app, runId: null, beneficiary: "owner", spaceId: "personal", readable: null, tools: new Set<string>(), scene: ["chat"] };
for (const name of ["小王", "小林", "小李"]) {
  await writePage(app, "personal", `people/${name}`, { meta: { title: name, summary: `${name}负责项目 A 验收。`.repeat(10) }, body: "## 职责\n\n核对验收口径。" }, { actor: "user" });
}
const subjects = { people: [{ name: "小王" }, { name: "小林" }, { name: "小王" }, { name: "小李" }] };

it.each([2400, 1800, 1500, 1200, 200, 1])("task/cold 和旧入口按字节一致：预算 %i", async maxChars => {
  restore = clearContextRegistryForTests();
  registerPeopleContextInjections();
  for (const heading of [undefined, "## 这个群和常和本人打交道的人", false] as const) {
    for (const userId of ["owner", member.id]) {
      const opts: ContextOptions = { maxChars, maxPeople: 2, lines: false, heading };
      const reader = { userId };
      const context = await peopleChatsPayload(app, subjects, reader, opts);
      const expected = await peopleChatsContext(app, subjects, reader, opts);
      const task: PeopleContextTaskInput = { ...common, slot: "task", context };
      const cold: PeopleContextColdInput = { ...common, slot: "cold", context, chatId: "oc_demo", hasReader: true };
      expect(Buffer.from(contextInjection<"task", PeopleContextTaskInput>("people.context", "task")!.value.render(task) as string)).toEqual(Buffer.from(expected));
      expect(Buffer.from(await contextInjection<"cold", PeopleContextColdInput>("people.context", "cold")!.value.render(cold))).toEqual(Buffer.from(expected));
      expect(await contextPredicate<"task", PeopleContextTaskInput>("people.contextAvailable", "task")!.value(task)).toBe(!!expected);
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

it("cold 独立要求群和 reader，task 只要求已取到的段", async () => {
  restore = clearContextRegistryForTests();
  registerPeopleContextInjections();
  const context = { parts: ["群画像", "人\n- 小王：验收"], left: 2, heading: "## 背景" };
  const task: PeopleContextTaskInput = { ...common, slot: "task", context };
  const cold: PeopleContextColdInput = { ...common, slot: "cold", context, chatId: "oc_demo", hasReader: true };
  const allow = contextPredicate<"cold", PeopleContextColdInput>("people.contextAvailable", "cold")!.value;
  expect(await allow(cold)).toBe(true);
  expect(await allow({ ...cold, chatId: "" })).toBe(false);
  expect(await allow({ ...cold, hasReader: false })).toBe(false);
  expect(await allow({ ...cold, context: { ...context, parts: [] } })).toBe(false);
  expect(await contextPredicate<"task", PeopleContextTaskInput>("people.contextAvailable", "task")!.value(task)).toBe(true);
  expect(await contextInjection<"cold", PeopleContextColdInput>("people.context", "cold")!.value.render(cold)).toBe("## 背景\n\n群画像\n\n人\n- 小王：验收\n\n（还有 2 个群或人没有列出，需要时用 read_profile 读）");
});

it("群、人、工作线按原共享额度分配；成员只收到引用可见的共享画像", async () => {
  restore = clearContextRegistryForTests();
  registerPeopleContextInjections();
  const shared = await createSpace(app, { id: "project-a", name: "项目 A" });
  await addMember(app, shared.id, member.id, "reader");
  const source = await upsertSource(app, { spaceId: shared.id, uri: "note:shared-profile", kind: "note", title: "验收记录", text: "小王负责验收，项目群讨论配送。" });
  const secret = await upsertSource(app, { spaceId: "personal", uri: "note:private-profile", kind: "note", title: "个人记录", text: "个人卡之外的记录。" });
  const at = new Date().toISOString();
  for (const [id, subject, aspect, text, ref] of [
    ["chat-a", "chat:oc_project_a", "purpose", "核对配送验收", source.id],
    ["chat-b", "chat:oc_project_b", "purpose", "核对配送时限", source.id],
    ["person-a", "person:ou_demo", "role", "负责配送验收", source.id],
    ["person-private", "person:ou_demo", "works_on", "个人卡之外的记录", secret.id],
  ]) await run(app.db, 'insert into profile_facts(id,subject,aspect,text,refs,run_id,"by",created_at,updated_at) values(?,?,?,?,?,?,?,?,?)', id, subject, aspect, text, JSON.stringify([`src:${ref}#L1-L1`]), null, "owner", at, at);
  const subjects = { chats: ["oc_project_a", "oc_project_b", "oc_project_a"], people: [{ id: "ou_demo", name: "小王" }, { id: "ou_demo", name: "小王" }] };
  const opts = { lines: false, maxChats: 1, maxPeople: 1, heading: false as const, maxChars: 2400 };
  const reader = { userId: member.id, scope: [shared.id] };
  const context = await peopleChatsPayload(app, subjects, reader, opts);
  const expected = `群「oc_project_a」（oc_project_a）\n- 用途：核对配送验收 src:${source.id}#L1-L1\n\n人\n- 小王（ou_demo）：角色：负责配送验收\n\n（还有 1 个群或人没有列出，需要时用 read_profile 读）`;
  expect(await peopleChatsContext(app, subjects, reader, opts)).toBe(expected);
  const task: PeopleContextTaskInput = { ...common, slot: "task", context };
  const cold: PeopleContextColdInput = { ...common, slot: "cold", context, chatId: "oc_project_a", hasReader: true };
  expect(Buffer.from(contextInjection<"task", PeopleContextTaskInput>("people.context", "task")!.value.render(task) as string)).toEqual(Buffer.from(expected));
  expect(Buffer.from(await contextInjection<"cold", PeopleContextColdInput>("people.context", "cold")!.value.render(cold))).toEqual(Buffer.from(expected));
  expect(expected).not.toContain("个人卡之外的记录");
  const chatChars = context.parts[0].length;
  const capped = await peopleChatsContext(app, subjects, reader, { ...opts, maxChars: chatChars });
  expect(capped).toBe(`${context.parts[0]}\n\n（还有 2 个群或人没有列出，需要时用 read_profile 读）`);
  const line = await upsertItem(app, undefined, { kind: "line", title: "配送改造", userId: "owner", spaceId: shared.id });
  const lines = await peopleChatsPayload(app, { ...subjects, items: [line.id] }, { userId: "owner" }, { ...opts, lines: true, maxChars: 2400 });
  expect(lines.parts[0]).toContain("本人这几周在推的线：");
  expect(lines.parts[0]).toContain("这次的事属于：「配送改造」");
  const linesOnly = await peopleChatsPayload(app, subjects, { userId: "owner" }, { ...opts, lines: true, maxChars: 1 });
  expect(linesOnly.parts).toEqual([]);
});
