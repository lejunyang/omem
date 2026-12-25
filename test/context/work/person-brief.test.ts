import { describe, expect, it } from "vitest";
import { ownerContextParts } from "../../../src/loops/chat/owner-now.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { peopleInChat } from "../../../src/context/work/work-state.ts";
import { sharedFactLines } from "../../../src/context/work/work-state-job.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER } from "../../../src/core/users.ts";
import { personBrief } from "../../../src/context/sources/run-context.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

/** Who the person at hand is: the owner's card for the owner's runs, the shared profile (as far as the reader may see) for anyone else's. */
describe("the person at hand", async () => {
  const app = await testApp();
  await createSpace(app, { id: "proj", name: "项目 A" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "proj", "lin", "reader");
  const chat = await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_refund", title: "退款改造群", text: "[2026-12-01 10:00] 小王: 退款接口我来改\n[2026-12-01 10:01] 小王: 周五前给文档" });
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms) values('om_1','oc_refund',?,1,'ou_wang','user','小王','x',?)", chat.id, Date.now());
  await run(app.db, "insert into lark_people(email,name,cli_open_id,updated_at) values('wang@example.com','小王','ou_wang',?)", new Date().toISOString());
  const secret = await upsertSource(app, { spaceId: "proj", kind: "note", uri: "note:secret", title: "单聊", text: "小王在准备转岗" });
  await setVisibility(app, secret.id, "restricted");
  const owner: ToolContext = { app, runId: null, spaceId: "proj", spaces: null, tools: null, actor: "agent", userId: OWNER, role: "work-state" };
  for (const args of [
    { subject: "person:ou_wang", aspect: "role", text: "项目 A 后端，负责退款接口", refs: [`src:${chat.id}#L1-L1`] },
    { subject: "person:ou_wang", aspect: "works_on", text: "在写退款接口文档", refs: [`src:${chat.id}#L2-L2`] },
    { subject: "person:ou_wang", aspect: "works_on", text: "在准备转岗", refs: [`src:${secret.id}#L1-L1`] },
  ]) expect((await callTool(owner, "update_profile", args)).isError).toBe(false);
  await writePage(app, "personal", "people/小王-wang", { meta: { title: "小王", kind: "person", summary: "项目 A 后端，常找本人确认退款字段" }, body: "## 负责什么\n\n项目 A 后端，负责退款接口。" }, { actor: "user" });

  it("gives the owner's runs the card and what the card does not say yet", async () => {
    const line = await personBrief(app, { id: "ou_wang", name: "小王" }, { userId: OWNER });
    expect(line).toContain("项目 A 后端，常找本人确认退款字段（人物卡 personal:people/小王-wang）");
    expect(line).toContain("卡片之外，整理记下的：");
    expect(line).toContain("在做：在写退款接口文档");
    // On the card already: not said twice.
    expect(line).not.toContain("角色：");
    expect((await ownerContextParts(app, { person: { id: "ou_wang", name: "小王" } }))["对方的人物卡"]).toBe(line);
  });

  it("gives a member's run and a guest's only the shared facts they may see, never the card", async () => {
    const member = await personBrief(app, { id: "ou_wang", name: "小王" }, { userId: "lin" });
    expect(member).toContain("角色：项目 A 后端，负责退款接口");
    expect(member).toContain("在做：在写退款接口文档");
    expect(member).not.toContain("人物卡");
    expect(member).not.toContain("转岗");
    const parts = await ownerContextParts(app, { person: { id: "ou_wang" }, reader: { userId: "lin" } });
    expect(parts).not.toHaveProperty("对方的人物卡");
    expect(parts["对方的画像"]).toBe(member);
    // A guest's run (the owner's id, a guest's spaces): only facts citing those spaces.
    expect(await personBrief(app, { id: "ou_wang" }, { userId: OWNER, guest: true, scope: ["proj"] })).not.toContain("人物卡");
    expect(await personBrief(app, { id: "ou_wang" }, { userId: OWNER, guest: true, scope: ["personal"] })).toBe("");
    expect(await peopleInChat(app, "oc_refund", 5, (who) => personBrief(app, who, { userId: "lin" }))).toEqual([`- 小王：${member}`]);
  });

  it("gives work-state the shared facts for the card", async () => {
    const lines = await sharedFactLines(app, "ou_wang");
    expect(lines).toHaveLength(3);
    expect(lines.join("\n")).toMatch(/pf\w+ \[role\] 项目 A 后端，负责退款接口 src:/);
  });
});
