import { rested, testLarkConfig } from "../../../helpers.ts";
import { at, joined, confirmAt30, setup } from "./meeting-fixture.ts";
import { describe, expect, it, vi } from "vitest";
import { handleCardAction } from "../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { botInvitedToMeeting, groupMeetingStarted, meetingEnded, ownerJoinedMeeting, resetMeetingsForTests, setMeetingConsumerForTests, tickMeetings } from "../../../../src/adapters/channels/lark/lark-meetings.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { addNotificationSink, listNotifications, notify, releaseLater } from "../../../../src/kernel/asks/notify.ts";
import { evaluate, eventReader } from "../../../../src/loops/rules/conditions.ts";
import { listFirings, saveRule, getRule } from "../../../../src/loops/rules/store.ts";
import { testRule } from "../../../../src/loops/rules/engine.ts";
import { meetingConfirmation } from "../../../../src/loops/rules/listen/meeting.ts";
import type { Condition, RuleEvent } from "../../../../src/loops/rules/types.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";

describe("meeting rule conditions", () => {
  it("reads the meeting's title, number and participants; counts compare as numbers", async () => {
    const e: RuleEvent = { key: "meeting:m1", kind: "meeting", at: "", meeting: { id: "m1", no: "123456789", title: "方案评审", participants: ["我", "小王", "小李"] }, via: "test" };
    expect(await evaluate({ all: [{ field: "meeting.title", op: "contains", value: "评审" }, { field: "meeting.participantCount", op: "gte", value: "3" }] }, eventReader(e))).toBe(true);
    expect(await evaluate({ field: "meeting.participantCount", op: "lte", value: "2" }, eventReader(e))).toBe(false);
    expect(await evaluate({ field: "meeting.participants", op: "contains", value: "小王" }, eventReader(e))).toBe(true);
    expect(await evaluate({ not: { field: "meeting.participants", op: "in", value: ["小张"] } }, eventReader(e))).toBe(true);
    // A message has no meeting: meeting fields never match it.
    expect(await evaluate({ field: "meeting.participantCount", op: "gte", value: "0" }, eventReader({ key: "x", kind: "message", at: "", via: "test" }))).toBe(false);
  });

  it("checks what a meeting rule may use when it is saved", async () => {
    const { app } = await setup();
    const meeting = { event: "meeting" as const };
    await expect(() => saveRule(app, { name: "a", description: "a", trigger: meeting, conditions: { field: "chat.name", op: "contains", value: "x" }, judge: "code", actions: [{ type: "notify" }] })).rejects.toThrow(/只能用会议的字段/);
    await expect(() => saveRule(app, { name: "b", description: "b", conditions: { field: "chat.name", op: "contains", value: "x" }, judge: "code", actions: [{ type: "meeting-bot" }] })).rejects.toThrow(/只用于/);
    await expect(() => saveRule(app, { name: "c", description: "c", trigger: meeting, conditions: null, judge: "code", actions: [{ type: "invite-bot" }] })).rejects.toThrow(/会议规则没有群和消息/);
    await expect(() => saveRule(app, { name: "d", description: "d", trigger: meeting, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["nope"] }] })).rejects.toThrow(/没有这些飞书机器人/);
    // Every meeting, no conditions: allowed (the card asks first).
    expect((await saveRule(app, { name: "e", description: "每场会议都问我", trigger: meeting, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"] }] })).actions[0]).toMatchObject({ type: "meeting-bot", confirm: true, record: true });
    for (const confirm of [{ field: "chat.name", op: "contains", value: "群" }, { all: [] }, { not: { any: [] } }]) {
      await expect(() => saveRule(app, { name: "f", description: "错误确认条件", trigger: meeting, actions: [{ type: "meeting-bot", confirm: confirm as Condition }] })).rejects.toThrow(/确认条件/);
    }
  });

  it("模块关闭时保留规则里的机器人 id，重新启用后恢复目录校验", async () => {
    const { app } = await setup();
    testLarkConfig(app).bots = [{ id: "project", appId: "cli_project", agent: "assistant", enabled: true }];
    const saved = await saveRule(app, { name: "项目会议", description: "项目会议", trigger: { event: "meeting" }, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["project"] }] });
    try {
      syncModules({ modules: { disabled: ["lark"] } });
      const updated = await saveRule(app, { ...saved, description: "模块关闭期间仍保留", temporary: undefined });
      expect(updated.actions[0]).toMatchObject({ type: "meeting-bot", bots: ["project"] });
      expect((await getRule(app, saved.id)).actions[0]).toMatchObject({ type: "meeting-bot", bots: ["project"] });
      syncModules({ modules: { disabled: [] } });
      expect((await saveRule(app, { ...updated, description: "重新启用后仍有效", temporary: undefined })).actions[0]).toMatchObject({ type: "meeting-bot", bots: ["project"] });
      testLarkConfig(app).bots = [];
      await expect(() => saveRule(app, { ...updated, description: "目录已经移除", temporary: undefined })).rejects.toThrow(/没有这些飞书机器人/);
    } finally {
      syncModules({ modules: { disabled: [] } });
    }
  });
});

