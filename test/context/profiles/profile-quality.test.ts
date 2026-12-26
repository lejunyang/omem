import { describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER } from "../../../src/core/users.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { peopleOnItem, personItems, personWork } from "../../../src/context/sources/people-work.ts";
import { profileCoverage } from "../../../src/context/sources/profile-coverage.ts";
import { canonicalSubject, personKey, profileFacts, readProfile } from "../../../src/context/sources/profiles.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";

/** Profiles written right (docs/v2/context/source-findings.md): the person is someone known and in the cited lines, one person one profile, one fact per slot, and what is over is past. */
describe("writing profiles that hold", async () => {
  const app = await testApp();
  await createSpace(app, { id: "proj", name: "项目 A" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "proj", "lin", "reader");
  const at = new Date().toISOString();
  // 小王 is two address-book rows: lark-cli's with his email, and the bot's (another app's open_id) without one.
  await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('wang@example.com','小王','ou_wang',?)", at);
  await run(app.db, "insert into lark_people(name,bot_open_id,user_id,updated_at) values('小王','ou_bot_wang','u_wang',?)", at);
  await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('li.a@example.com','小李','ou_li_a',?), ('li.b@example.com','小李','ou_li_b',?)", at, at);
  const lines = ["[2026-12-01 10:00] 小王: 退款接口我来改", "[2026-12-01 10:01] 小林: @小赵 对账那边你看下", "[2026-12-01 10:02] 小林: 小王负责的接口周五好", "[2026-12-01 10:03] 小林: 午饭吃什么"];
  const chat = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_refund", title: "退款改造群", text: lines.join("\n") });
  for (const [line, sender, name, content, mentions] of [
    [1, "ou_wang", "小王", "退款接口我来改", "[]"], [2, "ou_lin", "小林", "@小赵 对账那边你看下", JSON.stringify([{ id: "ou_zhao", name: "小赵" }])],
    [3, "ou_lin", "小林", "小王负责的接口周五好", "[]"], [4, "ou_lin", "小林", "午饭吃什么", "[]"],
  ] as const)
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,mentions,create_ms) values(?,?,?,?,?,'user',?,?,?,?)", `om_${line}`, "oc_refund", chat.id, line, sender, name, content, mentions, Date.now());
  await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('zhao@example.com','小赵','ou_zhao',?)", at);
  const other = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_other", title: "别的群", text: "[2026-12-01 10:00] 小林: 别的事" });
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms) values('om_o1','oc_other',?,1,'ou_lin','user','小林','别的事',?)", other.id, Date.now());
  // A private chat of 小王's with the owner (only the owner may see it), and a document that names him.
  const p2p = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_p2p_wang", title: "小王", text: "[2026-12-01 09:00] 本人: 你下个月转去做结算吧\n[2026-12-01 09:01] 小王: 好" });
  await run(app.db, "insert into lark_cursors(chat_id, name, kind) values('oc_p2p_wang', '小王', 'p2p')");
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms) values('om_p1','oc_p2p_wang',?,1,'ou_owner','owner','本人','你下个月转去做结算吧',?), ('om_p2','oc_p2p_wang',?,2,'ou_wang','user','小王','好',?)", p2p.id, Date.now(), p2p.id, Date.now());
  await setVisibility(app, p2p.id, "restricted");
  const doc = await upsertSource(app, { spaceId: "proj", kind: "doc", uri: "doc:plan", title: "退款方案", text: "# 退款方案\n\n负责人：小王\n\n排期：下周" });
  const owner: ToolContext = { app, runId: null, spaceId: "proj", spaces: null, tools: null, actor: "agent", userId: OWNER, role: "ingest" };
  const write = (args: Record<string, unknown>) => callTool(owner, "update_profile", args);

  it("takes a person only by an id or email it knows, or a name nobody else has", async () => {
    expect((await write({ subject: "person:ou_", aspect: "role", text: "退款后端", refs: [`src:${chat.id}#L1-L1`] })).text).toMatch(/认不出这个人/);
    expect((await write({ subject: "person:nobody@example.com", aspect: "role", text: "退款后端", refs: [`src:${chat.id}#L1-L1`] })).text).toMatch(/认不出这个人/);
    expect((await canonicalSubject(app, "person:小王")).subject).toBe("person:wang@example.com");
    await expect(() => canonicalSubject(app, "person:小李")).rejects.toThrow(/同名不止一个/);
  });

  it("refuses a fact whose cited lines do not show the person or are not the chat's", async () => {
    // Line 4 is 小林 about lunch: nothing of 小王 there.
    expect((await write({ subject: "person:ou_wang", aspect: "role", text: "退款后端", refs: [`src:${chat.id}#L4-L4`] })).text).toMatch(/引用的行里没有「小王」/);
    expect((await write({ subject: "chat:oc_refund", aspect: "purpose", text: "退款改造的项目群", refs: [`src:${other.id}#L1-L1`] })).text).toMatch(/不在这个群/);
    // His own message, a line that @-s him, a line that names him, his private chat, a document naming him: each shows him.
    expect((await write({ subject: "person:小王", aspect: "role", text: "项目 A 后端，负责退款接口", refs: [`src:${chat.id}#L1-L1`] })).isError).toBe(false);
    expect((await write({ subject: "person:ou_zhao", aspect: "works_on", text: "在看对账", refs: [`src:${chat.id}#L2-L2`] })).isError).toBe(false);
    expect((await write({ subject: "person:ou_wang", aspect: "key_in", topic: "退款接口", text: "退款接口的负责人", refs: [`src:${chat.id}#L3-L3`] })).isError).toBe(false);
    expect((await write({ subject: "person:ou_wang", aspect: "works_on", topic: "结算", text: "下个月转去做结算", refs: [`src:${p2p.id}#L1-L1`] })).isError).toBe(false);
    expect((await write({ subject: "person:wang@example.com", aspect: "works_on", topic: "退款方案", text: "负责退款方案", refs: [`src:${doc.id}#L3-L3`] })).isError).toBe(false);
  });

  it("keeps one profile per person whatever id it is written or read by", async () => {
    expect(await personKey(app, "ou_bot_wang")).toBe("wang@example.com");
    expect(await personKey(app, "u_wang")).toBe("wang@example.com");
    // Written under the bot's id: the same subject; read by any id of his: the same facts.
    expect((await write({ subject: "person:ou_bot_wang", aspect: "role", text: "项目 A 后端，负责退款接口", refs: [`src:${chat.id}#L1-L1`] })).text).toContain("补上了引用");
    const byEmail = (await readProfile(app, OWNER, "person:wang@example.com")).facts.map((f) => f.id).sort();
    expect((await readProfile(app, OWNER, "person:ou_bot_wang")).facts.map((f) => f.id).sort()).toEqual(byEmail);
    // A fact stored under an id before the address book knew his email is read under the email once it does.
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms) values('om_q','oc_other',?,2,'ou_qian','user','小钱','x',?)", other.id, Date.now());
    await run(app.db, `insert into profile_facts(id,subject,aspect,text,refs,"by",created_at,updated_at) values('pf_old','person:ou_qian','role','测试',?, 'ingest', ?, ?)`, JSON.stringify([`src:${other.id}#L2-L2`]), at, at);
    await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('qian@example.com','小钱','ou_qian',?)", at);
    expect((await profileFacts(app, OWNER, "person:qian@example.com")).map((f) => f.id)).toEqual(["pf_old"]);
  });

  it("does not put a second fact beside one on the same slot: it is revised", async () => {
    const r = await write({ subject: "person:ou_wang", aspect: "role", text: "项目 A 前端", refs: [`src:${chat.id}#L1-L1`] });
    expect(r.isError).toBe(true);
    const [role] = (await profileFacts(app, OWNER, "person:wang@example.com")).filter((f) => f.aspect === "role");
    expect(r.text).toContain(`已有一条角色：${role.id}「项目 A 后端，负责退款接口」`);
    expect((await write({ subject: "person:ou_wang", aspect: "key_in", topic: "退款接口", text: "退款接口拍板的人", refs: [`src:${chat.id}#L1-L1`] })).text).toMatch(/已有一条关键人物/);
    // Another topic is another fact; revising after reading the line is how a slot changes.
    await callTool(owner, "read_source", { source: chat.id, from: 1, to: 3 });
    expect((await write({ subject: "person:ou_wang", aspect: "role", text: "项目 A 后端组长", refs: [`src:${chat.id}#L1-L1`], revises: role.id, reason: "第 1 行他在分活" })).text).toMatch(/已修订/);
    expect((await profileFacts(app, OWNER, "person:wang@example.com")).filter((f) => f.aspect === "role").map((f) => f.text)).toEqual(["项目 A 后端组长"]);
  });

  it("gives a reader only what they may see: a fact from the owner's private chat stays the owner's", async () => {
    const forLin = (await profileFacts(app, "lin", "person:wang@example.com")).map((f) => f.text);
    expect(forLin).toContain("项目 A 后端组长");
    expect(forLin).not.toContain("下个月转去做结算");
    expect((await profileFacts(app, OWNER, "person:wang@example.com")).map((f) => f.text)).toContain("下个月转去做结算");
    // A guest's run in another space: nothing.
    expect(await profileFacts(app, OWNER, "person:wang@example.com", { scope: ["elsewhere"] })).toEqual([]);
  });

  it("ties what a person works on to an item or line; once it closes, it is past", async () => {
    const line = await upsertItem(app, undefined, { spaceId: "proj", kind: "line", title: "退款改造上线" }, "user");
    const task = await upsertItem(app, undefined, { spaceId: "proj", title: "退款接口联调" }, "user");
    await run(app.db, "update items set parent_id = ? where id = ?", line.id, task.id);
    expect((await write({ subject: "person:ou_wang", aspect: "role", text: "x", refs: [`src:${chat.id}#L1-L1`], item_id: task.id })).text).toMatch(/item_id 只用在 works_on/);
    const w = await write({ subject: "person:ou_wang", aspect: "works_on", topic: "退款接口", text: "在改退款接口，周五联调", refs: [`src:${chat.id}#L1-L1`, `src:${chat.id}#L3-L3`], item_id: task.id });
    expect(w.isError, w.text).toBe(false);
    await callTool(owner, "record_findings", { findings: [{ kind: "progress", summary: "小林催对账", refs: [`src:${chat.id}#L2-L2`], item_id: task.id, people: [{ id: "ou_lin", role: "driver" }] }] });
    expect((await personWork(app, "ou_wang")).map((x) => [x.fact.text, x.item?.id, x.item?.lineId, x.current])).toEqual(expect.arrayContaining([["在改退款接口，周五联调", task.id, line.id, true]]));
    const onLine = await peopleOnItem(app, line.id);
    expect(onLine.map((p) => [p.subject, p.roles])).toEqual(expect.arrayContaining([["person:wang@example.com", ["works_on"]], ["person:ou_lin", ["driver"]]]));
    expect((await personItems(app, "ou_lin")).map((p) => [p.item.id, p.roles])).toEqual([[task.id, ["driver"]]]);
    expect((await personItems(app, "person:wang@example.com")).map((p) => p.item.id)).toEqual([task.id]);
    // Done: no longer current, and a closed item takes no new work.
    await upsertItem(app, task.id, { status: "done" }, "user");
    expect((await personWork(app, "ou_wang")).some((x) => x.fact.text === "在改退款接口，周五联调")).toBe(false);
    expect((await personWork(app, "ou_wang", {}, { includePast: true })).find((x) => x.fact.text === "在改退款接口，周五联调")).toMatchObject({ current: false });
    expect((await profileFacts(app, OWNER, "person:wang@example.com")).some((f) => f.text === "在改退款接口，周五联调")).toBe(false);
    expect(await personItems(app, "ou_lin")).toEqual([]);
    expect((await write({ subject: "person:ou_wang", aspect: "works_on", topic: "联调", text: "再联调", refs: [`src:${chat.id}#L1-L1`], item_id: task.id })).text).toMatch(/已经结束/);
    // Three weeks with nothing citing it anew: past too.
    await run(app.db, "update profile_facts set updated_at = ? where aspect = 'works_on' and topic = '退款方案'", new Date(Date.now() - 22 * 86400_000).toISOString());
    expect((await profileFacts(app, OWNER, "person:wang@example.com")).some((f) => f.topic === "退款方案")).toBe(false);
  });

  it("counts coverage and freshness without names", async () => {
    const c = await profileCoverage(app, { days: 14, minMessages: 1 });
    // Two groups (the private chat is not one), neither with a purpose yet.
    expect(c.chats.active).toBe(2);
    expect(c.chats.activeNoPurpose).toBe(2);
    expect(c.facts.worksOnItemClosed).toBe(1);
    expect(c.facts.byAspect.role).toBe(2);
    expect(c.facts.extraSubjectsForSamePerson).toBe(0);
    expect(JSON.stringify(c)).not.toMatch(/小王|wang|退款/);
  });

  it("adds a code to a chat kind, keeps it on repeated citations and replaces it on revision", async () => {
    const fact = { subject: "chat:oc_refund", aspect: "kind", text: "项目群", refs: [`src:${chat.id}#L1-L1`] };
    const current = async () => (await profileFacts(app, owner.userId, fact.subject)).find(f => f.aspect === "kind")!;
    expect((await write({ ...fact, kind_code: "unknown" })).isError).toBe(true);
    expect((await write({ ...fact, aspect: "purpose", kind_code: "project" })).text).toContain("kind_code 只用在 kind");
    expect((await write(fact)).isError).toBe(false);
    const first = await current();
    expect(first).not.toHaveProperty("kindCode");
    expect((await write({ ...fact, kind_code: "project" })).isError).toBe(false);
    expect((await write(fact)).isError).toBe(false);
    expect(await current()).toMatchObject({ id: first.id, kindCode: "project" });
    await callTool(owner, "read_source", { source: chat.id, from: 1, to: 1 });
    const changed = await write({ ...fact, text: "通知群", kind_code: "notice", revises: first.id, reason: "群用途变了" });
    expect(changed.isError, changed.text).toBe(false);
    expect(await current()).toMatchObject({ text: "通知群", kindCode: "notice" });
  });

  it("links a key person to an open item and retires the fact when the item closes", async () => {
    const task = await upsertItem(app, undefined, { spaceId: "proj", title: "项目 A 对账" }, "user");
    const fact = { subject: "person:ou_zhao", aspect: "key_in", topic: "对账", text: "小赵负责对账", refs: [`src:${chat.id}#L2-L2`], item_id: task.id };
    const key = async () => (await readProfile(app, owner.userId, fact.subject)).facts.find(f => f.aspect === "key_in");
    const line = await upsertItem(app, undefined, { spaceId: "proj", kind: "line", title: "项目 A 交付" }, "user");
    expect((await write({ ...fact, item_id: line.id })).text).toContain("只接受普通事项");
    expect((await write(fact)).isError).toBe(false);
    expect((await key())?.itemId).toBe(task.id);
    await upsertItem(app, task.id, { status: "done" }, "user");
    expect(await key()).toBeUndefined();
    expect((await write(fact)).text).toContain("已经结束");
  });
});
