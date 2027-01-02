import { afterEach, describe, expect, it } from "vitest";
import "../../../../src/main.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { now } from "../../../../src/core/util.ts";
import { reconcileRows } from "../../../../src/context/search/rows/store.ts";
import { search, type SearchOptions } from "../../../../src/context/search/search.ts";
import { moveSource } from "../../../../src/context/sources/intake/archive.ts";
import { retractProfileFact, writeProfileFact } from "../../../../src/context/sources/profiles.ts";
import { deleteSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { testApp } from "../../../helpers.ts";

const apps: App[] = [];
afterEach(() => { syncModules({}); for (const app of apps.splice(0)) app.db.close(); });
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.rerank.enabled = false;
  await createSpace(app, { id: "team", name: "项目甲", kind: "project" });
  await createSpace(app, { id: "other", name: "项目乙", kind: "project" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "team", "lin", "reader");
  for (const [email, name, id] of [["wang@example.com", "小王", "ou_wang"], ["zhao@example.com", "小赵", "ou_zhao"]])
    await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values(?,?,?,?)", email, name, id, now());
  const chat = await upsertSource(app, { spaceId: "team", kind: "chat", uri: "lark:oc_refund", title: "结算讨论群", text: "讨论退单对账\n今天讨论延期" });
  const doc = await upsertSource(app, { spaceId: "team", kind: "doc", uri: "doc:plan", title: "方案", text: "小王负责退款接口\n小赵负责发货接口\n小王也看退款的报警" });
  const writer = { userId: "owner", by: "ingest" as const, runId: (await createRun(app, { kind: "ingest", title: "整理", spaceId: "team", userId: "owner" })).id };
  const fact = (subject: string, aspect: string, text: string, ref: string, more = {}) => writeProfileFact(app, { subject, aspect, text, refs: [ref], ...more }, writer);
  const found = async (q: string, more: Partial<SearchOptions> = {}) => (await search(app, q, { userId: "owner", only: ["profiles"], ...more })).map(h => h.title);
  return { app, chat, doc, fact, found, writer };
}

describe("人和群的画像进同一次搜索", () => {
  it("按职责、用途和话题找到人和群，普通搜索里最多一条，不带邮箱", async () => {
    const { app, chat, doc, fact, found } = await setup();
    await fact("person:ou_wang", "role", "负责退款接口", `src:${doc.id}#L1`);
    await fact("person:ou_zhao", "role", "负责发货接口", `src:${doc.id}#L2`);
    await fact("chat:oc_refund", "purpose", "讨论退单对账", `src:${chat.id}#L1`);
    await fact("chat:oc_refund", "topic", "今天说到要晚两天", `src:${chat.id}#L2`, { topic: "延期" });
    expect(await found("退单对账哪个群")).toEqual(["结算讨论群"]);
    expect(await found("延期")).toEqual(["结算讨论群"]);
    expect(await found("小赵管什么")).toEqual(["小赵"]);
    expect((await found("接口")).sort()).toEqual(["小王", "小赵"].sort());
    const hits = (await search(app, "接口", { userId: "owner" })).filter(h => h.type === "profile");
    expect(hits).toHaveLength(1);
    const [who] = await search(app, "退款接口", { userId: "owner", only: ["profiles"] });
    expect(who).toMatchObject({ type: "profile", kind: "profiles", title: "小王", spaceId: "team", uri: expect.stringMatching(/^omem:\/\/spaces\/team\/profiles\//), snippet: "负责退款接口" });
    expect(JSON.stringify([...hits, who])).not.toContain("example.com");
    // 一个群的几条事实都对上时还是一条。
    expect(await found("结算讨论群")).toEqual(["结算讨论群"]);
  });

  it("依据限了人看的那条不算，同一个人别的那条照样找得到", async () => {
    const { app, doc, fact, found } = await setup();
    const inner = await upsertSource(app, { spaceId: "team", kind: "doc", uri: "doc:inner", title: "内部安排", text: "小王接手退款退款退款的专项" });
    await fact("person:ou_wang", "works_on", "退款专项", `src:${inner.id}#L1`, { topic: "退款专项" });
    await fact("person:ou_wang", "role", "负责退款接口，也看相关的报警和对账", `src:${doc.id}#L1`);
    const said = async (more: Partial<SearchOptions>) => (await search(app, "退款专项", { userId: "owner", only: ["profiles"], ...more })).map(h => h.snippet);
    expect(await said({ userId: "lin" })).toEqual(["退款专项：退款专项"]);
    await setVisibility(app, inner.id, "restricted", []);
    for (const more of [{ userId: "lin" }, {}, { readers: ["owner", "lin"] }]) expect(await said(more)).toEqual(["负责退款接口，也看相关的报警和对账"]);
    await setVisibility(app, doc.id, "restricted", []);
    expect(await found("退款", { userId: "lin" })).toEqual([]);
  });

  it("修订、标为有误、依据改了或删了以后搜不到旧的", async () => {
    const { app, chat, doc, fact, found, writer } = await setup();
    const first = await fact("person:ou_wang", "role", "负责退款接口", `src:${doc.id}#L1`);
    const next = await fact("person:ou_wang", "role", "只看报警", `src:${doc.id}#L3`, { revises: first.id });
    expect(await found("退款接口")).toEqual([]);
    expect(await found("只看报警")).toEqual(["小王"]);
    await retractProfileFact(app, next.id, "不是他", writer);
    expect(await found("只看报警")).toEqual([]);
    await fact("person:ou_zhao", "role", "负责发货接口", `src:${doc.id}#L2`);
    await fact("chat:oc_refund", "topic", "今天说到要晚两天", `src:${chat.id}#L2`, { topic: "延期" });
    await upsertSource(app, { spaceId: "team", kind: "doc", uri: "doc:plan", title: "方案", text: "分工重新定了，没有写名字" });
    expect(await found("发货")).toEqual([]);
    expect(await all(app.db, "select r.id from search_rows r join profile_facts f on f.id = r.item where f.subject like 'person:%'")).toEqual([]);
    // 两周没有新的依据就不算还在谈，行也不留着。
    await run(app.db, "update profile_facts set updated_at = '2001-01-01T00:00:00.000Z' where aspect = 'topic'");
    expect(await found("延期")).toEqual([]);
    await reconcileRows(app);
    expect(await all(app.db, "select id from search_rows where kind = 'profiles'")).toEqual([]);
    await fact("chat:oc_refund", "purpose", "讨论退单对账", `src:${chat.id}#L1`);
    await deleteSource(app, chat.id);
    expect(await found("退单对账")).toEqual([]);
  });

  it("群改名、材料换空间以后跟着新的走", async () => {
    const { app, chat, fact, found } = await setup();
    await fact("chat:oc_refund", "purpose", "讨论退单对账", `src:${chat.id}#L1`);
    await run(app.db, "update sources set title = '回款讨论群' where id = ?", chat.id);
    expect(await found("退单对账")).toEqual(["回款讨论群"]);
    expect(await reconcileRows(app)).toBeGreaterThan(0);
    expect(await found("结算")).toEqual([]);
    expect(await found("回款讨论群")).toEqual(["回款讨论群"]);
    await moveSource(app, chat.id, "other", "换个空间");
    expect(await found("退单对账", { spaces: ["team"] })).toEqual([]);
    expect(await found("退单对账", { spaces: ["other"] })).toEqual(["回款讨论群"]);
    expect(await found("退单对账", { userId: "lin" })).toEqual([]);
  });

  it("点名人物时画像和人物页都给，不查人物时两样都没有，只关画像时人物页还在", async () => {
    const { app, doc, fact } = await setup();
    await fact("person:ou_wang", "role", "负责退款接口", `src:${doc.id}#L1`);
    await writePage(app, "team", "people/wang", { meta: { title: "小王", summary: "负责退款。" }, body: "退款接口找他。" }, { commit: false });
    await writePage(app, "team", "guide/refund", { meta: { title: "退款指南", summary: "退款怎么办。" }, body: "退款接口的说明。" }, { commit: false });
    const types = async (more: Partial<SearchOptions>) => (await search(app, "退款接口", { userId: "owner", ...more })).map(h => h.type === "page" ? h.path : h.type);
    expect((await types({ only: ["people"] })).sort()).toEqual(["people/wang", "profile"]);
    const without = await types({ kinds: { people: false } });
    expect(without).toContain("guide/refund");
    expect(without).not.toContain("people/wang");
    expect(without).not.toContain("profile");
    expect(await types({ only: ["people"], kinds: { profiles: false } })).toEqual(["people/wang"]);
  });

  it("关掉人物就没有画像，关掉聊天就没有群的", async () => {
    const { chat, doc, fact, found } = await setup();
    await fact("chat:oc_refund", "purpose", "讨论退单对账", `src:${chat.id}#L1`);
    await fact("person:ou_wang", "role", "负责退单接口", `src:${doc.id}#L1`);
    syncModules({ context: { disabled: ["chats"] } });
    expect(await found("退单")).toEqual(["小王"]);
    syncModules({ context: { disabled: ["people"] } });
    expect(await found("退单")).toEqual([]);
    syncModules({});
    expect((await found("退单")).sort()).toEqual(["小王", "结算讨论群"].sort());
  });
});
