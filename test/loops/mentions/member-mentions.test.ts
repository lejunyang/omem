import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { setChatMemberListerForTests } from "../../../src/adapters/channels/lark/auth/lark-readers-sync.ts";
import { larkNotificationOutlet } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { queueMemberMention, queueMention, queueMentionedMembers } from "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { persistChatMessages, type LarkMessage } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { larkReply } from "../../../src/adapters/channels/lark/messages/mention-reply.ts";
import { busyElsewhere } from "../../../src/context/items/notice.ts";
import * as routine from "../../../src/context/items/members/member-routine.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, linkIdentity, updateUser } from "../../../src/core/users.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, getRun, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { forgetReaders } from "../../../src/kernel/identity/chat-readers.ts";
import { addIgnoreRule, listIgnoreRules } from "../../../src/kernel/asks/notify-lessons.ts";
import { handleNegativeNotification } from "../../../src/kernel/asks/notify-reactions.ts";
import * as aiGate from "../../../src/kernel/asks/notify-ai-gate.ts";
import { deferNotification, releaseLater } from "../../../src/kernel/asks/notify.ts";
import { setMemberMentions } from "../../../src/kernel/runs/mention-settings.ts";
import { mentionChannel } from "../../../src/loops/mentions/channel.ts";
import { replyToAsker } from "../../../src/loops/mentions/handling.ts";
import { afterRefusal, REST_AFTER, replyRest, replyRests } from "../../../src/loops/mentions/reply-ladder.ts";
import { noteAsk, noteDecision, noteDraft, noteHandling } from "../../../src/loops/mentions/reply-learn.ts";
import * as triageOf from "../../../src/loops/mentions/triage.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

/** 每个人自己的“有人找你”（docs/v2/loops/mentions.md）：小林和小赵都在项目 A 群里，机器人也在。 */
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const group = { id: "oc_team", name: "项目 A 讨论群", kind: "group" as const };
const LIN = "ou_lin", ZHAO = "ou_zhao", OWNER_ID = "ou_owner";

afterEach(async () => {
  vi.restoreAllMocks();
  setLarkClient(null);
  setLarkCliForTests(null);
  setChatMemberListerForTests(null);
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  Object.assign(testLarkConfig(app), { enabled: true, appId: "cli_test", ownerOpenId: OWNER_ID });
  Object.assign(app.config.mentions, { enabled: true, delayMinutes: 0 });
  app.config.mentions.members.allow = true;
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  await createSpace(app, { id: "team", name: "项目 A" });
  for (const [id, name, open] of [["lin", "小林", LIN], ["zhao", "小赵", ZHAO]]) {
    await createUser(app, { id, name });
    await linkIdentity(app, id, "lark", open, { kind: "alias", appId: "cli_test" });
  }
  const roster = [OWNER_ID, LIN, ZHAO];
  setChatMemberListerForTests(async () => ({ ids: [...roster], complete: true, via: "bot" }));
  const cli = vi.fn(async (_args: string[]): Promise<unknown> => ({ data: { messages: [] } }));
  setLarkCliForTests(cli as never);
  const sent: { to: string; content: string }[] = [];
  setLarkClient({ im: { message: {
    create: async ({ data }: any) => { sent.push({ to: data.receive_id, content: data.content }); return { code: 0, data: { message_id: `om_bot${sent.length}`, chat_id: data.receive_id } }; },
    reply: async ({ path, data }: any) => { sent.push({ to: `reply:${path.message_id}`, content: data.content }); return { code: 0, data: { message_id: `om_bot${sent.length}`, thread_id: "omt_new" } }; },
    patch: async () => ({ code: 0, data: {} }),
  } } } as never);
  // 成员有自己能用的 AI，判断的结果由用例定，处理只交一句话。
  vi.spyOn(routine, "accountProblem").mockResolvedValue(null);
  vi.spyOn(routine, "byHandRunInput").mockReturnValue({} as never);
  const triage = vi.spyOn(triageOf, "triage").mockResolvedValue({ action: "handle", handler: "assistant", what: "退款口径", urgency: "normal", canProgress: true, reason: "查材料", by: "决策模型" } as never);
  const role = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "按未发货的行算，已发货的不退。", profileId: "demo" } as never);
  /** 处理时拟一段回复（reply_to_asker），一次。 */
  const drafts = (text: string) => role.mockImplementation(async (a, o) => {
    const { runId } = o as { runId: string };
    if (!(await getRun(a, runId)).output.mentionReply) await replyToAsker(a, runId, text);
    return { text: "按未发货的行算，已发货的不退。", profileId: "demo" } as never;
  });
  let seq = 0;
  const msg = (at: string[], over: Partial<LarkMessage> = {}): LarkMessage => ({
    message_id: `om_${++seq}`, chat_id: group.id, msg_type: "text", content: "退款按订单还是按行算？", create_time: String(Date.now()),
    sender: { id: "ou_wang", name: "小王", sender_type: "user" }, mentions: at.map((id) => ({ id })), ...over,
  });
  const store = (messages: LarkMessage[]) => persistChatMessages(app, { chatId: group.id, spaceId: "team", name: group.name, messages, owner: OWNER_ID });
  /** 机器人在群里听到一条：存下，再看 @ 了谁。 */
  const heard = async (m: LarkMessage) => { await store([m]); await queueMentionedMembers(app, group, m); return m; };
  const queued = (kind: string) => all<{ id: string; user_id: string }>(app.db, "select id, user_id from runs where kind = ? and status = 'queued' order by rowid", kind);
  const handle = async (id: string) => {
    const job: Run = await getRun(app, id);
    const out = await __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
    await run(app.db, "update runs set status = 'done' where id = ?", id);
    return out as Record<string, unknown>;
  };
  /** 把排着的都跑完：先分诊，再处理。 */
  const drain = async () => {
    for (const r of await queued("mention")) await handle(r.id);
    for (const r of await queued("agent")) await handle(r.id);
  };
  const notices = async (userId: string) => (await all<{ id: string; title: string; context: string }>(app.db, "select id, title, context from notifications where user_id = ? order by rowid", userId)).map((n) => ({ id: n.id, title: n.title, ...JSON.parse(n.context) as { runId?: string; replyDraft?: string; quiet?: string } }));
  return { app, roster, cli, sent, triage, drafts, msg, store, heard, queued, handle, drain, notices };
}

