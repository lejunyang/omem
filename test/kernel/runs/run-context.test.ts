import { describe, expect, it } from "vitest";
import { patrolMaterial } from "../../../src/loops/supervise/heartbeat-material.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity, OWNER } from "../../../src/core/users.ts";
import { addMaterials } from "../../../src/context/items/work/materials.ts";
import { itemRunContext } from "../../../src/context/items/item-role.ts";
import { setParent } from "../../../src/context/items/parent.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { lookContext } from "../../../src/kernel/agent/first-look/first-look.ts";
import { chatsOfSources, peopleChatsContext, readerFor, subjectsOfItems } from "../../../src/context/sources/run-context.ts";
import { noteIngestRead, upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

/** 人物和群的上下文 (sources/run-context.ts): one function, the same text for every run, each reader seeing what they may. */
describe("the chats and people of a run", async () => {
  const app = await testApp();
  await createSpace(app, { id: "proj", name: "项目 A" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "proj", "lin", "reader");
  const lines = ["[2026-12-01 10:00] 小王: 退款接口我来改", "[2026-12-01 10:01] 小王: 周五前给文档", "[2026-12-01 10:02] 小林: 我来对接口"];
  const chat = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_refund", title: "退款改造群", text: lines.join("\n") });
  const quiet = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_quiet", title: "茶水间", text: "[2026-12-01 10:00] 小林: 有人要咖啡吗" });
  const now = Date.now();
  for (const [i, sender, name] of [[1, "ou_wang", "小王"], [2, "ou_wang", "小王"], [3, "ou_lin", "小林"]] as const)
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms) values(?,?,?,?,?,'user',?,'x',?)", `om_${i}`, "oc_refund", chat.id, i, sender, name, now - (3 - i) * 1000);
  await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('wang@example.com','小王','ou_wang',?)", new Date().toISOString());
  // A note only the owner may read: facts citing it are the owner's alone.
  const secret = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "note:secret", title: "单聊", text: "小王在准备转岗" });
  await setVisibility(app, secret.id, "restricted");
  const owner: ToolContext = { app, runId: null, spaceId: "proj", spaces: null, tools: null, actor: "agent", userId: OWNER, role: "work-state" };
  for (const args of [
    { subject: "chat:oc_refund", aspect: "purpose", text: "定退款改造的接口和排期", refs: [`src:${chat.id}#L1-L2`] },
    { subject: "chat:oc_refund", aspect: "kind", text: "项目群", refs: [`src:${chat.id}#L1-L3`] },
    { subject: "person:ou_wang", aspect: "role", text: "项目 A 后端，负责退款接口", refs: [`src:${chat.id}#L1-L1`] },
    { subject: "person:ou_wang", aspect: "works_on", text: "在准备转岗", refs: [`src:${secret.id}#L1-L1`] },
  ]) expect((await callTool(owner, "update_profile", args)).isError).toBe(false);
  const line = await upsertItem(app, undefined, { spaceId: "proj", kind: "line", title: "退款改造" }, "user");
  const item = await upsertItem(app, undefined, { spaceId: "proj", title: "退款接口周五联调" }, "user");
  await setParent(app, item.id, line.id);
  await addMaterials(app, item.id, [{ kind: "source", ref: chat.id }], OWNER, "agent");
  const memberLine = await upsertItem(app, undefined, { spaceId: "proj", kind: "line", title: "对账报表", userId: "lin" }, "user");
  await run(app.db, "update items set user_id = 'lin' where id = ?", memberLine.id);
  await linkIdentity(app, "lin", "lark", "ou_lin");
  const subjects = { chats: ["oc_refund", "oc_quiet"], people: [{ id: "ou_wang", name: "小王" }, { id: "ou_lin", name: "小林" }, { id: "ou_nobody", name: "路人" }], items: [item.id] };

  it("gives the owner's run the chat, the people with their cards, and the line the item is under", async () => {
    await writePage(app, "personal", "people/小王-wang", { meta: { title: "小王", kind: "person", summary: "常找本人确认退款字段" }, body: "## 负责什么\n\n退款接口。" }, { actor: "user" });
    const text = await peopleChatsContext(app, subjects, { userId: OWNER });
    expect(text).toMatch(/^## 涉及的群和人/);
    expect(text).toContain("群「退款改造群」（oc_refund）");
    expect(text).toMatch(new RegExp(`- 用途：定退款改造的接口和排期 src:${chat.id}#L1-L2`));
    expect(text).toContain("- 类型：项目群");
    expect(text).toContain(`关联的未结事项：${item.id}「退款接口周五联调」`);
    expect(text).toContain(`本人这几周在推的线：「退款改造」（${line.id}）`);
    expect(text).toContain("这次的事属于：「退款改造」");
    expect(text).toContain("- 小王（ou_wang）：常找本人确认退款字段（人物卡 personal:people/小王-wang）");
    expect(text).toContain("在做：在准备转岗");
    // A colleague who uses omem: the owner's run sees the lines they are on.
    expect(text).toContain("- 小林（ou_lin）：omem 成员，在推：「对账报表」");
    // A chat and a person with nothing on record get no heading.
    expect(text).not.toContain("茶水间");
    expect(text).not.toContain("oc_quiet");
    expect(text).not.toContain("路人");
  });

  it("gives a member's run only the shared facts they may see, their own lines, never the owner's card, lines or items", async () => {
    const text = await peopleChatsContext(app, subjects, await readerFor(app, "lin", ["proj"]));
    expect(text).toContain("- 用途：定退款改造的接口和排期");
    expect(text).toContain("- 小王（ou_wang）：角色：项目 A 后端，负责退款接口");
    expect(text).not.toContain("人物卡");
    expect(text).not.toContain("转岗");
    expect(text).not.toContain("退款接口周五联调");
    expect(text).not.toContain("「退款改造」");
    expect(text).toContain("小林这几周在推的线：「对账报表」");
    expect(text).not.toContain("omem 成员");
  });

  it("gives a guest's run nothing from a personal space, no card, no lines, no items", async () => {
    const text = await peopleChatsContext(app, subjects, { userId: OWNER, guest: true, scope: ["proj", "personal"] });
    expect(text).toContain("角色：项目 A 后端，负责退款接口");
    expect(text).not.toMatch(/人物卡|转岗|在推的线|未结事项|omem 成员/);
    // Nothing the guest may see: nothing at all, not an empty heading.
    expect(await peopleChatsContext(app, subjects, { userId: OWNER, guest: true, scope: ["personal"] })).toBe("");
  });

  it("stays within its size and says what was left out", async () => {
    const text = await peopleChatsContext(app, subjects, { userId: OWNER }, { maxChars: 260, heading: false });
    expect(text.length).toBeLessThan(400);
    expect(text).toMatch(/还有 \d+ 个群或人没有列出/);
    expect(await peopleChatsContext(app, { chats: ["oc_quiet"], people: [{ id: "ou_nobody" }] }, { userId: OWNER }, { lines: false })).toBe("");
  });

  it("finds the chats and people an item involves", async () => {
    expect(await chatsOfSources(app, [chat.id, quiet.id, secret.id])).toEqual(["oc_refund", "oc_quiet"]);
    await run(app.db, `insert into source_findings(id,source_id,chat_id,kind,item_id,summary,refs,people,run_id,"by",created_at,updated_at) values('sf_1',?,'oc_refund','progress',?,'小王在改接口',?,?,null,'ingest',?,?)`,
      chat.id, item.id, JSON.stringify([`src:${chat.id}#L1-L1`]), JSON.stringify([{ id: "ou_wang", name: "小王", role: "driver" }]), new Date().toISOString(), new Date().toISOString());
    const s = await subjectsOfItems(app, [item.id]);
    expect(s.chats).toEqual(["oc_refund"]);
    expect(s.people).toEqual([{ id: "ou_wang", name: "小王" }]);
    // What the item role's runs and the deadline check are given: with the owner's work state when there is one.
    const text = await itemRunContext(app, [item.id], OWNER, null);
    expect(text).toContain("群「退款改造群」");
    expect(text).toContain("- 小王（ou_wang）");
    expect(text).toContain("这次的事属于：「退款改造」");
  });

  it("tells the patrol where a chat's new lines are, what 整理 read of them and what it found", async () => {
    const since = new Date(now - 1500).toISOString();
    await noteIngestRead(app, OWNER, [{ sourceId: chat.id, from: 1, to: 2, version: "v1" }]);
    const fresh = [{ id: chat.id, space_id: "proj", uri: "lark:oc_refund", title: "退款改造群", kind: "chat" }, { id: secret.id, space_id: "personal", uri: "note:secret", title: "单聊", kind: "note" }];
    const p = await patrolMaterial(app, fresh, since, [item.id], { userId: "owner" });
    expect(p.list).toContain(`- ${chat.id} proj:lark:oc_refund「退款改造群」(chat)：新内容在第 2–3 行，整理读过其中第 2 行（整理结果 1 条，见下）`);
    expect(p.list).toContain(`- ${secret.id} personal:note:secret「单聊」(note)`);
    expect(p.findings).toContain(`[progress] 小王在改接口（事项 ${item.id}「退款接口周五联调」）`);
    expect(p.context).toContain("群「退款改造群」");
    expect(p.context).toContain("- 小林（ou_lin）");
  });

  it("gives a fast look that answers in the chat only what is shared", async () => {
    const msgs = [{ id: "om_1", text: "退款接口我来改", sender: "小王", at: new Date().toISOString() }];
    const base = { source: "rule" as const, userId: OWNER, chat: { id: "oc_refund", name: "退款改造群", kind: "group" as const }, messages: msgs, brief: "", probes: [], to: "dm" as const };
    const own = await lookContext(app, { ...base, direct: false }, msgs, "proj");
    expect(own).toContain("人物卡");
    const posting = await lookContext(app, { ...base, direct: true }, msgs, "proj");
    expect(posting).toContain("角色：项目 A 后端，负责退款接口");
    expect(posting).not.toMatch(/人物卡|转岗|在推的线/);
  });
});
