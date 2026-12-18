import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { addMessage, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { watchedNote } from "../../../src/kernel/agent/session/sessions.ts";
import { watchChat } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { contextsOfChat } from "../../../src/loops/intake/listen.ts";
import { directExperience, recordCase, watchExperience } from "../../../src/loops/intake/watch-trial.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { demoLessonsDir, playbookPath, playbookOf } from "../../../src/loops/intake/listen-cases.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";

const apps: App[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) { app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});

async function setup() {
  const app = testApp(); apps.push(app);
  saveAgentSpec(app, { name: "helper", description: "帮忙", prompt: "回答接口进度。" }, "user");
  await watchChat(app, "oc_team", { spec: "helper", on: "all", reply: "draft" });
  const c = contextsOfChat(app, "oc_team")[0];
  recordCase(app, c, { chatId: "oc_team", chatName: "项目群", runId: null, asker: "小王", ask: "接口什么时候能联调", decision: "quiet", reason: "本人自己回" });
  recordCase(app, c, { chatId: "oc_team", chatName: "项目群", runId: null, asker: "小李", ask: "周会改到周四吗", decision: "quiet", reason: "不用回" });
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
    addMessage(app, c.conversationId!, "user", text, null, { speaker: "小王", chatId: "oc_team" });
    const note = await watchedNote(app, { id: c.conversationId!, userId: "owner" } as never, threadMessages(app, c.conversationId!));
    expect(note).toContain(batch.cases);
  });

  it("同一路径在两个空间分别保存：只读当前关注的经验和演示，目标不可读时不回退", async () => {
    const { app, c } = await setup();
    const space = c.spaceId ?? "personal";
    createSpace(app, { id: "parallel", name: "另一个空间" });
    for (const [spaceId, marker] of [[space, "本组"], ["parallel", "别组"]]) {
      upsertSource(app, { spaceId, kind: "work", uri: `work/${playbookPath(c)}`, title: "经验", text: marker + "经验" });
      upsertSource(app, { spaceId, kind: "work", uri: `work/${demoLessonsDir(c)}/例.md`, title: "例", text: marker + "做法" });
    }
    const direct = await directExperience(app, { chatId: "oc_team", text: "接口联调", userId: "owner", guest: false });
    expect(direct!.text).toContain("本组经验");
    expect(direct!.text).toContain("本组做法");
    expect(direct!.text).not.toContain("别组");
    expect(playbookOf(app, c, 4000, { readable: ["parallel"] })).toBe("");
  });

  it("没有关注的群不受影响；访客不带", async () => {
    const { app } = await setup();
    expect(await directExperience(app, { chatId: "oc_other", text: "接口什么时候能联调", userId: "owner", guest: false })).toBeNull();
    expect(await directExperience(app, { chatId: "oc_team", text: "接口什么时候能联调", userId: "owner", guest: true })).toBeNull();
  });

  it("成员只拿得到自己能读的空间里的关注", async () => {
    const { app } = await setup();
    createSpace(app, { id: "other", name: "别的项目" });
    const member = createUser(app, { name: "示例成员" });
    expect(await directExperience(app, { chatId: "oc_team", text: "接口什么时候能联调", userId: member.id, guest: false })).toBeNull();
  });
});
