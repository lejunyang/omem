import { afterEach, expect, it } from "vitest";
import "../../../../src/main.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { recordTag } from "../../../../src/context/shared/addresses/record.ts";
import { addSourceNote } from "../../../../src/context/sources/intake/attention.ts";
import { writeProfileFact } from "../../../../src/context/sources/profiles.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { profileDocument } from "../../../../src/context/wiki/records/profile.ts";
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
  const turn = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "team", title: "整理" });
  return { app, writer: { userId: "owner", by: "ingest" as const, runId: turn.id } };
}

it("人物正文按职责、事项和话题分组，只引用本空间的有效行段", async () => {
  const { app, writer } = await setup();
  await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('wang@example.com','小王','ou_wang',?)", new Date().toISOString());
  const subject = "person:wang@example.com";
  const tag = recordTag("team", "profiles", subject);
  const doc = { spaceId: "team", kind: "doc" as const, uri: "doc:plan", title: "分工", text: "小王负责结算\n小王跟进退款\n小王参与对账" };
  const source = await upsertSource(app, doc);
  const ref = "src:" + source.id;
  await writeProfileFact(app, { subject, aspect: "role", text: "负责结算", refs: [ref + "#L1"] }, writer);
  await writeProfileFact(app, { subject, aspect: "works_on", text: "跟进退款", refs: [ref + "#L2"] }, writer);
  await writeProfileFact(app, { subject, aspect: "key_in", topic: "对账", text: "参与接口核对", refs: [ref + "#L2-L3"] }, writer);
  const other = await upsertSource(app, { ...doc, spaceId: "personal", text: "小王准备旅行" });
  await writeProfileFact(app, { subject, aspect: "works_on", text: "准备旅行", refs: ["src:" + other.id + "#L1"] }, writer);
  const read = () => profileDocument(app, "lin", "team", tag);
  const result = await read();
  expect(result).toMatchObject({ id: tag, title: "小王", href: "omem://spaces/team/profiles/人物/小王" + tag });
  expect(result?.body).toMatch(/## 角色与职责.*负责结算.*## 负责事项.*跟进退款.*## 关键话题.*对账.*参与接口核对/s);
  expect(result?.body).toContain("omem://spaces/team/sources/文档/分工.md#L2-L3");
  expect(result?.body).toMatch(/\d{4}-\d\d-\d\d \d\d:\d\d/);
  expect(JSON.stringify(result)).not.toMatch(/旅行|ou_wang|wang@example|person:|src:|群用途|^# /m);
  expect(await profileDocument(app, "li", "team", tag)).toBeNull();
  expect(await profileDocument(app, "owner", "personal", tag)).toBeNull();
  expect(await profileDocument(app, "lin", "team", "")).toBeNull();
  await upsertSource(app, { ...doc, text: "最新安排\n" + doc.text });
  expect((await read())?.body).toContain("分工.md#L3-L4");
  await addSourceNote(app, { sourceId: source.id, lineStart: 3, kind: "wrong", note: "分工有误", by: "owner" });
  expect((await read())?.body).not.toMatch(/负责事项|关键话题/);
  await setVisibility(app, source.id, "restricted", []);
  expect(await read()).toBeNull();
});

it("依据名称含联系方式时只显示已核权的行段，撤销访问后不会沿用旧链接", async () => {
  const { app, writer } = await setup();
  const subject = "person:wang@example.com";
  await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('wang@example.com','小王','ou_wang',?)", new Date().toISOString());
  const source = await upsertSource(app, { spaceId: "team", kind: "doc", uri: "doc:roles", title: "备注 ou_hidden", text: "小王负责结算" });
  await writeProfileFact(app, { subject, aspect: "role", text: "负责结算", refs: [`src:${source.id}#L1`] }, writer);
  const read = () => profileDocument(app, "lin", "team", recordTag("team", "profiles", subject));
  const result = await read();
  expect(result?.body).toContain(`](src:${source.id}#L1-L1)`);
  expect(JSON.stringify(result)).not.toMatch(/ou_hidden|wang@example|ou_wang/);
  await setVisibility(app, source.id, "restricted", []);
  expect(await read()).toBeNull();
});

it("群画像按用途、类型、话题、推动人分组，文字里夹带的链接和越界引用不能打开", async () => {
  const { app, writer } = await setup();
  const subject = "chat:oc_demo";
  const source = await upsertSource(app, { spaceId: "team", kind: "chat", uri: "lark:oc_demo", title: "对账讨论群", text: "协调对账\n讨论排期" });
  const refs = ["src:" + source.id + "#L1"];
  const read = () => profileDocument(app, "lin", "team", recordTag("team", "profiles", subject));
  await writeProfileFact(app, { subject, aspect: "purpose", text: "协调对账 [邀请](https://example.com) person:ou_hidden", refs }, writer);
  await writeProfileFact(app, { subject, aspect: "kind", text: "项目群", refs }, writer);
  await writeProfileFact(app, { subject, aspect: "topic", topic: "排期", text: "讨论上线时间", refs }, writer);
  const driver = await writeProfileFact(app, { subject, aspect: "driver", topic: "排期", text: "小王协调 ou_demo", refs }, writer);
  const result = await read();
  expect(result?.body).toMatch(/## 群用途.*协调对账.*## 群类型.*项目群.*## 近期话题.*排期.*讨论上线时间.*## 推动人.*小王协调/s);
  expect(result?.body).toContain("omem://spaces/team/sources/聊天/对账讨论群.md#L1");
  expect(JSON.stringify(result)).not.toMatch(/oc_demo|ou_demo|ou_hidden|example|邀请|角色与职责/);
  await run(app.db, "update profile_facts set refs=? where id=?", JSON.stringify([...refs, "src:" + source.id + "#L20"]), driver.id);
  expect((await read())?.body).not.toContain("推动人");
  syncModules({ context: { disabled: ["people"] } });
  expect(await read()).toBeNull();
});
