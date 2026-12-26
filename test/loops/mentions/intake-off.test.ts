import { afterEach, expect, it } from "vitest";
import { testApp, testHome } from "../../helpers.ts";
import { one } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { moduleEnabled } from "../../../src/kernel/modules/switch.ts";
import { getContext, saveContext } from "../../../src/loops/intake/listen.ts";
import { problemsOf, trackProblem } from "../../../src/loops/intake/listen-problems.ts";
import { mentionChannel } from "../../../src/loops/mentions/channel.ts";
import { recentHandling, startHandling } from "../../../src/loops/mentions/handling.ts";
import { decideMentionReply } from "../../../src/loops/mentions/mention-reply.ts";
import { noteAsk, noteDecision, noteHandling, replyHabits, replyStats } from "../../../src/loops/mentions/reply-learn.ts";
import { triageMaterial } from "../../../src/loops/mentions/triage.ts";

const off = { modules: { disabled: ["intake"] } };
const message = { id: "om_question", sender: "小王", senderId: "ou_wang", text: "何时验收？", topicId: "omt_a", atMs: Date.now(), quoted: null, sourceId: null, ref: null };
const input = { chatId: "oc_a", chatName: "项目 A", chatKind: "group" as const, topicId: message.topicId, spaceId: "personal", messages: [message], messageIds: [message.id] };
const triage = { action: "handle" as const, what: "核对验收时间", handler: "assistant", urgency: "normal" as const, canProgress: false, reason: "核对", by: "设置" as const };

afterEach(() => { syncModules({}); });

it("关闭关注后，有人找你继续处理原先由群关注回复的消息", async () => {
  const app = await testApp();
  try {
    const channel = mentionChannel("lark");
    await saveContext(app, { userId: "owner", kind: "place", name: input.chatName, chats: [input.chatId], knobs: { reply: "draft" } });
    expect(await channel.takenElsewhere(app, "owner", input.chatId, message)).toBe(true);
    syncModules(off);
    expect(await channel.takenElsewhere(app, "owner", input.chatId, message)).toBe(false);
  } finally { app.db.close(); }
});

it("只关关注启动，仍按需建默认关注、记录和查询回复样本，分诊和接手跳过案例", async () => {
  const app = await testApp(await testHome(off));
  try {
    expect(moduleEnabled("intake")).toBe(false);
    expect(moduleEnabled("mentions")).toBe(true);
    const channel = mentionChannel("lark");
    expect(await getContext(app, "listen_default")).toBeNull();
    await noteAsk(app, "owner", "m_old", channel, input, [message]);
    expect(await getContext(app, "listen_default")).toMatchObject({ kind: "default", userId: "owner" });
    expect(await one(app.db, "select context_id from reply_samples where id = ?", "m_old")).toEqual({ context_id: "listen_default" });
    await noteHandling(app, "m_old", "h_old", "");
    await noteDecision(app, "h_old", "edited", "周五下午验收", null);
    expect(await replyStats(app, "owner")).toMatchObject({ samples: 1, edited: 1 });
    expect(await replyHabits(app, "owner", { askerId: message.senderId, chatId: input.chatId, text: message.text })).toContain("周五下午验收");

    const from = await createRun(app, { kind: "mention", userId: "owner", spaceId: input.spaceId, title: "分诊" });
    const material = await triageMaterial(app, "owner", channel, input, from.id);
    expect(material.相近的案例).toBeUndefined();
    expect(material.本人以往回不回).toBeUndefined();
    expect((await startHandling(app, channel, from, input, [message], triage, null, material)).input.task).not.toContain("周五下午验收");
  } finally { await app.events.emit("close"); app.db.close(); }
});

it("关掉关注后，同一话题的新消息仍接续未结问题，本人决定不发草稿时结案", async () => {
  const app = await testApp();
  try {
    const channel = mentionChannel("lark");
    const from = await createRun(app, { kind: "mention", userId: "owner", spaceId: input.spaceId, title: "分诊" });
    const first = await startHandling(app, channel, from, input, [message], triage, null);
    await trackProblem(app, first.id, { title: "项目 A 验收", state: "waiting", awaiting: "小林确认日期", done_when: "验收时间已定" });
    syncModules(off);
    // 换一个发言人，只有这条未结问题能接回原处理。
    const next = { ...message, id: "om_next", sender: "小林", senderId: "ou_lin", text: "周五可以" };
    expect(await recentHandling(app, "owner", { ...input, topicId: "omt_b" }, [next.senderId])).toBeNull();
    expect((await recentHandling(app, "owner", input, [next.senderId]))?.id).toBe(first.id);
    const follow = await startHandling(app, channel, from, { ...input, messageIds: [next.id] }, [next], triage, first.id);
    // What to look things up by: his words, not the instructions around them.
    expect([first.input.problem, follow.input.problem]).toEqual([message.text, "周五可以"]);
    expect(follow.input.task).toContain("## 你上次记下的这个问题\n\n- 【在等】项目 A 验收（话题 omt_a）");
    expect(follow.input.task).toContain("  在等：小林确认日期");
    await decideMentionReply(app, { runId: first.id, text: "等确认" }, false, null, "本人");
    expect(await problemsOf(app, "listen_default")).toMatchObject([{ state: "closed", conclusion: "本人没有发这条回复，不再跟" }]);
  } finally { await app.events.emit("close"); app.db.close(); }
});
