import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { runSpaceLimit } from "../../../src/kernel/identity/run-subjects.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { mentionChannel } from "../../../src/loops/mentions/channel.ts";
import { triageMaterial } from "../../../src/loops/mentions/triage.ts";
import { recordCase } from "../../../src/loops/intake/watch-trial.ts";
import { saveContext, defaultContext } from "../../../src/loops/intake/listen.ts";
import { playbookPath } from "../../../src/loops/intake/listen-cases.ts";
import { startHandling } from "../../../src/loops/mentions/handling.ts";

it("同一群的两个成员可以在自己的空间留下不同的案例，群 ID 不能当全实例的读取授权", async () => {
  const app = await testApp();
  try {
    const chatId = "oc_shared_cases", spaceId = "shared-cases", chatName = "示例公共群";
    await createSpace(app, { id: spaceId, name: chatName });
    for (const [i, name] of ["甲", "乙"].entries()) {
      const member = await createUser(app, { name });
      await addMember(app, spaceId, member.id, "reader");
      const c = await saveContext(app, { id: "ctx_member_" + i, userId: member.id, kind: "place", name: name + "的关注", chats: [chatId], spaceId: personalSpaceId(member.id) });
      await recordCase(app, c, { asker: name, ask: "仅" + name + "私人样本", draft: "仅" + name + "个人草稿", decision: "quiet", reason: "成员自己的反馈", chatId, chatName, runId: null });
    }
    const book = await defaultContext(app);
    await upsertSource(app, { kind: "work", uri: "work/" + playbookPath(book), spaceId: "personal", title: "本人的经验", text: "有单独权限的主经验" });
    const m = { id: "om_case", senderId: "ou_a", sender: "甲", text: "私人样本", atMs: Date.now(), topicId: null, quoted: null, sourceId: null, ref: null };
    const input = { chatId, chatName, spaceId, chatKind: "group" as const, topicId: null, messages: [m], messageIds: [m.id] };
    const channel = mentionChannel("lark");
    expect(app.config.members.ownerSeesPersonal).toBe(true);
    const unrestricted = await triageMaterial(app, "owner", channel, input);
    expect(unrestricted.相近的案例).toContain("仅甲私人样本");
    expect(unrestricted.相近的案例).toContain("仅乙私人样本");
    app.config.members.ownerSeesPersonal = false;
    const limited = await triageMaterial(app, "owner", channel, input);
    expect(JSON.stringify(limited)).not.toMatch(/仅[甲乙](私人样本|个人草稿)/);
    expect(limited.有人找你的经验).toBe("有单独权限的主经验");
    app.config.members.ownerSeesPersonal = true;
    const from = await createRun(app, { kind: "mention", title: "受限分诊", userId: "owner", spaceId, input: { spaces: [spaceId] } });
    const onlyShared = await triageMaterial(app, "owner", channel, input, from.id);
    expect(onlyShared.相近的案例).toBeUndefined();
    expect(onlyShared.有人找你的经验).toBeUndefined();
    const t = { action: "handle" as const, what: "核对", handler: "assistant", urgency: "normal" as const, canProgress: false, reason: "查看", by: "设置" as const };
    const handled = await startHandling(app, channel, from, input, [m], t, null, { ...unrestricted, 其他: "可保留的材料" });
    expect(handled.input.task).not.toMatch(/仅[甲乙](私人样本|个人草稿)|有单独权限的主经验/);
    expect(handled.input.task).toContain("可保留的材料");
    expect(await runSpaceLimit(app, handled.id)).toEqual([spaceId]);
    expect(handled.input.assistantScope).toMatchObject({ spaces: [spaceId], readScope: [spaceId] });
    // 自定义处理档案也不能通过切换身份或延续旧任务来放宽同一范围。
    const named = await startHandling(app, channel, from, input, [m], { ...t, handler: "自定义" }, null);
    expect(await runSpaceLimit(app, named.id)).toEqual([spaceId]);
    expect(named.input.assistantScope).toMatchObject({ spaces: [spaceId], readScope: [spaceId] });
  } finally { await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});
