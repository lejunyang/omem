import { afterEach, beforeEach, expect, it } from "vitest";
import { callTool } from "../../../../src/agents/tools.ts";
import { ingestPlan } from "../../../../src/context/sources/ingest-plan.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { overlayDecisionPlan } from "../../../../src/kernel/asks/plans/layers.ts";
import { testApp } from "../../../helpers.ts";

const task = ingestPlan.task;
const add = [{ id: "release", instructions: "项目 A 的交付时间变了吗？" }];
let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp();
  await createUser(app, { id: "lin", name: "小林" });
});
afterEach(() => app.db.close());

function call(userId: string, name: string, args: object, role = "assistant") {
  return callTool({ app, userId, role, actor: "agent", spaceId: personalSpaceId(userId), spaces: null, tools: null, runId: null },
    name, { task, ...args });
}
const save = (user: string, patch: object) => call(user, "save_decision_plan", { scope: "mine", reason: "跟进项目 A", ...patch });
const read = async (user: string, chat?: string) => JSON.parse((await call(user, "read_decision_plan", { chat })).text);

it("按全局、会话和个人依次应用，锁题覆盖已有的个人停用，内置题保持原样", () => {
  const global = { scope: "global" as const, patch: { edit: [{ id: "mine", instructions: "有人等回复吗？" }],
    locked: ["mine"], combine: { mode: "all" as const }, context: { chat: 200 } } };
  const chat = { scope: "chat" as const, patch: { edit: [{ id: "mine", weight: 2, instructions: "小王等回复吗？" }],
    combine: { threshold: 0.8 }, context: { chat: 250 }, locked: ["alert"] } };
  const personal = { scope: "member" as const, patch: { add, disable: ["facts", "alert"] } };
  const { plan, locked } = overlayDecisionPlan(ingestPlan, [global, chat, personal]);
  expect(plan.questions.map(q => q.id)).toEqual(["mine", "alert", "profile", "release"]);
  expect(plan.questions[0]).toMatchObject({ instructions: "小王等回复吗？", weight: 2 });
  expect(plan.combine).toEqual({ mode: "all", threshold: 0.8 });
  expect(plan.context.chat).toBe(250);
  expect(locked).toEqual(["mine", "alert"]);
  expect(ingestPlan.combine).toEqual({ mode: "any", threshold: 0.7 });
  expect(ingestPlan.questions[0].instructions).toContain("新行");
});

it("本人 mine 等同全局，修改按层累积，7 天内撤回只退一版", async () => {
  const first = JSON.parse((await save("owner", { add, locked: ["mine"] })).text);
  expect(first).toMatchObject({ layers: [{ scope: "global", by: "agent", by_user: "owner", created_at: expect.any(String) }],
    replay: { recomputed: 0 }, locked: ["mine"] });
  const second = JSON.parse((await save("owner", { scope: "global", edit: [{ id: "release", weight: 3 }],
    combine: { mode: "score", threshold: 2 }, context: { chat: 800 } })).text);
  expect(second.layers[0].replaces).toBe(first.layers[0].id);
  expect(second.plan.questions.at(-1)).toMatchObject({ ...add[0], weight: 3 });
  expect(second.plan.combine).toEqual({ mode: "score", threshold: 2 });
  const source = await appendToSource(app, { spaceId: "personal", uri: "lark:oc_a", kind: "chat", title: "项目 A", lines: ["周五验收"] });
  expect((await save("owner", { scope: "chat", chat: source.id, disable: ["facts"] })).isError).toBe(false);
  expect((await save("owner", { revert: true })).isError).toBe(false);
  expect((await read("owner")).layers).toEqual(first.layers);
  expect((await read("owner", "oc_a")).layers.map((l: { scope: string }) => l.scope)).toEqual(["global", "chat"]);
  expect(await all(app.db, "select id from decision_plan_layers where scope='global' and status='active'")).toEqual([{ id: first.layers[0].id }]);
  await run(app.db, "update decision_plan_layers set created_at=? where id=?", new Date(Date.now() - 8 * 86400_000).toISOString(), first.layers[0].id);
  expect((await save("owner", { revert: true })).text).toContain("7 天");
});

