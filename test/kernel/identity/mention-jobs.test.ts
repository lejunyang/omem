import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { __testHandlers, createRun, getRun, type Run } from "../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { setAssist } from "../../../src/kernel/identity/member-assist.ts";
import { defaultContext, getContext, saveContext } from "../../../src/loops/intake/listen.ts";
import { learnFromHistory, queueCoach, submitPlaybook } from "../../../src/loops/intake/listen-coach.ts";
import { followProblemMessages, problemsDue, problemsOf, trackProblem } from "../../../src/loops/intake/listen-problems.ts";
import { type MentionChannel, type MentionMessage } from "../../../src/loops/mentions/channel.ts";
import { queueMentionLook } from "../../../src/loops/mentions/first-look.ts";
import { replyToAsker, startHandling } from "../../../src/loops/mentions/handling.ts";
import { queueMentions, queueReturned } from "../../../src/loops/mentions/mentions.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const member = "writer";
const own = personalSpaceId(member);
const team = "shop";
const chat = { id: "oc_shop", name: "示例商城", kind: "group" as const };
const input = { chatId: chat.id, chatName: chat.name, chatKind: chat.kind, topicId: null, messageIds: ["om_shop"] };
const triage = { action: "handle", handler: "assistant", what: "退款", urgency: "normal", canProgress: true, reason: "查材料", by: "设置" } as const;
const waiting = { title: "订单退款", state: "waiting", awaiting: "订单号", done_when: "确认退款到账", recheck_after: "2h" } as const;

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.mentions.enabled = true;
  await createUser(app, { id: member, name: "小林" });
  await createSpace(app, { id: team, name: chat.name });
  const message: MentionMessage = {
    id: input.messageIds[0], sender: "小林", senderId: "ou_writer", atMs: Date.now(), text: "退款多久到账？",
    topicId: null, quoted: null, sourceId: null, ref: null,
  };
  const channel: MentionChannel = {
    id: "test-inbox", label: "测试消息", messages: vi.fn(() => [message]), inChat: () => true, spaceOf: () => team, ownerSeen: async () => false,
    takenElsewhere: () => false, ruleKey: id => `test-inbox:${id}`, talkAround: () => "", senderLine: () => message.sender,
    handedLines: () => [], ownerConversation: () => null, readHint: "读取材料",
  };
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "已整理" } as Awaited<ReturnType<typeof runner.runRole>>);
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  const stored = (job: Run) => one(app.db, "select user_id, space_id from runs where id=?", job.id);
  const place = () => saveContext(app, { kind: "place", userId: member, name: chat.name, chats: [chat.id] });
  return { app, channel, message, model, handle, stored, place };
}

it("找本人的消息、规则交回、先看和接着办都记收件人，发送人只作触发来源", async () => {
  const { app, channel, message, stored } = await setup();
  const inbox = (await queueMentions(app, "owner", channel, chat, [message]))!;
  const returned = (await queueReturned(app, channel, input, [message.id], { rule: "退款规则", why: "转交" }))!;
  const first = await queueMentionLook(app, channel, inbox, input, [message], triage, {});
  const handling = await startHandling(app, channel, inbox, input, [message], triage, null);
  for (const job of [inbox, returned, first, handling]) expect(await stored(job)).toEqual({ user_id: "owner", space_id: team });
  expect(first.input.userId).toBe("owner");
});

it("同一话题有错误的成员任务时，不把新消息并进去，也不接续它的会话", async () => {
  const { app, channel, message, handle, model } = await setup();
  const old = await createRun(app, { kind: "mention", title: "旧任务", userId: member, spaceId: own, lane: `mention:${chat.id}#`,
    input: { ...input, channel: channel.id, messageIds: ["om_old"] } });
  // 成员没有打开“有人找你”：什么都不读、不发，悄悄结束。
  await expect(handle(old)).resolves.toMatchObject({ quiet: true });
  await expect(() => queueMentionLook(app, channel, old, input, [message], triage, {})).rejects.toThrow("主人");
  expect(channel.messages).not.toHaveBeenCalled();
  const inbox = (await queueMentions(app, "owner", channel, chat, [message]))!;
  expect(inbox.id).not.toBe(old.id);
  expect((await getRun(app, old.id)).input.messageIds).toEqual(["om_old"]);
  await expect(() => startHandling(app, channel, inbox, input, [message], triage, old.id)).rejects.toThrow("主人");
  const mismatched = await createRun(app, { kind: "first-look", userId: "owner", spaceId: team, title: "先看", input: { source: "mention", userId: member } });
  await expect(handle(mismatched)).rejects.toThrow("收件人");
  expect(model).not.toHaveBeenCalled();
});

it("成员运行带上收件箱参数也不能借用本人的渠道回复或登记回查", async () => {
  const { app, channel } = await setup();
  const job = await createRun(app, { kind: "agent", userId: member, spaceId: own, title: "成员处理",
    input: { spec: "assistant", mention: { ...input, channel: channel.id, reply: "auto" } } });
  await expect(replyToAsker(app, job.id, "收到")).rejects.toThrow("主人");
  await expect(trackProblem(app, job.id, waiting)).rejects.toThrow("主人");
  expect(await problemsOf(app, (await defaultContext(app)).id)).toEqual([]);
});