describe("meetings the owner joins", () => {
  it.each([29, 30, 31])("uses a single rule to ask at 30 participants or more (%i people), with the same preview", async (count) => {
    const { app, calls, cards } = await setup();
    const rule = await saveRule(app, { name: "按人数确认", description: "入会时 30 人及以上先问，否则直接拉机器人", enabled: true, trigger: { event: "meeting" }, actions: [{ type: "meeting-bot", confirm: confirmAt30, record: false }] });
    expect((await getRule(app, rule.id)).actions[0]).toMatchObject({ confirm: confirmAt30 });
    const people: [string, string][] = Array.from({ length: count }, (_, i) => [`ou_${i}`, `参会人${i + 1}`]);
    setLarkCliForTests(async () => ({ ok: true, data: { events: [joined("people", people)] } }));
    await ownerJoinedMeeting(app, { id: "sized", no: "123456789", topic: "方案评审" });
    const shouldAsk = count >= 30;
    expect(cards).toHaveLength(shouldAsk ? 1 : 0);
    expect(calls.filter(c => c.url.endsWith("/bots/join"))).toHaveLength(shouldAsk ? 0 : 1);
    const stored = (await one<{ plan: string }>(app.db, "select plan from lark_meetings where meeting_id = 'sized'"))!;
    expect(JSON.parse(stored.plan)).toMatchObject({ confirm: shouldAsk, confirmationReason: expect.stringContaining(shouldAsk ? "先发卡片" : "直接拉") });
    expect((await listFirings(app, rule.id))[0].results[0].detail).toContain(shouldAsk ? "满足确认条件" : "不满足确认条件");
    const preview = await testRule(app, "owner", rule);
    expect(preview.matches).toHaveLength(1);
    expect(preview.matches[0]).toMatchObject({ sender: `在会 ${count} 人`, action: expect.stringContaining(shouldAsk ? "先发卡片" : "直接拉") });
    // Trying the rule never sends a card or joins a meeting.
    expect(cards).toHaveLength(shouldAsk ? 1 : 0);
    if (shouldAsk) {
      // Editing the rule and updating people later do not change this card's stored decision.
      await saveRule(app, { ...rule, temporary: undefined, actions: [{ type: "meeting-bot", confirm: false }] });
      await run(app.db, "update lark_meetings set participants = '[]' where meeting_id = 'sized'");
      await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_card1" }, action: { value: { action: "approve" } } });
      expect(calls.filter(c => c.url.endsWith("/bots/join"))).toHaveLength(1);
      expect(JSON.parse((await one<{ plan: string }>(app.db, "select plan from lark_meetings where meeting_id = 'sized'"))!.plan).confirm).toBe(true);
    }
  });

  it.each(["failed", "empty"])("asks when participant data is %s, without treating it as zero", async (mode) => {
    const { app, calls, cards } = await setup();
    const rule = await saveRule(app, { name: "按人数确认", description: "30 人及以上先问", enabled: true, trigger: { event: "meeting" }, actions: [{ type: "meeting-bot", confirm: confirmAt30 }] });
    setLarkCliForTests(async () => {
      if (mode === "failed") throw new Error("无法读取参会人");
      return { ok: true, data: { events: [] } };
    });
    await ownerJoinedMeeting(app, { id: "unknown", no: "123456789", topic: "方案评审" });
    expect(calls).toEqual([]);
    expect(cards).toHaveLength(1);
    expect(JSON.stringify(cards[0])).toContain("在会人数未知");
    const preview = await testRule(app, "owner", rule);
    expect(preview.matches[0]).toMatchObject({ sender: "在会人数未知", action: expect.stringContaining("在会人数未知，先发卡片") });
    const e: RuleEvent = { key: "u", kind: "meeting", at: "", via: "test", meeting: { id: "unknown", title: "评审", participants: [], participantCount: null } };
    expect(await evaluate({ field: "meeting.participantCount", op: "lte", value: "29" }, eventReader(e))).toBe(false);
    expect((await meetingConfirmation({ bots: ["main"], confirm: { not: confirmAt30 } }, e)).confirm).toBe(true);
    expect((await meetingConfirmation({ bots: [], confirm: confirmAt30 }, e)).confirm).toBe(false);
    expect((await meetingConfirmation({ bots: ["main"], confirm: false }, e)).confirm).toBe(false);
    // An explicitly known zero remains different from an unknown count.
    expect((await meetingConfirmation({ bots: ["main"], confirm: confirmAt30 }, { ...e, meeting: { ...e.meeting!, participantCount: 0 } })).confirm).toBe(false);
  });

  it("uses nested meeting conditions for confirmation", async () => {
    const e: RuleEvent = { key: "c", kind: "meeting", at: "", via: "test", meeting: { id: "m", title: "方案评审", participants: ["小王"], participantCount: 29 } };
    const confirm: Condition = { any: [confirmAt30, { all: [{ field: "meeting.title", op: "contains", value: "评审" }, { not: { field: "meeting.participants", op: "contains", value: "小李" } }] }] };
    expect((await meetingConfirmation({ bots: ["main"], confirm }, e)).confirm).toBe(true);
    expect((await meetingConfirmation({ bots: ["main"], confirm }, { ...e, meeting: { ...e.meeting!, title: "周会" } })).confirm).toBe(false);
  });

  it("brings the bot in, keeps the record (latest transcript wins), listens, and leaves with the owner", async () => {
    const { app, calls, botEvents } = await setup();
    const rule = await saveRule(app, {
      name: "评审会",
      description: "我加入评审会时把机器人拉进去，记录并旁听",
      enabled: true,
      trigger: { event: "meeting" },
      conditions: { all: [{ field: "meeting.title", op: "contains", value: "评审" }, { field: "meeting.participantCount", op: "gte", value: "3" }] },
      judge: "code",
      actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: true, spec: "assistant" }],
    });
    // A meeting that does not match is remembered, nothing else.
    await ownerJoinedMeeting(app, { id: "m0", no: "111111111", topic: "周会" });
    expect(calls).toEqual([]);

    await ownerJoinedMeeting(app, { id: "m1", no: "123456789", topic: "方案评审" });
    expect(calls[0]).toMatchObject({ method: "POST", url: "/open-apis/vc/v1/bots/join", data: { join_type: 1, join_identify: { meeting_no: "123456789" } } });
    expect((await one<{ status: string }>(app.db, "select status from lark_meetings where meeting_id = 'm1'"))?.status).toBe("listening");
    expect((await listFirings(app, rule.id))[0].results[0]).toMatchObject({ action: "meeting-bot", ok: true });
    // The same meeting again (polling and the event stream both saw it): once.
    await ownerJoinedMeeting(app, { id: "m1", no: "123456789", topic: "方案评审" });
    expect(calls.filter((c) => c.url.endsWith("/bots/join"))).toHaveLength(1);

    // Read as the bot that is in the meeting.
    setMeetingConsumerForTests(() => ({ stop() {} }));
    botEvents.push([
      { event_id: "e1", activity_event_type: "transcript_received", event_time: at(1), transcript_received_items: [{ sentence_id: "s1", text: "我们下周上", speaker: { id: "ou_a", name: "小王" }, start_time: at(1) }] },
      { event_id: "e2", activity_event_type: "chat_received", event_time: at(2), chat_received_items: [{ message_id: "c1", content: "接口文档我晚点发", sender: { id: "ou_b", name: "小李" }, message_type: 1 }] },
    ]);
    await tickMeetings(app);
    expect(calls.at(-1)).toMatchObject({ method: "GET", url: "/open-apis/vc/v1/bots/events", params: { meeting_id: "m1" } });
    const src = await one<{ text: string; kind: string }>(app.db, "select text, kind from sources where uri = 'lark:meeting:m1'");
    expect(src?.kind).toBe("meeting");
    expect(src?.text).toContain("小王：我们下周上");
    expect(src?.text).toContain("小李（会中聊天）：接口文档我晚点发");
    const window = await all<{ input: string }>(app.db, "select input from runs where lane = 'meeting:m1'");
    expect(window).toHaveLength(1);
    expect(JSON.parse(window[0].input)).toMatchObject({ spec: "assistant", meeting: { id: "m1" }, rule: { id: rule.id } });
    expect(JSON.parse(window[0].input).task).toContain("我们下周上");
    // Nothing reaches the owner during the meeting: no notify; what concerns them is the window's answer.
    expect(JSON.parse(window[0].input)).toMatchObject({ denyTools: ["notify"], meetingWindow: true });
    await run(app.db, "update runs set status = 'done', output = json_set(coalesce(output, '{}'), '$.answer', ?) where lane = 'meeting:m1'", "小李说接口文档晚点发，本人等着联调：建议会后催一下小李。");
    // A window with nothing for the owner said so with stay_quiet: what it wrote stays out of the summary.
    await run(app.db, "insert into runs(id,kind,space_id,status,title,input,output,lane,created_at) values('r_quiet_window','agent','personal','done','旁听',?,?,'meeting:m1',?)", JSON.stringify({ meetingWindow: true }), JSON.stringify({ answer: "这一段都在排期，和本人无关。", stayQuiet: "这一段没有和本人有关的事" }), new Date().toISOString());
    // The owner's private chat with the bot: the summary goes there, with buttons for next steps.
    await run(app.db, "insert into kv(key, value) values('lark_owner_chat', 'oc_dm') on conflict(key) do update set value = excluded.value");
    const dm = await createThread(app, { channel: "lark", spaceId: "personal", userId: "owner", key: "oc_dm" });

    // The sentence is revised as it is recognised: the latest text replaces it, in place.
    resetMeetingsForTests();
    botEvents.push([{ event_id: "e3", activity_event_type: "transcript_received", event_time: at(1), transcript_received_items: [{ sentence_id: "s1", text: "我们下周上线", speaker: { id: "ou_a", name: "小王" } }] }]);
    await tickMeetings(app);
    expect(await all(app.db, "select key from lark_meeting_lines where meeting_id = 'm1' and kind = 'transcript'")).toHaveLength(1);
    expect((await one<{ text: string }>(app.db, "select text from lark_meeting_lines where meeting_id = 'm1' and key = 't:s1'"))?.text).toBe("我们下周上线");

    // The owner leaves: the bot leaves too, the record is final, the agent writes a short summary for the owner.
    resetMeetingsForTests();
    const held = await notify(app, { userId: "owner", title: "另一项工作已查完", urgency: "later" });
    botEvents.push([{ event_id: "e4", activity_event_type: "participant_left", event_time: at(5), participant_left_items: [{ participant: { id: "ou_owner", name: "我" } }] }]);
    await tickMeetings(app);
    expect(calls.at(-1)).toMatchObject({ method: "POST", url: "/open-apis/vc/v1/bots/leave", data: { meeting_id: "m1" } });
    expect(await one<{ status: string; error: string }>(app.db, "select status, error from lark_meetings where meeting_id = 'm1'")).toMatchObject({ status: "ended", error: "owner-left" });
    expect((await listNotifications(app, "owner")).find((n) => n.id === held.id)?.held).toBeUndefined();
    const last = JSON.parse((await all<{ input: string }>(app.db, "select input from runs where lane = 'meeting:m1' order by rowid")).at(-1)!.input);
    expect(last.meeting).toBeUndefined();
    expect(last.task).toContain("# 会议结束");
    // Nothing forced: no todo for the owner and nothing worth keeping ends the run quietly.
    expect(last.task).toContain("stay_quiet");
    expect(last.task).toContain("小李说接口文档晚点发");
    expect(last.task).not.toContain("这一段都在排期");
    expect(last.task).toContain("suggest_next");
    expect(last.threadId).toBe(dm.id);
  });

  it("counts who the calendar event invited (groups by members, no rooms or declines) and leaves bots out of who is there", async () => {
    const { app, calls, cards } = await setup();
    const lark: string[][] = [];
    setLarkCliForTests(async (args) => {
      lark.push(args);
      if (args[1] === "+meeting-events") return { ok: true, data: { events: [joined("e0", [["ou_owner", "我"], ["ou_a", "小王"]]), { event_id: "e1", event_type: "participant_joined", event_time: at(1), payload: { participant_joined_items: [{ participant: { id: "ou_bot", user_name: "小助理", user_type: 10 } }] } }] } };
      if (args[1] === "+agenda") return { ok: true, data: [{ event_id: "ev_other", vchat: { meeting_url: "https://vc.example.com/j/1234567890" } }, { event_id: "ev1", vchat: { meeting_url: "https://vc.example.com/j/123456789" } }] };
      if (args[0] === "api" && args[2].endsWith("/calendars/primary")) return { code: 0, data: { calendars: [{ calendar: { calendar_id: "cal_me" } }] } };
      if (args[0] === "api" && args[2].endsWith("/chat_members")) return { code: 0, data: { items: [{ open_id: "ou_a" }, { open_id: "ou_c" }, { open_id: "ou_d", rsvp_status: "decline" }], has_more: false } };
      if (args[0] === "api" && args[2].endsWith("/attendees")) return { code: 0, data: { items: [{ type: "user", user_id: "ou_owner" }, { type: "user", user_id: "ou_a" }, { type: "user", user_id: "ou_b", rsvp_status: "decline" }, { type: "chat", attendee_id: "att_chat", chat_id: "oc_team" }, { type: "resource", attendee_id: "room1" }], has_more: false } };
      return { ok: true, data: {} };
    });
    await saveRule(app, { name: "会邀多就问", description: "会邀 3 人及以上先问，否则直接拉", enabled: true, trigger: { event: "meeting" }, actions: [{ type: "meeting-bot", confirm: { field: "meeting.invitedCount", op: "gte", value: "3" }, record: false }] });
    await ownerJoinedMeeting(app, { id: "big", no: "123456789", topic: "方案评审" });
    const row = (await one<{ invited: number; participants: string }>(app.db, "select invited, participants from lark_meetings where meeting_id = 'big'"))!;
    // 我、小王 and the group's 小丙 (小王 once, 小丁 declined); 小乙 declined, the room is not a person.
    expect(row.invited).toBe(3);
    expect(lark.find((a) => a[0] === "api" && a[2].endsWith("/attendees"))?.[2]).toBe("/open-apis/calendar/v4/calendars/cal_me/events/ev1/attendees");
    expect(cards).toHaveLength(1);
    expect(JSON.stringify(cards[0])).toContain("在会 2 · 会邀 3");
    expect(calls.filter((c) => c.url.endsWith("/bots/join"))).toHaveLength(0);
    // The captured calendar is used before asking Feishu for today's agenda.
    await run(app.db, "insert into sources(id, space_id, kind, uri, title, text, hash, captured_at, updated_at) values('s_cal','personal','event','lark:calendar:ev2','日程','- 会议链接：https://vc.example.com/j/987654321','h','2026-10-28','2026-10-28')");
    lark.length = 0;
    await ownerJoinedMeeting(app, { id: "small", no: "987654321", topic: "周会" });
    expect(lark.some((a) => a[1] === "+agenda")).toBe(false);
    expect(lark.find((a) => a[0] === "api" && a[2].endsWith("/attendees"))?.[2]).toContain("/events/ev2/attendees");
    // A meeting with no calendar event: unknown, so the rule asks.
    setLarkCliForTests(async (args) => (args[1] === "+agenda" ? { ok: true, data: [] } : { ok: true, data: { events: [] } }));
    await ownerJoinedMeeting(app, { id: "adhoc", no: "555555555", topic: "临时会" });
    expect((await one<{ invited: number | null }>(app.db, "select invited from lark_meetings where meeting_id = 'adhoc'"))!.invited).toBeNull();
    expect(cards).toHaveLength(3);
    expect(JSON.stringify(cards[2])).toContain("会邀人数未知");
  });

  it("joins when the owner invites a bot from the meeting, and asks when someone else does", async () => {
    const { app, calls, cards } = await setup();
    expect(await botInvitedToMeeting(app, "main", { meeting: { id: "m9", meeting_no: "999999999", topic: "临时讨论" }, inviter: { id: { open_id: "ou_owner", union_id: "on_owner", user_id: "u1" }, user_name: "我" } })).toContain("已把 小助理 拉进会议");
    expect(calls[0]).toMatchObject({ url: "/open-apis/vc/v1/bots/join", data: { join_identify: { meeting_no: "999999999" } } });
    const row = (await one<{ status: string; plan: string }>(app.db, "select status, plan from lark_meetings where meeting_id = 'm9'"))!;
    expect(row.status).toBe("listening");
    expect(JSON.parse(row.plan)).toMatchObject({ bots: ["main"], record: true, answer: true, confirm: false });
    // Already in: a second invitation does nothing.
    expect(await botInvitedToMeeting(app, "main", { meeting: { id: "m9", meeting_no: "999999999" }, inviter: { id: "ou_owner" } })).toContain("已经在会里");
    // Someone else's invitation is the owner's call.
    expect(await botInvitedToMeeting(app, "main", { meeting: { id: "m10", meeting_no: "101010101", topic: "外部会" }, inviter: { id: "ou_x", user_name: "小王" } })).toContain("卡片");
    expect(cards).toHaveLength(1);
    expect(JSON.stringify(cards[0])).toContain("小王在会议里邀请了小助理");
    expect(calls.filter((c) => c.url.endsWith("/bots/join"))).toHaveLength(1);
    await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_card1" }, action: { tag: "button", value: { action: "approve" } } });
    expect(calls.filter((c) => c.url.endsWith("/bots/join"))).toHaveLength(2);
  });

  it("asks the owner on a card first; joins only after a yes", async () => {
    const { app, calls, cards } = await setup();
    await saveRule(app, { name: "所有会", description: "每场会议问我要不要拉机器人", enabled: true, trigger: { event: "meeting" }, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"] }] });
    await ownerJoinedMeeting(app, { id: "m2", no: "222222222", topic: "需求对齐" });
    expect(calls).toEqual([]);
    expect(cards).toHaveLength(1);
    const card = JSON.stringify(cards[0]);
    expect(card).toContain("要把机器人拉进会议吗");
    expect(card).toContain("需求对齐");
    const click = (who: string, action: string) => handleCardAction(app, { operator: { open_id: who }, context: { open_message_id: "om_card1" }, action: { tag: "button", value: { action } } });
    expect((await click("ou_someone", "approve")).toast.type).toBe("error");
    const r = await click("ou_owner", "approve");
    expect(JSON.stringify(r.card)).toContain("已把 小助理 拉进会议");
    expect(calls[0]).toMatchObject({ url: "/open-apis/vc/v1/bots/join", data: { join_identify: { meeting_no: "222222222" } } });
  });

  it("tells the owner why a bot could not join", async () => {
    const { app } = await setup();
    setLarkClient({ request: async () => ({ code: 121003, msg: "no permission" }) }, "ou_bot", "小助理");
    await saveRule(app, { name: "直接拉", description: "直接拉", enabled: true, trigger: { event: "meeting" }, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: false }] });
    await ownerJoinedMeeting(app, { id: "m3", no: "333333333", topic: "复盘" });
    const n = (await listNotifications(app, "owner"))[0];
    expect(n?.title).toContain("没能入会");
    expect(n?.body).toContain("允许智能体加入");
  });

  it("tells each meeting a bot could not get into on its own: the owner can act in every one of them", async () => {
    const { app } = await setup();
    setLarkClient({ request: async () => ({ code: 121003, msg: "no permission" }) }, "ou_bot", "小助理");
    await saveRule(app, { name: "直接拉", description: "直接拉", enabled: true, trigger: { event: "meeting" }, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: false }] });
    await ownerJoinedMeeting(app, { id: "m31", no: "333333331", topic: "早会" });
    await ownerJoinedMeeting(app, { id: "m32", no: "333333332", topic: "复盘" });
    const list = await listNotifications(app, "owner") as { id: string; title: string; replaces?: string; readAt: string | null }[];
    expect(list.map((n) => n.title).sort()).toEqual(["会议「复盘」：机器人没能入会", "会议「早会」：机器人没能入会"]);
    for (const n of list) {
      expect(n.replaces).toBeUndefined();
      expect(n.readAt).toBeNull();
    }
  });

  it("writes no record and no summary for a meeting nothing was heard of", async () => {
    const { app } = await setup();
    setLarkClient({ request: async () => ({ code: 121005, msg: "meeting not exist" }) }, "ou_bot", "小助理");
    await saveRule(app, { name: "入会旁听", description: "入会旁听", enabled: true, trigger: { event: "meeting" }, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: true, spec: "assistant" }] });
    await ownerJoinedMeeting(app, { id: "m4", no: "444444444", topic: "临时通话" });
    expect((await listNotifications(app, "owner"))[0]?.title).toContain("没能入会");
    const { meetingEnded } = await import("../../../../src/adapters/channels/lark/lark-meetings.ts");
    await meetingEnded(app, "m4", "ended");
    expect((await one<{ status: string }>(app.db, "select status from lark_meetings where meeting_id = 'm4'"))?.status).not.toBe("listening");
    expect(await one(app.db, "select 1 from sources where uri = 'lark:meeting:m4'")).toBeUndefined();
    expect(await all(app.db, "select id from runs where lane = 'meeting:m4'")).toHaveLength(0);
  });

  it("says plainly when AI Summary is off, and brings the bot in once the owner turns it on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const { app } = await setup();
      let summaryOn = false;
      const joins: unknown[] = [];
      setLarkClient({ request: async (r: { url: string }) => {
        if (!r.url.endsWith("/bots/join")) return { code: 0, data: {} };
        joins.push(r);
        return summaryOn ? { code: 0, data: {} } : { code: 10022, msg: 'This agent cannot join because "AI Summary" is turned off. Ask the meeting host to turn it on and try again.' };
      } }, "ou_bot", "小助理");
      await saveRule(app, { name: "直接拉", description: "直接拉", enabled: true, trigger: { event: "meeting" }, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: true }] });
      await ownerJoinedMeeting(app, { id: "m9", no: "999000111", topic: "评审" });
      const first = (await listNotifications(app, "owner"))[0];
      expect(first?.body).toContain("没有打开 AI 纪要");
      expect(first?.body).toContain("自动再拉一次");
      // Still off a minute later: tried again, nothing new said.
      await vi.advanceTimersByTimeAsync(60_000);
      await rested();
      expect(joins).toHaveLength(2);
      expect(await listNotifications(app, "owner")).toHaveLength(1);
      summaryOn = true;
      await vi.advanceTimersByTimeAsync(60_000);
      await rested();
      expect(joins).toHaveLength(3);
      // The card that said it could not get in now says it is in (green), instead of a second message.
      const settled = (await listNotifications(app, "owner")).find((n) => n.title.includes("已入会")) as { replaces?: string; tone?: string } | undefined;
      expect(settled).toMatchObject({ replaces: first.id, tone: "done" });
      // The list shows a card once, in its latest state.
      expect(await listNotifications(app, "owner")).toHaveLength(1);
      // In now: no more tries.
      await vi.advanceTimersByTimeAsync(120_000);
      await rested();
      expect(joins).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("meetings started in a group", () => {
  /** The group's `video_chat` message, as the bot receives it. */
  const started = (no: string, topic = "小王的视频会议", end: string | null = null) => JSON.stringify({ topic, meet_number: no, start_time: String(Date.now() - 30_000), end_time: end });
  const group = (no: string, extra: Partial<Parameters<typeof groupMeetingStarted>[2]> = {}) => ({ chatId: "oc_team", chatName: "项目 A 群", raw: started(no), senderName: "小王", byOwner: false, ...extra });
  /** The fake bot: `list_by_no` knows (or not) the meeting's id, the join may say it too. */
  function fakeBot(o: { listed?: string; joinSays?: string; summaryOff?: boolean }) {
    const calls: any[] = [];
    const cards: any[] = [];
    setLarkClient(
      {
        request: async (r: any) => {
          calls.push(r);
          if (r.url.endsWith("/meetings/list_by_no")) return o.listed ? { code: 0, data: { meeting_briefs: [{ id: o.listed, meeting_no: r.params.meeting_no, topic: "t" }] } } : { code: 99991672, msg: "scope missing" };
          if (r.url.endsWith("/bots/join") && o.summaryOff) return { code: 10022, msg: "AI Summary is off" };
          if (r.url.endsWith("/bots/join")) return { code: 0, data: o.joinSays ? { meeting: { meeting_id: o.joinSays } } : {} };
          if (r.url.endsWith("/bots/events")) return { code: 0, data: { events: [], has_more: false } };
          return { code: 0, data: {} };
        },
        im: { message: { create: async (p: any) => (cards.push(p), { code: 0, data: { message_id: `om_card${cards.length}` } }) } },
      },
      "ou_bot",
      "小助理",
    );
    return { calls, cards, joins: () => calls.filter((c) => c.url.endsWith("/bots/join")) };
  }

  it("goes only to rules that ask for group meetings; the bot joins with the number, and the owner joining later is the same meeting", async () => {
    const { app } = await setup();
    const bot = fakeBot({ listed: "m-g1" });
    const mine = await saveRule(app, { name: "我入会", description: "我入会时拉机器人", enabled: true, trigger: { event: "meeting" }, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: false }] });
    // Only a rule about the owner's own meetings: a group's meeting is not looked at.
    expect(await groupMeetingStarted(app, "main", group("481516234"))).toBe("没有看群里会议的规则");
    expect(await one(app.db, "select 1 from lark_meetings")).toBeUndefined();
    const groups = await saveRule(app, { name: "群里开会", description: "群里有人开会就拉机器人记录", enabled: true, trigger: { event: "meeting", meetingFrom: "group" }, conditions: { field: "meeting.chat", op: "contains", value: "项目 A" }, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: true }] });
    expect(await groupMeetingStarted(app, "main", group("481516234"))).toBe("交给规则判断");
    const row = (await one<any>(app.db, "select * from lark_meetings where meeting_id = 'm-g1'"))!;
    expect(row).toMatchObject({ meeting_no: "481516234", chat_name: "项目 A 群", started_by: "小王", owner_in: 0, status: "listening", topic: "小王的视频会议" });
    expect(bot.joins()).toHaveLength(1);
    expect(bot.joins()[0]).toMatchObject({ data: { join_identify: { meeting_no: "481516234" } } });
    expect(await listFirings(app, groups.id)).toHaveLength(1);
    expect(await listFirings(app, mine.id)).toHaveLength(0);
    // The same message again: nothing new.
    expect(await groupMeetingStarted(app, "main", group("481516234"))).toBe("已经知道这场会议");
    // The owner joins it: the same row; the rule that already acted is not asked again, no second join.
    await ownerJoinedMeeting(app, { id: "m-g1", no: "481516234", topic: "小王的视频会议" });
    expect((await one<any>(app.db, "select owner_in from lark_meetings where meeting_id = 'm-g1'"))!.owner_in).toBe(1);
    expect(bot.joins()).toHaveLength(1);
    expect(await all(app.db, "select meeting_id from lark_meetings")).toHaveLength(1);
    // Trying the rules: the group rule sees it, the owner's-meetings rule (no group) does too now that the owner is in.
    expect((await testRule(app, "owner", groups)).matches[0].chat).toContain("项目 A 群");
  });

  it("轮询发现本人加入群会议后，继续重试入会并更新原来的失败通知", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const { app } = await setup();
      const state = { summaryOff: true };
      const bot = fakeBot(state);
      const no = "123123123";
      await saveRule(app, { name: "群会议", description: "直接入会", enabled: true, trigger: { event: "meeting", meetingFrom: "both" }, actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: true }] });
      await groupMeetingStarted(app, "main", group(no));
      const [first] = await listNotifications(app, "owner");
      expect(first.body).toContain("没有打开 AI 纪要");
      expect(await one(app.db, "select meeting_id from lark_meetings")).toEqual({ meeting_id: `no:${no}` });

      setMeetingConsumerForTests(() => null);
      setLarkCliForTests(async (args) => ({ data: args[1] === "+meeting-list-active" ? { meetings: [{ meeting_id: "m-real", meeting_no: no }] } : {} }));
      await tickMeetings(app);
      expect(await all(app.db, "select meeting_id, owner_in from lark_meetings")).toEqual([{ meeting_id: "m-real", owner_in: 1 }]);
      expect(bot.joins()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await rested();
      expect(bot.joins()).toHaveLength(2);
      expect(await listNotifications(app, "owner")).toHaveLength(1);

      state.summaryOff = false;
      await vi.advanceTimersByTimeAsync(60_000);
      await rested();
      expect(bot.joins()).toHaveLength(3);
      expect(await listNotifications(app, "owner")).toMatchObject([{ replaces: first.id, tone: "done", title: expect.stringContaining("已入会") }]);
      const row = await one<{ bots: string }>(app.db, "select bots from lark_meetings where meeting_id = 'm-real'");
      expect(JSON.parse(row!.bots)).toMatchObject([{ bot: "main", ok: true }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("下一场群会议复用会议号时，上一场的定时器不能替它入会", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const { app } = await setup();
      const state = { summaryOff: true };
      const bot = fakeBot(state);
      const no = "456456456";
      await saveRule(app, { name: "群会议", description: "直接入会", enabled: true, trigger: { event: "meeting", meetingFrom: "group" }, actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: false }] });
      await groupMeetingStarted(app, "main", group(no));
      await ownerJoinedMeeting(app, { id: "m-first", no });
      await meetingEnded(app, "m-first", "会议结束");
      // The next meeting starts outside the ten-minute deduplication window, before the old timer runs.
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await groupMeetingStarted(app, "main", group(no));
      await vi.advanceTimersByTimeAsync(60_000);
      await rested();
      expect(bot.joins()).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("without the id from the number: keyed by the number, asked on a card, and renamed once the bot's join says the id", async () => {
    const { app } = await setup();
    const bot = fakeBot({ joinSays: "m-real" });
    await saveRule(app, { name: "群里开会", description: "群里有人开会先问我", enabled: true, trigger: { event: "meeting", meetingFrom: "both" }, conditions: { field: "meeting.ownerIn", op: "is", value: false }, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"] }] });
    expect(await groupMeetingStarted(app, "main", group("123123123"))).toBe("交给规则判断");
    expect(await one<any>(app.db, "select meeting_id, status from lark_meetings")).toMatchObject({ meeting_id: "no:123123123", status: "asked" });
    expect(bot.cards).toHaveLength(1);
    const card = JSON.stringify(bot.cards[0]);
    expect(card).toContain("项目 A 群");
    expect(card).toContain("你不在会上");
    const r = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_card1" }, action: { tag: "button", value: { action: "approve" } } });
    expect(JSON.stringify(r.card)).toContain("已把 小助理 拉进会议");
    expect(await one<any>(app.db, "select meeting_id, status from lark_meetings")).toMatchObject({ meeting_id: "m-real", status: "listening" });
    // Events are read by the real id.
    await tickMeetings(app);
    expect(bot.calls.find((c) => c.url.endsWith("/bots/events"))?.params.meeting_id).toBe("m-real");
  });

  it("the owner joining first makes the group's message the same meeting; an ended meeting or one without a number is left alone", async () => {
    const { app } = await setup();
    const bot = fakeBot({ listed: "m-o" });
    await saveRule(app, { name: "都算", description: "群里和我入会都拉", enabled: true, trigger: { event: "meeting", meetingFrom: "both" }, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: false }] });
    await ownerJoinedMeeting(app, { id: "m-o", no: "555555555", topic: "我开的" });
    expect(await groupMeetingStarted(app, "main", group("555555555", { byOwner: true, senderName: "我" }))).toBe("已经知道这场会议");
    expect(bot.joins()).toHaveLength(1);
    expect(await groupMeetingStarted(app, "main", group("666666666", { raw: started("666666666", "x", String(Date.now())) }))).toBe("会议已经结束");
    expect(await groupMeetingStarted(app, "main", group("", { raw: "[Video call]" }))).toBe("消息里没有会议");
    expect(await groupMeetingStarted(app, "main", group("", { raw: JSON.stringify({ topic: "x" }) }))).toBe("消息里没有会议号");
  });
});

describe("held notifications after a meeting", () => {
  it.each(["会议结束", "owner-left"])("releases at %s before a set time, and keeps the next set time usable", async (why) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 15, 9, 15));
    const sent: string[] = [];
    const stop = addNotificationSink((n) => { sent.push(n.id); });
    try {
      const { app } = await setup();
      app.config.notify.laterTimes = ["09:30", "13:30"];
      // No rule/plan was needed to know the owner was in this meeting.
      await ownerJoinedMeeting(app, { id: "release", topic: "项目 A 讨论" });
      const first = await notify(app, { userId: "owner", title: "资料已查完", urgency: "later" });
      expect(sent).toEqual([]);
      await meetingEnded(app, "release", why);
      expect(sent).toEqual([first.id]);
      expect(await one(app.db, "select value from kv where key = 'notify_later_slot'")).toBeUndefined();
      const next = await notify(app, { userId: "owner", title: "另一份资料已查完", urgency: "later" });
      expect(await releaseLater(app)).toBe(0);
      vi.setSystemTime(new Date(2026, 10, 15, 9, 30));
      expect(await releaseLater(app)).toBe(1);
      expect(sent).toEqual([first.id, next.id]);
    } finally { stop(); vi.useRealTimers(); }
  });
});
