import { describe, expect, it } from "vitest";
import "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { one as getOne, run } from "../../../src/core/db.ts";
import { mentionChannel, type MentionMessage } from "../../../src/loops/mentions/channel.ts";
import { DROP_REASONS, habitLine, noteAsk, noteDecision, noteDraft, noteHandling, noteOwnerAnswered, ownerAnswered, replyHabits, replyStats, settleSamples, typicalReplyLength, wrongDrafts } from "../../../src/loops/mentions/reply-learn.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

const HOUR = 3600_000;
const one = (app: Awaited<ReturnType<typeof testApp>>, handleRun: string) => getOne<Record<string, unknown>>(app.db, "select * from reply_samples where handle_run = ?", handleRun);
const msg = (id: string, sender: string, senderId: string, text: string, atMs: number): MentionMessage => ({ id, sender, senderId, atMs, text, topicId: null, quoted: null, sourceId: null, ref: null });
const chat = (id: string, name: string, kind: "p2p" | "group") => ({ chatId: id, chatName: name, chatKind: kind, topicId: null });
/** The owner's own message in a chat, as capture stores it. */
async function ownerSays(app: Awaited<ReturnType<typeof testApp>>, chatId: string, id: string, text: string, atMs: number, parent: string | null = null) {
  await run(app.db, "insert into lark_messages(message_id, chat_id, parent_id, sender_id, sender_name, sender_kind, msg_type, content, create_ms) values(?,?,?,?,?,?,?,?,?)", id, chatId, parent, "ou_me", "本人", "owner", "text", text, atMs);
}

