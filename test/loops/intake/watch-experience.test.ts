import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { addMessage, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { watchedNote } from "../../../src/kernel/agent/session/sessions.ts";
import { watchChat } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { contextsOfChat, saveContext } from "../../../src/loops/intake/listen.ts";
import { directExperience, recordCase, watchExperience } from "../../../src/loops/intake/watch-trial.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { demoLessonsDir, playbookPath, playbookOf, readablePlaybookRow } from "../../../src/loops/intake/listen-cases.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { run } from "../../../src/core/db.ts";
import { can } from "../../../src/kernel/identity/permissions.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});

async function setup() {
  const app = await testApp(); apps.push(app);
  saveAgentSpec(app, { name: "helper", description: "帮忙", prompt: "回答接口进度。" }, "user");
  await watchChat(app, "oc_team", { spec: "helper", on: "all", reply: "draft" });
  const c = (await contextsOfChat(app, "oc_team"))[0];
  await recordCase(app, c, { chatId: "oc_team", chatName: "项目群", runId: null, asker: "小王", ask: "接口什么时候能联调", decision: "quiet", reason: "本人自己回" });
  await recordCase(app, c, { chatId: "oc_team", chatName: "项目群", runId: null, asker: "小李", ask: "周会改到周四吗", decision: "quiet", reason: "不用回" });
  return { app, c };
}

describe("关注里学到的经验也给直接 @ 机器人的那一轮", () => {
  it("同一个群：盯群的批次和直接 @ 拿到同一组案例和经验", async () => {
    const { app, c } = await setup();
    const text = "接口什么时候能联调";
    const batch = await watchExperience(app, c, { text, chatId: "oc_team" });
    const direct = await directExperience(app, { chatId: "oc_team", text, userId: "owner", guest: false });
    expect(direct).not.toBeNull();
    expect(direct!.picked).toMatchObject({ context: c.id, cases: batch.picked.cases, playbook: batch.picked.playbook, lessons: batch.picked.lessons });
    expect(batch.picked.cases.length).toBe(2);
    expect(direct!.text).toContain("相近的案例");
    expect(direct!.text).toContain(batch.cases);
    // The batch itself shows the same cases.
    await addMessage(app, c.conversationId!, "user", text, null, { speaker: "小王", chatId: "oc_team" });
    const note = await watchedNote(app, { id: c.conversationId!, userId: "owner" } as never, await threadMessages(app, c.conversationId!));
    expect(note).toContain(batch.cases);
  });

  it("同一路径在两个空间分别保存：只读当前关注的经验和演示，目标不可读时不回退", async () => {
    const { app, c } = await setup();
    const space = c.spaceId ?? "personal";
    await createSpace(app, { id: "parallel", name: "另一个空间" });
    for (const [spaceId, marker] of [[space, "本组"], ["parallel", "别组"]]) {
      await upsertSource(app, { spaceId, kind: "work", uri: `work/${playbookPath(c)}`, title: "经验", text: marker + "经验" });
      await upsertSource(app, { spaceId, kind: "work", uri: `work/${demoLessonsDir(c)}/例.md`, title: "例", text: marker + "做法" });
    }
    const direct = await directExperience(app, { chatId: "oc_team", text: "接口联调", userId: "owner", guest: false });
    expect(direct!.text).toContain("本组经验");
    expect(direct!.text).toContain("本组做法");
    expect(direct!.text).not.toContain("别组");
    expect(await playbookOf(app, c, 4000, { readable: ["parallel"] })).toBe("");
  });

  it("访问同一共享空间不代表能读所有经验。只给被授权的实际成员正文、演示和详情材料 ID", async () => {
    const { app } = await setup();
    const space = "ops";
    await createSpace(app, { id: space, name: "示例共享空间" });
    const a = await createUser(app, { name: "甲" }), b = await createUser(app, { name: "乙" });
    for (const member of [a, b]) await addMember(app, space, member.id, "reader");
    const c = await saveContext(app, { userId: "owner", kind: "place", name: "例行", chats: ["oc_shared"], spaceId: space });
    for (const [path, marker] of [[playbookPath(c), "主经验"], [demoLessonsDir(c) + "/A.md", "演示正文"]]) {
      const src = await upsertSource(app, { spaceId: space, kind: "work", uri: "work/" + path, title: "演示标题", text: marker });
      await setVisibility(app, src.id, "restricted", [b.id]);
    }
    expect(await readablePlaybookRow(app, c, a.id, [space])).toBeUndefined();
    expect((await readablePlaybookRow(app, c, b.id, [space]))?.id).toBeTruthy();
    const noFiles = await createUser(app, { name: "只见空间" });
    await addMember(app, space, noFiles.id, "reader");
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'sources.view','space',?,'deny',current_timestamp,'owner')", noFiles.id, space);
    expect(await can(app, noFiles.id, "space.read", space)).toBe(true);
    expect(await can(app, noFiles.id, "sources.view", space)).toBe(false);
    expect(await readablePlaybookRow(app, c, noFiles.id, [space])).toBeUndefined();
    const direct = (userId: string) => directExperience(app, { chatId: "oc_shared", text: "问题", userId, guest: false });
    expect(await direct(a.id)).toBeNull();
    const allowed = await direct(b.id);
    expect(allowed!.text).toContain("主经验");
    expect(allowed!.text).toContain("演示正文");
  });

  it("没有关注的群不受影响；访客不带", async () => {
    const { app } = await setup();
    expect(await directExperience(app, { chatId: "oc_other", text: "接口什么时候能联调", userId: "owner", guest: false })).toBeNull();
    expect(await directExperience(app, { chatId: "oc_team", text: "接口什么时候能联调", userId: "owner", guest: true })).toBeNull();
  });

  it("成员只拿得到自己能读的空间里的关注", async () => {
    const { app } = await setup();
    await createSpace(app, { id: "other", name: "别的项目" });
    const member = await createUser(app, { name: "示例成员" });
    expect(await directExperience(app, { chatId: "oc_team", text: "接口什么时候能联调", userId: member.id, guest: false })).toBeNull();
  });
});
