import { testLarkConfig } from "../../helpers.ts";
import { expect, it, vi } from "vitest";
import { getRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { coldContext } from "../../../src/kernel/agent/session/sessions.ts";
import { getThread } from "../../../src/kernel/agent/session/threads.ts";
import { one, run } from "../../../src/core/db.ts";
import { queueMention } from "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { replyToAsker, type MentionInfo } from "../../../src/loops/mentions/mentions.ts";
import { decideMentionReply, draftMentionReply } from "../../../src/loops/mentions/mention-reply.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { mentionChannel } from "../../../src/loops/mentions/channel.ts";
import { noteAsk, noteDraft, noteHandling, wrongDrafts } from "../../../src/loops/mentions/reply-learn.ts";
import { replyRest } from "../../../src/loops/mentions/reply-ladder.ts";
import { forgetChatBots } from "../../../src/adapters/channels/lark/identity/forward-group.ts";
import type { MentionFixture } from "./mention-fixture.ts";

export function registerReplyCases(fixture: MentionFixture) {
  const { app, decision, useDecision, cli, bot, sent, msg, store, group, handlingOf, notifiedBy, handling } = fixture;

  it("answering the asker: off refuses; in a group the bot replies in the topic, brought in when missing; audited", async () => {
    testLarkConfig(app).enabled = true;
    await expect(replyToAsker(app, await handling({ reply: "off" }), "好的")).rejects.toThrow(/没有打开/);
    bot.inChat = false;
    forgetChatBots("oc_team");
    const id = await handling({ reply: "auto" });
    expect(await replyToAsker(app, id, "周四可以上线。")).toContain("已回复对方");
    expect(cli.some((a) => a.includes("chat.members"))).toBe(true);
    expect(sent[0]).toMatchObject({ to: `reply:${((await getRun(app, id)).input.mention as MentionInfo).lastMessageId}`, inThread: true });
    expect(sent[0].content).toContain("周四可以上线");
    expect((await getRun(app, id)).output.mentionReply).toMatchObject({ via: "group", by: "auto" });
    expect(await one(app.db, "select 1 from audit_events where action = 'lark.mention-reply' and json_extract(detail, '$.runId') = ?", id)).toBeTruthy();
    await expect(replyToAsker(app, id, "再说一次")).rejects.toThrow(/已经回复过/);
    // The bot is there now: no invitation.
    cli.length = 0;
    await replyToAsker(app, await handling({ reply: "auto" }), "好的");
    expect(cli.some((a) => a.includes("chat.members"))).toBe(false);
  });

  it("a private chat: a group of the owner, them and the bot (made once), or the owner's own signed reply", async () => {
    testLarkConfig(app).enabled = true;
    const p2p = { chatId: "oc_p2p2", chatKind: "p2p" as const, chatName: "小王", reply: "auto" as const };
    app.config.mentions.reply.lark.p2pVia = "group";
    await replyToAsker(app, await handling(p2p), "我看一下");
    await replyToAsker(app, await handling(p2p), "看完了");
    expect(cli.filter((a) => a.includes("+chat-create"))).toHaveLength(1);
    expect(sent.every((s) => s.to.startsWith("oc_made"))).toBe(true);
    // The reply is kept in the new group's conversation: someone carrying on there (a fresh session) sees it.
    await vi.waitFor(async () => expect(await one(app.db, "select 1 from messages m join conversations c on c.id = m.conversation_id where c.external_id like 'oc_made%' and m.role = 'assistant' and m.text like '%看完了%'")).toBeTruthy());
    const conv = (await one<{ id: string }>(app.db, "select m.conversation_id id from messages m join conversations c on c.id = m.conversation_id where c.external_id like 'oc_made%' and m.text like '%看完了%'"))!.id;
    expect(await coldContext(app, await getThread(app, conv), undefined, [], false, "owner")).toContain("看完了");
    app.config.mentions.reply.lark.p2pVia = "signed";
    const id = await handling(p2p);
    await replyToAsker(app, id, "下午给你结论");
    const send = cli.find((a) => a.includes("+messages-send"))!;
    expect(send).toEqual(expect.arrayContaining(["--as", "user", "--chat-id", "oc_p2p2"]));
    expect(send[send.indexOf("--markdown") + 1]).toContain(testLarkConfig(app).commands.signature);
    expect((await getRun(app, id)).output.mentionReply).toMatchObject({ via: "signed" });
    app.config.mentions.reply.lark.p2pVia = "group";
  });

  it("draft: held until the handling ends, then one card with the reminder; sent edited, or dropped", async () => {
    testLarkConfig(app).enabled = true;
    await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_owner') on conflict(key) do update set value = excluded.value");
    bot.inChat = true;
    forgetChatBots("oc_team");
    const id = await handling({ reply: "draft" });
    // Nothing goes out while the handling runs: no draft card ahead of the reminder.
    expect(await replyToAsker(app, id, "周四可以上线。")).toContain("附在给本人的提醒下面");
    expect(sent).toHaveLength(0);
    expect((await getRun(app, id)).output.mentionReply).toEqual({ pending: "周四可以上线。" });
    // Drafted again: the later one stands.
    await replyToAsker(app, id, "周四下午可以上线。");
    expect((await getRun(app, id)).output.mentionReply).toEqual({ pending: "周四下午可以上线。" });
    // The reminder's card carries it (the Feishu sink): one card, reminder on top, the draft under it.
    const m = (await getRun(app, id)).input.mention as MentionInfo;
    const r = await draftMentionReply(app, id, m, "周四下午可以上线。", { title: "小王问上线时间：周四可以", markdown: "查了排期，周四下午能上。" }, { chatId: "oc_owner" });
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toContain("小王问上线时间：周四可以");
    expect(sent[0].content).toContain("拟好的回复");
    const inter = (await one<{ id: string; payload: string }>(app.db, "select id, payload from card_interactions where id = ?", r.id))!;
    const decided = await decideMentionReply(app, JSON.parse(inter.payload), true, "周四下午三点可以上线。", "本人");
    expect(sent[1].content).toContain("周四下午三点可以上线");
    // The decided card keeps what the reminder said.
    expect(JSON.stringify(decided)).toContain("查了排期，周四下午能上。");
    expect(await one(app.db, "select 1 from audit_events where action = 'lark.mention-reply' and actor = 'owner' and json_extract(detail, '$.runId') = ?", id)).toBeTruthy();
    // On its own card (the handling told the owner itself): dropped.
    const dropped = await handling({ reply: "draft" });
    const d = await draftMentionReply(app, dropped, (await getRun(app, dropped)).input.mention as MentionInfo, "算了");
    const i2 = (await one<{ payload: string }>(app.db, "select payload from card_interactions where id = ?", d.id))!;
    const card = await decideMentionReply(app, JSON.parse(i2.payload), false, null, "本人");
    expect(JSON.stringify(card)).toContain("决定不发");
    expect(sent).toHaveLength(3);
  });

  /** A draft card for a handling that never runs, with its sample (reply-learn.ts) as a real handling leaves it. */
  const draftOnCard = async (text: string, chat: Partial<MentionInfo> = {}) => {
    const id = await handling({ reply: "draft", ...chat });
    const m = (await getRun(app, id)).input.mention as MentionInfo;
    const lark = mentionChannel("lark");
    await noteAsk(app, "owner", `ma_${id}`, lark, { chatId: m.chatId, chatName: m.chatName, chatKind: m.chatKind, topicId: null }, await lark.messages(app, "owner", m.messageIds));
    await noteHandling(app, `ma_${id}`, id, "问上线时间");
    await noteDraft(app, id, text);
    const r = await draftMentionReply(app, id, m, text, { title: "小王问上线时间：周四可以", markdown: "查了排期，周四下午能上。" }, { chatId: "oc_owner" });
    return { id, m, r, payload: JSON.parse((await one<{ payload: string }>(app.db, "select payload from card_interactions where id = ?", r.id))!.payload) };
  };
  /** The reply ladder as new: no rest, no count (reply-ladder.ts). */
  const freshLadder = async () => {
    await run(app.db, "delete from kv where key like 'reply_rest:%' or key like 'reply_streak_reset:%'");
    await run(app.db, "update reply_samples set decided_at = '2000-01-01' where decided_at is not null");
  };
  const sample = async (id: string) => (await one<{ decision: string | null; reason: string | null; note: string | null; owner_reply: string | null }>(app.db, "select decision, reason, note, owner_reply from reply_samples where handle_run = ?", id))!;

  it("draft card: 不发 says why in a dropdown with a sentence, says what it does from now on", async () => {
    testLarkConfig(app).enabled = true;
    app.config.mentions.reply.lark.group = "draft";
    await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_owner') on conflict(key) do update set value = excluded.value");
    await freshLadder();
    const a = await draftOnCard("周四可以上线。");
    // One form: the text, the dropdown of reasons and a sentence; 发送 and 不发.
    const shown = sent[sent.length - 1].content;
    for (const label of ["不用回", "我自己回", "结论不对", "内容不合适", "没有结论", "其他"]) expect(shown).toContain(label);
    expect(shown).toContain("select_static");
    expect(shown).not.toContain("drop:");
    // 不发 with 结论不对 and what was wrong, through the card callback as Feishu sends a form.
    const click = (messageId: string, action: Record<string, unknown>) => handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: messageId }, action });
    const done = await click(a.r.messageId, { tag: "button", name: "drop", value: {}, form_value: { reply: "周四可以上线。", reason: "wrong", why: "排期改到下周了" } });
    const card = JSON.stringify(done);
    expect(card).toContain("决定不发（结论不对）");
    expect(card).toContain("记下了");
    expect(card).toContain("排期改到下周了");
    expect(await sample(a.id)).toMatchObject({ decision: "dropped", reason: "wrong", note: "排期改到下周了" });
    expect(await one(app.db, "select 1 from audit_events where action = 'lark.mention-reply.drop' and json_extract(detail, '$.note') = '排期改到下周了'")).toBeTruthy();
    // Read first by the next handling of this kind of chat.
    expect(await wrongDrafts(app, "owner", { channel: "lark", chatKind: "group" })).toContain("排期改到下周了");
    // 不发 with nothing picked: 不用回, and the card says how far that is from resting drafts.
    const b = await draftOnCard("周四可以。");
    const none = JSON.stringify(await click(b.r.messageId, { tag: "button", name: "drop", value: {}, form_value: { reply: "周四可以。", reason: "", why: "" } }));
    expect(none).toContain("决定不发（不用回）");
    expect(none).toContain("再有 4 次就先停 7 天不拟");
    // The question's own 不发 form also records its choice.
    const c = await draftOnCard("周四可以上线，已经确认过排期。");
    const verbose = JSON.stringify(await click(c.r.messageId, { tag: "button", name: "submit", form_value: { f_send: "不发", f_reason: "太啰嗦" } }));
    expect(verbose).toContain("决定不发（太啰嗦）");
    expect(await sample(c.id)).toMatchObject({ decision: "dropped", reason: "verbose" });
    app.config.mentions.reply.lark.group = "off";
    await freshLadder();
  });

  it("the owner answered there themselves while the draft card waited: the card turns grey by itself, nothing to click; five in a row rest drafts, 还是继续拟 undoes it", async () => {
    testLarkConfig(app).enabled = true;
    app.config.mentions.reply.lark.group = "draft";
    await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_owner') on conflict(key) do update set value = excluded.value");
    await freshLadder();
    const ownerWrites = async (text: string) => {
      // Strictly after the message it answers, and before the next one asked.
      await new Promise((r) => setTimeout(r, 5));
      const mine = msg(text, { sender: { id: "ou_owner", name: "勒", sender_type: "user" }, mentions: [] });
      await store([mine]);
      await queueMention(app, group, [mine], "ou_owner");
    };
    let last: Awaited<ReturnType<typeof draftOnCard>> | null = null;
    for (let i = 1; i <= 5; i++) {
      last = await draftOnCard(`第 ${i} 次：周四可以上线。`);
      const before = sent.length;
      await ownerWrites(`周四吧 ${i}`);
      await vi.waitFor(async () => expect((await one<{ status: string }>(app.db, "select status from card_interactions where id = ?", last!.r.id))!.status).toBe("done"));
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(before));
      await vi.waitFor(async () => expect(await one(app.db, "select status, json_extract(context,'$.lapsed') reason from asks where id=(select json_extract(payload,'$.askId') from card_interactions where id=?)", last!.r.id))
        .toEqual({ status: "cancelled", reason: "本人在那里自己回了" }));
      const patched = sent[sent.length - 1];
      expect(patched.to).toBe(`patch:${last.r.messageId}`);
      expect(patched.content).toContain("你已经自己回了");
      expect(patched.content).toContain(`周四吧 ${i}`);
      expect(patched.content).toContain("拟好的回复没有发");
      expect(await sample(last.id)).toMatchObject({ decision: "dropped", reason: "self", owner_reply: `周四吧 ${i}` });
      if (i < 5) expect(patched.content).not.toContain("还是继续拟");
      await new Promise((r) => setTimeout(r, 5));
    }
    // The fifth in a row: drafts rest for group chats, said once on that card with a way back.
    expect(sent[sent.length - 1].content).toContain("还是继续拟");
    expect(await replyRest(app, "owner", "lark", "group")).toBeTruthy();
    const undo = (await one<{ message_id: string }>(app.db, "select message_id from card_interactions where (select json_extract(context,'$.handler') from asks where id=json_extract(card_interactions.payload,'$.askId')) = 'mention-reply-rest' and status = 'open' and run_id = ?", last!.id))!;
    const back = JSON.stringify(await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: undo.message_id }, action: { tag: "button", value: { action: "keep-drafting" } } }));
    expect(back).toContain("照常拟回复");
    expect(back).not.toContain("keep-drafting");
    expect(await replyRest(app, "owner", "lark", "group")).toBeNull();
    expect(await one(app.db, "select 1 from audit_events where action = 'mention-reply.rest-end'")).toBeTruthy();
    app.config.mentions.reply.lark.group = "off";
    await freshLadder();
  });

  it("the owner answered there before the handling ended: no draft card, what it found waits for the day's summary", async () => {
    testLarkConfig(app).enabled = true;
    bot.inChat = true;
    forgetChatBots("oc_team");
    useDecision(true);
    decision.action = "handle";
    decision.progress = 0.1;
    app.config.mentions.reply.lark.group = "draft";
    await freshLadder();
    app.config.agents.default = "handle-reply";
    // The owner answers in the topic after the triage looked (an answer before it is skipWhen.replied's, off here).
    const skip = app.config.mentions.skipWhen;
    app.config.mentions.skipWhen = { ...skip, replied: false };
    const m = msg("@勒 退款口径定了吗？", { thread_id: "omt_self1" });
    await store([m, msg("按行算", { sender: { id: "ou_owner", name: "勒", sender_type: "user" }, mentions: [], thread_id: "omt_self1", create_time: String(Date.now() + 1000) })]);
    const looked = await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id);
    app.config.mentions.skipWhen = skip;
    const h = await handlingOf(looked.id);
    await waitForRun(app, h.id);
    expect((await getRun(app, h.id)).output.mentionReply).toMatchObject({ dropped: "按未发货的行算，已发货的不退。", why: "本人已经自己回了" });
    const n = (await notifiedBy(h.id))!;
    expect(JSON.parse(n.context).replyDraft).toBeUndefined();
    expect(JSON.parse(n.context).urgency).toMatch(/later|silent/);
    expect(await one(app.db, "select 1 from card_interactions c join asks a on a.id=json_extract(c.payload,'$.askId') where c.purpose='ask' and json_extract(a.context,'$.handler')='mention-reply' and c.run_id=?", h.id)).toBeUndefined();
    expect(await sample(h.id)).toMatchObject({ decision: "preempted", owner_reply: "按行算" });
    app.config.mentions.reply.lark.group = "off";
    await freshLadder();
    app.config.agents.default = "handle";
  }, 90000);

  it("a drafted reply rides on the reminder; staying quiet drops it", async () => {
    testLarkConfig(app).enabled = true;
    bot.inChat = true;
    forgetChatBots("oc_team");
    useDecision(true);
    decision.action = "handle";
    decision.progress = 0.1;
    app.config.mentions.reply.lark.group = "draft";
    app.config.agents.default = "handle-reply";
    const m = msg("@勒 退款口径定了吗？", { thread_id: "omt_d1" });
    await store([m]);
    const h = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id)).id);
    await waitForRun(app, h.id);
    expect((await getRun(app, h.id)).output.mentionReply).toEqual({ pending: "按未发货的行算，已发货的不退。" });
    expect(JSON.parse((await notifiedBy(h.id))!.context).replyDraft).toBe("按未发货的行算，已发货的不退。");
    // No card of the handling's own: the reminder (the channel's sink) is the one message.
    expect(await one(app.db, "select 1 from card_interactions c join asks a on a.id=json_extract(c.payload,'$.askId') where c.purpose='ask' and json_extract(a.context,'$.handler')='mention-reply' and c.run_id=?", h.id)).toBeUndefined();
    app.config.agents.default = "handle-reply-quiet";
    const m2 = msg("@勒 退款口径？", { thread_id: "omt_d2" });
    await store([m2]);
    const h2 = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m2], "ou_owner"))!.id)).id);
    await waitForRun(app, h2.id);
    expect((await getRun(app, h2.id)).output.mentionReply).toMatchObject({ dropped: "按未发货的行算。" });
    expect(await notifiedBy(h2.id)).toBeUndefined();
    expect(await one(app.db, "select 1 from card_interactions c join asks a on a.id=json_extract(c.payload,'$.askId') where c.purpose='ask' and json_extract(a.context,'$.handler')='mention-reply' and c.run_id=?", h2.id)).toBeUndefined();
    app.config.mentions.reply.lark.group = "off";
    app.config.agents.default = "handle";
  }, 90000);

  it("帮你回复 first: an answer is the reminder with the reply drafted under it; what it cannot answer goes on to the handling; nothing to say, nothing", async () => {
    useDecision(false);
    app.config.mentions.firstLook = true;
    app.config.mentions.reply.lark.group = "auto";
    try {
      const a = msg("@本人 退款口径是什么 [answered]", { thread_id: "omt_fl1" });
      await store([a]);
      const ran = await waitForRun(app, (await queueMention(app, group, [a], "ou_owner"))!.id);
      expect(ran.output.handleRun).toBeUndefined();
      const look = await waitForRun(app, String(ran.output.lookRun));
      expect(look.status, look.error ?? "").toBe("done");
      expect(look.kind).toBe("first-look");
      expect(look.output).toMatchObject({ outcome: "answered", delivered: { to: "dm" } });
      // The look read what the triage gathered, and every space the owner can.
      expect(look.input).toMatchObject({ source: "mention", spaces: null, mention: { lastMessageId: a.message_id, reply: "draft" } });
      // Even with replies on auto, its answer is only a draft under the reminder.
      const told = (await notifiedBy(look.id))!;
      expect(told.title).toBe("小王 在「项目 A 讨论群」找你：问退款口径");
      expect(JSON.parse(told.context).replyDraft).toBe("快速结论 answered");
      expect(await one(app.db, "select handle_run from reply_samples where id = ?", ran.id)).toMatchObject({ handle_run: look.id });
      expect(await one(app.db, "select decision from handled_messages where channel = 'handled:mention' and message_id = ?", a.message_id)).toMatchObject({ decision: "drafted" });

      const b = msg("@本人 接口一直报 500，帮忙查下", { thread_id: "omt_fl2" });
      await store([b]);
      const ran2 = await waitForRun(app, (await queueMention(app, group, [b], "ou_owner"))!.id);
      const look2 = await waitForRun(app, String(ran2.output.lookRun));
      expect(look2.output).toMatchObject({ outcome: "escalate", delivered: { to: "none" } });
      expect(await notifiedBy(look2.id)).toBeUndefined();
      const h = await getRun(app, String((look2.output.deep as { runId: string }).runId));
      expect((await getRun(app, ran2.id)).output.handleRun).toBe(h.id);
      expect(h.kind).toBe("agent");
      expect(String(h.input.task)).toContain("# 帮你回复已经看过的");
      expect(String(h.input.task)).toContain("还要查：查日志");
      // The handling runs as it did without the look (replies as the settings allow: auto here).
      expect((h.input.mention as MentionInfo).reply).toBe("auto");
      await waitForRun(app, h.id);

      const c = msg("@本人 好的收到 [quiet]", { thread_id: "omt_fl3" });
      await store([c]);
      const ran3 = await waitForRun(app, (await queueMention(app, group, [c], "ou_owner"))!.id);
      const look3 = await waitForRun(app, String(ran3.output.lookRun));
      expect(look3.output).toMatchObject({ outcome: "quiet", delivered: { to: "none" } });
      expect(await notifiedBy(look3.id)).toBeUndefined();
      expect((await getRun(app, ran3.id)).output.handleRun).toBeUndefined();
    } finally {
      app.config.mentions.firstLook = false;
      app.config.mentions.reply.lark.group = "off";
    }
  }, 120000);

  it("a handling replies through the tool; auto without the triage's go-ahead becomes a draft", async () => {
    testLarkConfig(app).enabled = true;
    bot.inChat = true;
    forgetChatBots("oc_team");
    useDecision(true);
    decision.action = "handle";
    app.config.mentions.reply.lark.group = "auto";
    app.config.agents.default = "handle-reply";
    decision.progress = 0.9;
    const m = msg("@勒 退款按什么口径？", { thread_id: "omt_r" });
    await store([m]);
    const h = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id)).id);
    expect((h.input.mention as MentionInfo).reply).toBe("auto");
    await waitForRun(app, h.id);
    expect((await getRun(app, h.id)).output.mentionReply).toMatchObject({ via: "group", by: "auto" });
    expect((await notifiedBy(h.id))!.body).toContain("已替你回复对方");
    decision.progress = 0.1;
    const m2 = msg("@勒 能给我开权限吗？", { thread_id: "omt_r2" });
    await store([m2]);
    const h2 = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m2], "ou_owner"))!.id)).id);
    expect((h2.input.mention as MentionInfo).reply).toBe("draft");
    await waitForRun(app, h2.id);
    app.config.mentions.reply.lark.group = "off";
    app.config.agents.default = "handle";
  }, 90000);
}