it("成员只能改自己的题、停用未锁的题，不能动上层的问法、权重、合成和背景", async () => {
  await save("owner", { locked: ["mine"] });
  for (const patch of [
    { scope: "global", add }, { scope: "chat", chat: "oc_a", add }, { disable: ["mine"] },
    { edit: [{ id: "mine", instructions: "有人等回复吗？" }] }, { edit: [{ id: "alert", weight: 3 }] },
    { combine: { mode: "all" } }, { combine: { threshold: 1 } }, { context: { chat: 0 } }, { locked: [] },
  ]) expect((await save("lin", patch)).isError, JSON.stringify(patch)).toBe(true);
  expect((await save("lin", { add, disable: ["facts"] })).isError).toBe(false);
  expect((await save("lin", { add: [{ ...add[0], id: "facts" }] })).isError).toBe(true);
  expect((await save("lin", { edit: [{ id: "release", weight: 0.5 }] })).isError).toBe(false);
  const mine = await read("lin");
  expect(mine.layers[1]).toMatchObject({ scope: "member", scope_id: "lin", by_user: "lin" });
  expect(mine.plan.questions.at(-1)).toMatchObject({ id: "release", weight: 0.5 });
  expect(mine.plan.questions.map((q: { id: string }) => q.id)).toEqual(["mine", "alert", "profile", "release"]);
  expect((await read("owner")).plan).toEqual(ingestPlan);
  await save("lin", { revert: true });
  await save("lin", { revert: true });
  expect((await read("lin")).layers).toHaveLength(1);
});

it("成员可停用会话单独加的题，锁题后该群恢复提问", async () => {
  const chat = "oc_a";
  await appendToSource(app, { spaceId: personalSpaceId("lin"), uri: "lark:" + chat, kind: "chat", title: "项目 A", lines: ["周五验收"] });
  expect((await save("owner", { scope: "chat", chat, add })).isError).toBe(false);
  expect((await save("lin", { disable: ["release"] })).isError).toBe(false);
  expect((await read("lin", chat)).plan.questions).toEqual(ingestPlan.questions);
  expect((await save("owner", { scope: "chat", chat, locked: ["release"] })).isError).toBe(false);
  expect((await read("lin", chat)).plan.questions.at(-1)).toMatchObject(add[0]);
});

it("同层恢复内置题和自加题，原来的顺序、问法、权重和其他停用项都保留", async () => {
  const edit = [{ id: "facts", instructions: "项目 A 的约定变了吗？", weight: 2 }];
  const before = JSON.parse((await save("owner", { add, edit })).text);
  expect((await save("owner", { disable: ["facts", "alert", "release"] })).isError).toBe(false);
  const text = (await call("owner", "read_decision_plan", {})).text;
  const lines = text.split("\n").filter(line => line.includes("层停用"));
  expect(lines).toHaveLength(3);
  expect(lines[0]).toContain(edit[0].instructions);
  expect(lines[2]).toContain(add[0].instructions);
  expect((await save("owner", { add })).isError).toBe(true);
  const restored = JSON.parse((await save("owner", { enable: ["release", "facts"] })).text);
  expect(restored.layers[0].patch).toEqual({ add, edit, disable: ["alert"] });
  expect(restored.plan.questions).toEqual(before.plan.questions.filter((q: { id: string }) => q.id !== "alert"));
  expect((await save("owner", { enable: ["alert"] })).isError).toBe(false);
  expect((await read("owner")).plan).toEqual(before.plan);
  expect((await save("owner", { enable: ["unknown"] })).isError).toBe(true);
});