describe("learning how the owner answers people who look for them", () => {
  it("keeps what became of each draft and what the owner wrote themselves, and shows the nearest to the handler", async () => {
    const app = await testApp();
    const lark = mentionChannel("lark");
    const t0 = Date.now() - 30 * HOUR;

    // 小王, private chat: a draft the owner refused as too wordy, then answered in a few words.
    await noteAsk(app, "owner", "m1", lark, chat("oc_wang", "小王", "p2p"), [msg("om_1", "小王", "ou_wang", "退款口径是按发货行算还是整单？", t0)]);
    await noteHandling(app, "m1", "h1", "问退款口径");
    await noteDraft(app, "h1", "你好小王，关于你问的退款口径问题，我查了一下相关文档和历史记录，目前的规则是按已发货行计算，未发货的部分直接取消。如果还有其他问题可以随时找我。");
    await noteDecision(app, "h1", "dropped", null, "verbose");
    await ownerSays(app, "oc_wang", "om_r1", "按发货行", t0 + 600_000);

    // 小李 in a group: nothing drafted, the owner never answered.
    await noteAsk(app, "owner", "m2", lark, chat("oc_group", "项目 A 群", "group"), [msg("om_2", "小李", "ou_li", "@本人 周会改到周四了", t0)]);
    // 小王 again: a draft sent after the owner shortened it.
    await noteAsk(app, "owner", "m3", lark, chat("oc_wang", "小王", "p2p"), [msg("om_3", "小王", "ou_wang", "灰度什么时候开始？", t0 + HOUR)]);
    await noteHandling(app, "m3", "h3", "问灰度时间");
    await noteDraft(app, "h3", "灰度计划在 12 月 8 日开始，先放 5% 流量观察三天。");
    await noteDecision(app, "h3", "edited", "12-08 开始，先 5%", null);

    await settleSamples(app);
    const stats = await replyStats(app, "owner");
    expect(stats).toMatchObject({ samples: 3, drafts: 2, edited: 1, dropped: 1, ownReplies: 1, noReply: 1, reasons: { verbose: 1 } });

    // For the triage: this person, this group.
    expect(await habitLine(app, "owner", { askerId: "ou_wang", askerName: "小王", chatId: "oc_wang", chatKind: "p2p" })).toMatch(/小王 近 60 天找过本人 2 次：本人自己回了 1 次.*发了 1 次、没发 1 次/);
    expect(await habitLine(app, "owner", { askerId: "ou_li", askerName: "小李", chatId: "oc_group", chatKind: "group" })).toMatch(/这个群里近 60 天找过本人 1 次：本人自己回了 0 次，没回 1 次/);

    // For the handler: the same person's cases first, with what the owner said instead.
    const habits = await replyHabits(app, "owner", { askerId: "ou_wang", chatId: "oc_wang" });
    expect(habits).toContain("照发 0、改后发 1、没发 1（太啰嗦 1）");
    expect(habits).toMatch(/本人没发（太啰嗦），本人自己回：「按发货行」/);
    expect(habits).toMatch(/本人改成「12-08 开始，先 5%」才发/);
    expect(habits).toMatch(/小李（项目 A 群）.*本人没回/);
    // Too few of the owner's own replies to say how long they usually are.
    expect(await typicalReplyLength(app, "owner")).toBe(0);
  });

  it("why a draft was not sent: six reasons that do not overlap, the owner's sentence with it; what the owner answered first; 结论不对 read first", async () => {
    const app = await testApp();
    const lark = mentionChannel("lark");
    const t0 = Date.now() - 3 * HOUR;
    expect(Object.values(DROP_REASONS)).toEqual(["不用回", "我自己回", "结论不对", "内容不合适", "没有结论", "其他"]);
    await noteAsk(app, "owner", "m1", lark, chat("oc_group", "项目 A 群", "group"), [msg("om_1", "小王", "ou_wang", "@本人 退款口径是按行还是整单？", t0)]);
    await noteHandling(app, "m1", "h1", "问退款口径");
    await noteDraft(app, "h1", "按整单退。");
    await noteDecision(app, "h1", "dropped", null, "wrong", "  上周已经改成按行了  ");
    // A reason it does not know is not kept; the sentence is.
    await noteAsk(app, "owner", "m2", lark, chat("oc_group", "项目 A 群", "group"), [msg("om_2", "小王", "ou_wang", "@本人 灰度呢？", t0 + 60_000)]);
    await noteHandling(app, "m2", "h2", "问灰度");
    await noteDraft(app, "h2", "灰度 12-08 开始。");
    await noteDecision(app, "h2", "dropped", null, "made-up", "随便");
    expect(await one(app, "h1")).toMatchObject({ reason: "wrong", note: "上周已经改成按行了" });
    expect(await one(app, "h2")).toMatchObject({ reason: null, note: "随便" });
    // 结论不对 for this kind of chat: with what the owner wrote, read first by the next handling.
    await ownerSays(app, "oc_group", "om_r1", "按行", t0 + 120_000);
    await settleSamples(app);
    const wrong = await wrongDrafts(app, "owner", { channel: "lark", chatKind: "group" });
    expect(wrong).toContain("本人说结论不对：「上周已经改成按行了」");
    expect(await wrongDrafts(app, "owner", { channel: "lark", chatKind: "p2p" })).toBe("");
    // The owner answered before the draft reached them: what they wrote, from the chat itself.
    await noteAsk(app, "owner", "m3", lark, chat("oc_wang", "小王", "p2p"), [msg("om_3", "小王", "ou_wang", "在吗", t0 + HOUR)]);
    await noteHandling(app, "m3", "h3", "");
    await noteDraft(app, "h3", "在，什么事？");
    const m3 = { channel: "lark", chatId: "oc_wang", chatKind: "p2p" as const, topicId: null, messageIds: ["om_3"] };
    await run(app.db, "insert into lark_messages(message_id, chat_id, sender_id, sender_name, sender_kind, msg_type, content, create_ms) values(?,?,?,?,?,?,?,?)", "om_3", "oc_wang", "ou_wang", "小王", "user", "text", "在吗", t0 + HOUR);
    expect(await ownerAnswered(app, "owner", m3)).toBeNull();
    await ownerSays(app, "oc_wang", "om_r3", "在", t0 + HOUR + 60_000);
    const said = (await ownerAnswered(app, "owner", m3))!;
    expect(said.text).toBe("在");
    await noteOwnerAnswered(app, "h3", said, true);
    expect(await one(app, "h3")).toMatchObject({ decision: "preempted", reason: null, owner_reply: "在" });
    expect(await replyStats(app, "owner")).toMatchObject({ preempted: 1 });
    expect(await replyHabits(app, "owner", { askerId: "ou_wang", chatId: "oc_wang" })).toContain("你还在拟「在，什么事？」时本人自己回：「在」");
  });

  it("does not take what omem sent for the owner as the owner's own words, and waits a day before saying they did not reply", async () => {
    const app = await testApp();
    const lark = mentionChannel("lark");
    const now = Date.now();
    await noteAsk(app, "owner", "m1", lark, chat("oc_wang", "小王", "p2p"), [msg("om_1", "小王", "ou_wang", "在吗", now - HOUR)]);
    await noteHandling(app, "m1", "h1", "");
    await noteDraft(app, "h1", "在，什么事？");
    await noteDecision(app, "h1", "sent", "在，什么事？", null);
    // The sent draft shows up in the chat as the owner's message, with the signature.
    await ownerSays(app, "oc_wang", "om_s", `在，什么事？\n\n${testLarkConfig(app).commands.signature}`, now - HOUR + 60_000);
    await noteAsk(app, "owner", "m2", lark, chat("oc_zhang", "小张", "p2p"), [msg("om_2", "小张", "ou_zhang", "收到请回复", now - HOUR)]);
    await settleSamples(app);
    expect(await replyStats(app, "owner")).toMatchObject({ samples: 2, sent: 1, ownReplies: 0, noReply: 0 });
    // Still inside the day: not yet “did not reply”.
    expect(await replyHabits(app, "owner", { askerId: "ou_zhang", chatId: "oc_zhang" })).not.toContain("本人没回");
  });
});