it("同一条消息点了两个人：各按自己的设置得到自己的结果，没打开的人什么也收不到", async () => {
  const { app, triage, drafts, msg, heard, queued, drain, notices, handle } = await setup();
  await heard(msg([LIN, ZHAO]));
  expect(await queued("mention")).toEqual([]);

  await setMemberMentions(app, "lin", { enabled: true, guidance: "问口径的都先查" });
  await setMemberMentions(app, "zhao", { enabled: true, "perDay.triage": 0 });
  // 处理里拟一段回复：小林是草稿，小赵今天的次数是 0，只有简短提醒。
  drafts("按未发货的行算，已发货的不退。");
  await heard(msg([LIN, ZHAO]));
  expect((await queued("mention")).map((r) => r.user_id).sort()).toEqual(["lin", "zhao"]);
  await drain();
  expect(triage).toHaveBeenCalledTimes(1);
  expect(triage.mock.calls[0][1]).toBe("lin");
  expect(await notices("lin")).toMatchObject([{ replyDraft: "按未发货的行算，已发货的不退。" }]);
  expect(await notices("zhao")).toHaveLength(1);
  expect((await notices("zhao"))[0].replyDraft).toBeUndefined();
  expect(await notices("owner")).toEqual([]);

  // 小赵关掉，小林不受影响。
  await setMemberMentions(app, "zhao", { enabled: null });
  await heard(msg([ZHAO]));
  expect(await queued("mention")).toEqual([]);
  await heard(msg([LIN], { sender: { id: "ou_li", name: "小李", sender_type: "user" } }));
  expect((await queued("mention")).map((r) => r.user_id)).toEqual(["lin"]);
  // 本人关掉“允许成员使用”：已经排上的也不做。
  app.config.mentions.members.allow = false;
  expect(await handle((await queued("mention"))[0].id)).toMatchObject({ quiet: true });
  expect(await notices("lin")).toHaveLength(1);
});

it("同一条消息点了本人和成员：各处理各的，本人的设置和结果不变", async () => {
  const { app, msg, heard, queued, drain, notices } = await setup();
  await setMemberMentions(app, "lin", { enabled: true });
  const m = await heard(msg([OWNER_ID, LIN]));
  await queueMention(app, group, [m], OWNER_ID);
  expect((await queued("mention")).map((r) => r.user_id).sort()).toEqual(["lin", "owner"]);
  await drain();
  expect(await notices("lin")).toHaveLength(1);
  expect(await notices("owner")).toHaveLength(1);
  // 谁接手过这条消息的账只记本人的。
  const booked = await all<{ user_id: string }>(app.db, "select distinct r.user_id from handled_messages h join runs r on r.id = h.run_id where h.message_id = ? and h.channel != 'lark-mention:lin'", m.message_id);
  expect(booked).toEqual([{ user_id: "owner" }]);
  expect((await notices("lin"))[0].runId).not.toBe((await notices("owner"))[0].runId);
});

