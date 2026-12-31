import { afterEach, expect, it } from "vitest";
import "../../../../src/main.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { addSourceNote } from "../../../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { spaceProfiles, writeProfileFact } from "../../../../src/context/sources/profiles.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { visibleRecords } from "../../../../src/context/search/objects/records.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  syncModules({});
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await createUser(app, { id: "lin", name: "小林" });
  await createUser(app, { id: "li", name: "小李" });
  await addMember(app, "team", "lin", "reader");
  const ctx = {
    app, actor: "agent" as const, userId: "owner", runId: null, spaceId: "team", spaces: ["team"],
    tools: new Set(["search", "read_profile", "read_item", "list_items"]),
  };
  return { app, ctx, audience: { app, spaces: ["team"], readers: ["owner", "lin"] } };
}

it("画像按职责、用途和话题找人和群，只列同空间可核实且仍有效的事实", async () => {
  const { app, ctx, audience } = await setup();
  await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_test", title: "私下备注", text: "其他内容" });
  const source = await upsertSource(app, { spaceId: "team", kind: "chat", uri: "lark:oc_test@team", title: "结算讨论群", text: "讨论退单对账\n今天讨论延期" });
  const doc = await upsertSource(app, { spaceId: "team", kind: "doc", uri: "doc:plan", title: "方案", text: "小王负责退款接口" });
  await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('wang@example.com','小王','ou_wang',?)", new Date().toISOString());
  const writer = { userId: "owner", by: "ingest" as const, runId: (await createRun(app, { kind: "ingest", title: "整理", spaceId: "team", userId: "owner" })).id };
  const subject = "chat:oc_test";
  await writeProfileFact(app, { subject, aspect: "purpose", text: "讨论退单对账", refs: ["src:" + source.id + "#L1"] }, writer);
  await writeProfileFact(app, { subject, aspect: "topic", topic: "延期", text: "今天讨论延期", refs: ["src:" + source.id + "#L2"] }, writer);
  const person = await writeProfileFact(app, { subject: "person:ou_wang", aspect: "role", text: "负责退款接口", refs: ["src:" + doc.id + "#L1"] }, writer);
  const query = (q: string) => callTool(ctx, "search", { objects: "profiles", query: q });
  const group = await query("退单对账哪个群");
  expect(group.text).toContain("结算讨论群");
  expect(group.text).toContain('read_profile(subject="omem://spaces/team/profiles/群聊/');
  expect(group.text).toContain("/profiles/");
  const uri = group.text.match(/omem:\/\/[^"\s]+/)![0];
  const linked = await callTool(ctx, "read_profile", { subject: uri });
  expect(linked.text).toContain("讨论退单对账");
  expect(linked.text).not.toContain("私下备注");
  expect((await callTool({ ...ctx, spaces: ["personal"] }, "read_profile", { subject: uri })).isError).toBe(true);
  expect((await callTool({ ...ctx, view: { asOf: "2001-01-01" } }, "read_profile", { subject: uri })).isError).toBe(true);
  expect((await callTool(ctx, "read_item", { item_id: uri })).isError).toBe(true);
  const mixed = "结算讨论群\r临时 https://example.com/invite";
  await run(app.db, "update sources set title=? where id=?", mixed, source.id);
  const copy = (await spaceProfiles(app, "owner", "team")).find(r => r.type === "chat")!;
  expect(copy.href).not.toMatch(/example|invite|%0D/);
  expect((await query("退单对账哪个群")).text).toContain(copy.href);
  expect((await callTool(ctx, "read_profile", { subject: uri })).text).toContain("讨论退单对账");
  expect((await callTool(ctx, "read_profile", { subject: copy.href })).text).toContain("讨论退单对账");
  expect((await callTool(ctx, "read_profile", { subject: copy.href.replace("/群聊/", "/人物/") })).isError).toBe(true);
  expect((await callTool(ctx, "read_profile", { subject: copy.href.replace(/~\w+$/, "~000000000000") })).isError).toBe(true);
  await run(app.db, "update sources set title=? where id=?", "结算讨论群", source.id);
  const read = await callTool(ctx, "read_profile", { subject });
  expect(read.text).toContain("结算讨论群");
  expect(read.text).not.toContain("私下备注");
  const who = await query("退款接口找谁");
  expect(who.text).toContain('read_profile(subject="omem://spaces/team/profiles/人物/小王');
  expect(who.text).not.toContain("@example.com");
  expect((await callTool(ctx, "read_profile", { subject: person.subject })).text).toContain("负责退款接口");
  expect((await query("延期")).text).toContain("延期");
  await run(app.db, "update profile_facts set updated_at='2001-01-01' where aspect='topic'");
  expect((await query("延期")).text).not.toContain("结算讨论群");
  const records = await visibleRecords(audience, "profiles");
  expect(records.find(r => r.type === "chat")?.facts).toMatchObject([{ text: "讨论退单对账" }]);
  expect(records.find(r => r.type === "person")?.title).toEqual("小王");
  expect(await visibleRecords({ ...audience, readers: ["owner", "li"] }, "profiles")).toEqual([]);
  await upsertSource(app, { spaceId: "team", kind: "doc", uri: "doc:plan", title: "方案", text: "说明\n小王负责退款接口" });
  const moved = (await visibleRecords(audience, "profiles")).find(r => r.type === "person");
  expect(moved?.facts[0].refs).toEqual(["src:" + doc.id + "#L2-L2"]);
  await setVisibility(app, doc.id, "restricted", []);
  expect((await visibleRecords(audience, "profiles")).map(r => r.type)).toEqual(["chat"]);
  await setVisibility(app, doc.id, "space", []);
  await addSourceNote(app, { sourceId: doc.id, lineStart: 2, kind: "wrong", note: "分工有误", by: "owner" });
  expect((await visibleRecords(audience, "profiles")).map(r => r.type)).toEqual(["chat"]);
  syncModules({ context: { disabled: ["chats"] } });
  expect(await visibleRecords(audience, "profiles")).toEqual([]);
  syncModules({});
  await run(app.db, "update sources set attention='ignore', attention_by='owner' where id=?", source.id);
  expect(await visibleRecords(audience, "profiles")).toEqual([]);
});

it("工作线只查活动共享记录，按用途续查，权限或结果变化后拒绝续查", async () => {
  const { app, audience, ctx } = await setup();
  const add = (title: string) => upsertItem(app, undefined, {
    kind: "line", title, detail: "优化回款流程 [隐去](src:secret#L1) omem://spaces/out/wiki/旧资料", spaceId: "team", userId: "owner",
  }, "user");
  const a = await add("流程升级");
  const b = await add("财务改造");
  const hidden = await add("私下讨论");
  const closed = await add("已结束");
  await run(app.db, "update items set visibility='private' where id=?", hidden.id);
  await run(app.db, "update items set status='done' where id=?", closed.id);
  const input = { query: "回款流程", objects: "lines", limit: 1 };
  const first = await callTool(ctx, "search", input);
  expect(first.text).toContain("/lines/");
  const uri = first.text.match(/omem:\/\/[^"\s]+/)![0];
  const linked = await callTool(ctx, "read_item", { item_id: uri });
  expect(linked.text).toContain("优化回款流程");
  const guest = await callTool({ ...ctx, role: "guest" }, "read_item", { item_id: uri });
  expect(guest.text).toContain("优化回款流程");
  expect(guest.text).not.toMatch(/secret|旧资料|owner|places|runs/);
  expect((await callTool({ ...ctx, view: { asOf: "2001-01-01" } }, "read_item", { item_id: uri })).isError).toBe(true);
  expect((await callTool({ ...ctx, spaces: ["personal"] }, "read_item", { item_id: uri })).isError).toBe(true);
  expect((await callTool(ctx, "read_profile", { subject: uri })).isError).toBe(true);
  const object_cursor = first.text.match(/object_cursor=(\S+)/)?.[1];
  expect(object_cursor).toBeTruthy();
  const second = await callTool(ctx, "search", { ...input, object_cursor });
  const text = first.text + second.text;
  for (const row of [a, b]) expect(text).toContain('read_item(item_id="omem://spaces/team/lines/' + row.title);
  expect((await callTool(ctx, "read_item", { item_id: a.id })).text).toContain(a.title);
  expect(text).not.toMatch(/私下讨论|已结束|secret|旧资料|隐去/);
  expect((await callTool(ctx, "search", { ...input, query: "secret" })).text).not.toContain("read_item");
  // 只读成员有权读空间材料，不自动获得其他成员的事项。
  expect(await visibleRecords(audience, "lines")).toEqual([]);
  const own = await upsertItem(app, undefined, { kind: "line", title: "成员线", spaceId: "team", userId: "lin" }, "user");
  expect((await visibleRecords(audience, "lines")).map(r => r.key)).toEqual([own.id]);
  expect(await visibleRecords({ ...audience, readers: ["owner", "li"] }, "lines")).toEqual([]);
  await run(app.db, "update items set status='expired' where id=?", b.id);
  expect((await callTool(ctx, "search", { ...input, object_cursor })).isError).toBe(true);
  expect((await callTool({ ...ctx, itemDiscoverySpaces: [] }, "search", input)).text).not.toContain(a.title);
  syncModules({ context: { disabled: ["lines"] } });
  expect(await visibleRecords(audience, "lines")).toEqual([]);
});

it("不能通过专查绕过本轮读取工具、访客或材料范围限制", async () => {
  const { app, ctx } = await setup();
  const input = { query: "流程", objects: "lines" };
  await upsertItem(app, undefined, { kind: "line", title: "个人计划", spaceId: "personal", userId: "owner" }, "user");
  const guest = { ...ctx, commandHomeUser: null, spaces: ["personal", "team"] };
  expect((await callTool(guest, "search", { ...input, query: "个人计划", space: "*" })).text).not.toContain("个人计划");
  await upsertItem(app, undefined, { kind: "line", title: "流程优化", spaceId: "team", userId: "owner" }, "user");
  expect((await callTool({ ...ctx, role: "guest" }, "search", input)).text).toContain("流程优化");
  for (const extra of [{ role: "guest", spaces: null }, { sourceSpaces: ["team"] }, { tools: new Set(["search"]) }])
    expect((await callTool({ ...ctx, ...extra }, "search", input)).isError).toBe(true);
  expect((await callTool(ctx, "search", { ...input, scope: "sources" })).isError).toBe(true);
  expect((await callTool({ ...ctx, tools: new Set(["search"]) }, "search", { ...input, objects: "profiles" })).isError).toBe(true);
});