it("成员关注的问题只由本人的关注会话登记，收回观察权就不能再写", async () => {
  const { app, place } = await setup();
  await setAssist(app, { people: { [member]: { listen: true } } });
  const c = await place();
  const turn = (userId: string) => createRun(app, { kind: "ask", userId, spaceId: personalSpaceId(userId), title: "提问",
    lane: c.conversationId, input: { conversationId: c.conversationId } });
  const mine = await turn(member);
  await expect(trackProblem(app, (await turn("owner")).id, waiting)).rejects.toThrow("创建者");
  await trackProblem(app, mine.id, waiting);
  expect(await problemsOf(app, c.id)).toMatchObject([{ runId: mine.id, state: "waiting" }]);
  await setAssist(app, { people: { [member]: { listen: false } } });
  await expect(trackProblem(app, mine.id, waiting)).rejects.toThrow("无权");
  await problemsDue(app, new Date(Date.now() + 3 * 3600_000).toISOString());
  expect(await one(app.db, "select 1 from runs where kind='problem-follow'")).toBeFalsy();
});

it("收到新消息和定时回查沿用问题原来的账号和空间，原运行换人后不再读取", async () => {
  const { app, handle } = await setup();
  const job = await createRun(app, { kind: "agent", userId: "owner", spaceId: team, title: "处理退款", input: { spec: "assistant", mention: input } });
  await trackProblem(app, job.id, waiting);
  const [p] = await problemsOf(app, (await defaultContext(app)).id);
  const forged = await createRun(app, { kind: "problem-follow", userId: member, spaceId: own, title: "旧回查", lane: `problem:${p.id}`, input: { problemId: p.id } });
  await expect(handle(forged)).rejects.toThrow("主人");
  const follow = () => followProblemMessages(app, chat.id, [{ id: "om_reply", time: String(Date.now() + 1000) }], {});
  expect(await follow()).toBe(1);
  expect(await follow()).toBe(0);
  await problemsDue(app, new Date(Date.now() + 3 * 3600_000).toISOString());
  const jobs = await all<{ id: string; user_id: string; space_id: string }>(app.db, "select id, user_id, space_id from runs where kind='problem-follow' and id<>?", forged.id);
  expect(jobs).toHaveLength(2);
  await run(app.db, "update runs set user_id=? where id=?", member, job.id);
  for (const row of jobs) {
    expect(row).toMatchObject({ user_id: "owner", space_id: team });
    await expect(handle(await getRun(app, row.id))).resolves.toMatchObject({ quiet: true, summary: expect.stringContaining("处理人") });
  }
  await run(app.db, "update runs set status='done' where kind='problem-follow'");
  expect(await follow()).toBe(0);
});

it("成员的关注不能从本人的历史消息采样，也不能借用整理经验的运行", async () => {
  const { app, place, model, handle } = await setup();
  const c = await place();
  await expect(() => queueCoach(app, c.id)).rejects.toThrow("观察自己的群");
  await setAssist(app, { people: { [member]: { listen: true } } });
  await expect(() => learnFromHistory(app, c.id, { chats: [chat.id], days: 1 })).rejects.toThrow("主人");
  const forged = await createRun(app, { kind: "listen-coach", title: "整理", spaceId: "personal", userId: "owner", input: { contextId: c.id } });
  await expect(handle(forged)).rejects.toThrow("只能整理自己的关注");
  await expect(submitPlaybook(app, forged.id, { scenes: [] })).rejects.toThrow("只能整理自己的关注");
  expect((await getContext(app, c.id))?.playbookFile).toBeFalsy();
  expect(model).not.toHaveBeenCalled();
});

it("整理经验时核对排队、调用和交卷的账号与空间，旧任务不能挡住本人的整理", async () => {
  const { app, model, stored, handle } = await setup();
  const c = await defaultContext(app);
  const old = await createRun(app, { kind: "listen-coach", userId: member, spaceId: own, lane: `listen-coach:${c.id}`, title: "整理", input: { contextId: c.id } });
  await expect(submitPlaybook(app, old.id, { scenes: [] })).rejects.toThrow("只能整理自己的关注");
  const job = (await queueCoach(app, c.id))!;
  expect(await stored(job)).toEqual({ user_id: "owner", space_id: "personal" });
  expect(await queueCoach(app, c.id)).toBeNull();
  await handle(job);
  expect(model).toHaveBeenCalledWith(app, expect.objectContaining({ userId: "owner", spaceId: "personal", runId: job.id }));
  await run(app.db, "update listen_contexts set space_id=? where id=?", team, c.id);
  await expect(submitPlaybook(app, job.id, { scenes: [] })).rejects.toThrow("空间");
  expect((await getContext(app, c.id))?.playbookFile).toBeFalsy();
});