it("只按结构化的 @ 认人：写了名字没有点到、不在群里的都不算；自己发的、已经自己回了的不提醒", async () => {
  const { app, roster, msg, store, heard, queued, drain, notices } = await setup();
  await setMemberMentions(app, "lin", { enabled: true });
  await heard(msg([], { content: "@小林 看一下" }));
  await heard(msg([LIN], { sender: { id: LIN, name: "小林", sender_type: "user" } }));
  expect(await queued("mention")).toEqual([]);
  const asked = await heard(msg([LIN]));
  // 他那边在处理，不能算作有人会告诉本人：本人的事项提醒照发。
  const at = (await one<{ source_id: string; line: number }>(app.db, "select source_id, line from lark_message_lines where message_id = ?", asked.message_id))!;
  expect(await busyElsewhere(app, "lin", null, undefined, [`src:${at.source_id}#L${at.line}`])).toContain("有人找你");
  expect(await busyElsewhere(app, "owner", null, undefined, [`src:${at.source_id}#L${at.line}`])).toBeNull();
  await store([msg([], { content: "我来看", create_time: String(Date.now() + 1000), sender: { id: LIN, name: "小林", sender_type: "user" } })]);
  await drain();
  expect(await notices("lin")).toEqual([]);

  // 重新列过的群成员名单里没有他：不排。
  roster.splice(roster.indexOf(LIN), 1);
  await run(app.db, "delete from lark_chat_members");
  await run(app.db, "insert or replace into lark_chat_member_sync(chat_id, checked_at, ok) values(?, ?, 1)", group.id, new Date(Date.now() - 3600_000).toISOString());
  forgetReaders(app);
  await heard(msg([LIN]));
  expect(await queued("mention")).toEqual([]);
});

it("停用、离开会话或自己关掉以后，排着的分诊、处理和还没发的提醒都不再发", async () => {
  const { app, msg, heard, queued, handle, drain, notices, sent } = await setup();
  const outlet = larkNotificationOutlet(app);
  const on = () => setMemberMentions(app, "lin", { enabled: true });
  await on();
  // 分诊排着时关掉。
  await heard(msg([LIN]));
  await setMemberMentions(app, "lin", { enabled: false });
  expect(await handle((await queued("mention"))[0].id)).toMatchObject({ quiet: true });
  // 处理排着时离开了群。
  await on();
  await heard(msg([LIN]));
  await handle((await queued("mention"))[0].id);
  await run(app.db, "delete from lark_chat_members where user_id = 'lin'");
  forgetReaders(app);
  expect(await handle((await queued("agent"))[0].id)).toMatchObject({ quiet: true });
  expect(await notices("lin")).toEqual([]);

  // 已经写好、等免打扰过去的提醒：发之前账号停用了。
  await run(app.db, "delete from lark_chat_member_sync");
  await heard(msg([LIN]));
  await drain();
  const [n] = await notices("lin");
  await deferNotification(app, n.id);
  await updateUser(app, "lin", { disabled: true });
  sent.length = 0;
  await outlet.sendDeferred();
  expect(sent).toEqual([]);
  expect((await notices("lin"))[0].quiet).toContain("没有再推");
  // 当天汇总里的也一样。
  await run(app.db, "update notifications set context = json_remove(json_set(context, '$.held', 1), '$.quiet') where id = ?", n.id);
  await releaseLater(app, new Date(), { now: true });
  expect(sent).toEqual([]);
});