it("会话可以单独恢复全局停用的题，成员只恢复自己停用且没锁的题", async () => {
  const chat = "oc_a";
  await appendToSource(app, { spaceId: personalSpaceId("lin"), uri: "lark:" + chat, kind: "chat", title: "项目 A", lines: ["周五验收"] });
  await save("owner", { disable: ["facts", "profile"], locked: ["profile"] });
  expect((await save("lin", { enable: ["facts"] })).text).toContain("只能恢复自己停用的题");
  expect((await save("lin", { enable: ["profile"] })).text).toContain("锁住");
  const local = { scope: "chat", chat };
  await save("owner", { ...local, enable: ["facts", "profile"], disable: ["alert"], add });
  expect((await read("lin", chat)).plan.questions.map((q: { id: string }) => q.id)).toEqual(["mine", "facts", "profile", "release"]);
  expect((await read("owner")).plan.questions.map((q: { id: string }) => q.id)).toEqual(["mine", "alert"]);
  expect((await save("lin", { enable: ["alert"], chat })).text).toContain("只能恢复自己停用的题");
  expect((await save("lin", { disable: ["mine", "release"] })).isError).toBe(false);
  expect((await save("lin", { enable: ["mine", "release"] })).isError).toBe(false);
  expect((await read("lin", chat)).plan).toEqual((await read("owner", chat)).plan);
  await save("owner", { ...local, disable: ["facts"] });
  expect((await read("owner", chat)).layers[1].patch.enable).toEqual(["profile"]);
  expect((await save("owner", { ...local, enable: ["facts"] })).isError).toBe(false);
  expect((await read("owner", chat)).plan.questions[1]).toEqual(ingestPlan.questions[1]);
  expect((await save("lin", { disable: ["facts"] })).isError).toBe(false);
  expect((await read("lin", chat)).plan.questions.some((q: { id: string }) => q.id === "facts")).toBe(false);
  expect((await save("lin", { enable: ["facts"] })).isError).toBe(false);
  expect((await read("lin", chat)).plan.questions[1]).toEqual(ingestPlan.questions[1]);
  expect((await read("lin")).plan.questions.map((q: { id: string }) => q.id)).toEqual(["mine", "alert"]);
});

it("会话停用的自加题仍保留 id，成员不能用同名题挡住恢复", async () => {
  const chat = "oc_a";
  await appendToSource(app, { spaceId: personalSpaceId("lin"), uri: "lark:" + chat, kind: "chat", title: "项目 A", lines: ["周五验收"] });
  await save("owner", { scope: "chat", chat, add, disable: ["release"] });
  expect((await save("lin", { add })).text).toContain("id 重复");
  const result = await save("owner", { scope: "chat", chat, enable: ["release"], edit: [{ id: "release", weight: 2 }] });
  expect(JSON.parse(result.text).plan.questions.at(-1)).toMatchObject({ ...add[0], weight: 2 });
});

it("保存时校验题 id、问法、题数和背景总量，跨层叠加也不能超限", async () => {
  const extra = Array.from({ length: 5 }, (_, i) => ({ id: `q${i}`, instructions: "题".repeat(200) }));
  for (const patch of [
    { add: extra }, { add: [...add, ...add] }, { add: [{ ...add[0], id: "facts" }] },
    { disable: ingestPlan.questions.map(q => q.id) }, { edit: [{ id: "mine", instructions: "题".repeat(401) }] },
    { context: { people: 1201 } }, { context: { unknown: 1 } },
  ]) expect((await save("owner", patch)).isError, JSON.stringify(patch)).toBe(true);
  expect((await save("owner", { add: extra.slice(0, 4), context: { people: 1200 } })).isError).toBe(false);
  expect((await save("lin", { add })).isError).toBe(true);
  expect((await read("lin")).plan.questions).toHaveLength(8);
});

it("访客、精读和其他后台角色不能直接保存", async () => {
  const args = { scope: "mine", add, reason: "跟进项目 A" };
  for (const role of ["guest", "ingest", "dreamer"]) expect((await call("owner", "save_decision_plan", args, role)).isError).toBe(true);
  for (const role of ["viewer", "observer"]) {
    await createUser(app, { id: role, name: "小王", role });
    expect((await save(role, { add })).isError).toBe(true);
  }
});