it("一个人的“忽略”和没发的草稿只影响他自己", async () => {
  const { app, msg, heard, drain, notices } = await setup();
  await setMemberMentions(app, "lin", { enabled: true });
  await setMemberMentions(app, "zhao", { enabled: true });
  await addIgnoreRule(app, "owner", "团建通知不用提醒", "团建");
  await heard(msg([LIN, ZHAO]));
  await drain();
  vi.spyOn(aiGate, "learnIgnoreFromNotification").mockImplementation(async (a, n) => addIgnoreRule(a, n.userId, "问退款口径的不用提醒", n.title));
  await handleNegativeNotification(app, (await notices("lin"))[0].id, "ignore");
  expect((await listIgnoreRules(app, "lin")).map((r) => r.rule)).toEqual(["问退款口径的不用提醒"]);
  expect(await listIgnoreRules(app, "zhao")).toEqual([]);
  expect((await listIgnoreRules(app, "owner")).map((r) => r.rule)).toEqual(["团建通知不用提醒"]);

  // 小林的草稿接连没用上，群里先不替他拟了；小赵和本人照常。
  const said = { id: "om_x", sender: "小王", senderId: "ou_wang", atMs: Date.now(), text: "退款？", topicId: null, quoted: null, sourceId: null, ref: null };
  for (let i = 0; i < REST_AFTER; i++) {
    await noteAsk(app, "lin", `m${i}`, mentionChannel("lark"), { chatId: group.id, chatName: group.name, chatKind: "group", topicId: null }, [said]);
    await noteHandling(app, `m${i}`, `h${i}`, "问口径");
    await noteDraft(app, `h${i}`, "按行算");
    await noteDecision(app, `h${i}`, "dropped", null, "self");
  }
  expect((await afterRefusal(app, "lin", "lark", "group")).rested).toBeTruthy();
  expect(await replyRests(app, "zhao")).toEqual({});
  expect(await replyRest(app, "owner", "lark", "group")).toBeNull();
});

it("替成员回复只由机器人以自己的身份在群里发，不用任何人的飞书身份；私聊和收回权限之后都不发", async () => {
  const { app, cli, sent, msg, heard, queued, handle, drafts } = await setup();
  await setMemberMentions(app, "lin", { enabled: true, "reply.group": "auto" });
  drafts("按未发货的行算。");
  const m = await heard(msg([LIN]));
  await handle((await queued("mention"))[0].id);
  const job = (await queued("agent"))[0].id;
  cli.mockClear();
  await handle(job);
  expect(sent.filter((s) => s.to === `reply:${m.message_id}`)).toHaveLength(1);
  // 没有经 lark-cli 写过任何东西（那条路是本人或成员的身份）。
  expect(cli.mock.calls.map(([args]) => args.join(" ")).filter((a) => /send|reply|create|chat\.members/.test(a))).toEqual([]);
  expect((await getRun(app, job)).output.mentionReply).toMatchObject({ by: "auto", chatId: group.id });

  const later = await heard(msg([LIN], { sender: { id: "ou_li", name: "小李", sender_type: "user" } }));
  await handle((await queued("mention"))[0].id);
  const next = (await queued("agent"))[0].id;
  await setMemberMentions(app, "lin", { enabled: false });
  await expect(larkReply.send(app, next, "按行算。", "owner")).rejects.toMatchObject({ status: 409 });
  await setMemberMentions(app, "lin", { enabled: true });
  const input = (await getRun(app, next)).input as { mention: Record<string, unknown> };
  await run(app.db, "update runs set input = ? where id = ?", JSON.stringify({ ...input, mention: { ...input.mention, chatKind: "p2p" } }), next);
  await expect(larkReply.send(app, next, "按行算。", "owner")).rejects.toMatchObject({ status: 403 });
  expect(sent.filter((s) => s.to === `reply:${later.message_id}`)).toEqual([]);
});

it("自己采集的群里没有机器人时只提醒，不拟回复；私聊要自己打开", async () => {
  const { app, msg, store, queued, handle } = await setup();
  await setMemberMentions(app, "lin", { enabled: true, p2p: false });
  const alone = { ...group, id: "oc_out", name: "外部群" };
  const m = msg([LIN], { chat_id: alone.id });
  await persistChatMessages(app, { chatId: alone.id, spaceId: "team", name: alone.name, messages: [m], owner: OWNER_ID });
  await queueMemberMention(app, "lin", alone, [m], true);
  await handle((await queued("mention"))[0].id);
  expect(((await getRun(app, (await queued("agent"))[0].id)).input as { mention: { reply: string } }).mention.reply).toBe("off");

  const direct = msg([], { chat_id: "oc_p2p" });
  await store([direct]);
  expect(await queueMemberMention(app, "lin", { id: "oc_p2p", name: "小王", kind: "p2p" }, [direct], true)).toBeNull();
  expect(await one(app.db, "select 1 from runs where kind = 'mention' and status = 'queued'")).toBeUndefined();
});
