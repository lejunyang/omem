import { afterEach, expect, it } from "vitest";
import { answerTopic, bindTopicRoot } from "../../../../src/adapters/channels/lark/bot/lark-bots.ts";
import { createThread, getThread, resolveThread, setChatSettings, updateThread } from "../../../../src/kernel/agent/session/threads.ts";
import { releaseTopicRoot } from "../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { onLarkSent, sendLark, setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { testApp } from "../../../helpers.ts";

afterEach(() => { setLarkClient(null); onLarkSent(null); });

it("reports when a reply opens a topic under a message", async () => {
  const seen: unknown[] = [];
  onLarkSent((s) => seen.push(s.topicRoot));
  setLarkClient({ im: { message: { reply: async ({ data }: any) => ({ code: 0, data: { message_id: "om_r", chat_id: "oc_dm", ...(data.reply_in_thread ? { thread_id: "omt_new" } : {}) } }) } } });
  await sendLark({ replyTo: "om_root", inThread: true }, { text: "这项任务在本话题中开始" });
  await sendLark({ replyTo: "om_plain" }, { text: "普通回复" });
  expect(seen).toEqual([{ root: "om_root", topicId: "omt_new" }, undefined]);
});

it("a main-stream conversation stops replying to a message that became another conversation's topic root", async () => {
  const app = await testApp();
  try {
    const main = await createThread(app, { channel: "lark", key: "oc_dm", spaceId: "personal", userId: "owner" });
    await updateThread(app, main.id, { settings: { lastMessageId: "om_root", lastTopicId: null } });
    const coding = await createThread(app, { channel: "lark", key: "oc_group", spaceId: "personal", userId: "owner" });
    await updateThread(app, coding.id, { settings: { lastMessageId: "om_request" } });
    // /topic (no conversation yet): the main stream lets go of the root, so its later posts go to the chat itself.
    await releaseTopicRoot(app, "oc_dm", "om_root", { conversationId: null, runId: null });
    expect((await getThread(app, main.id)).settings.lastMessageId).toBeUndefined();
    // A conversation opening a topic under its own request (a coding progress card) keeps it: its answer belongs there.
    await releaseTopicRoot(app, "oc_group", "om_request", { conversationId: coding.id, runId: null });
    expect((await getThread(app, coding.id)).settings.lastMessageId).toBe("om_request");
  } finally { app.db.close(); }
});

it("隔离开话题前的两个问题，收到话题 ID 后仍接回各自的会话", async () => {
  const app = await testApp();
  try {
    const at = { channel: "lark", chatId: "oc_group", isGroup: true, userId: "owner" };
    const topic = (root: string) => answerTopic(app, at.channel, at.chatId, root);
    await setChatSettings(app, at.channel, at.chatId, { reply: "topic", context: "isolated" });
    const first = (await resolveThread(app, { ...at, topicId: await topic("om_a") })).thread;
    const second = (await resolveThread(app, { ...at, topicId: await topic("om_b") })).thread;
    expect(first.id).not.toBe(second.id);
    await bindTopicRoot(app, at.channel, at.chatId, "om_a", "omt_a");
    await bindTopicRoot(app, at.channel, at.chatId, "om_b", "omt_b");
    expect((await resolveThread(app, { ...at, topicId: "omt_a" })).thread.id).toBe(first.id);
    expect((await getThread(app, second.id)).settings.lastTopicId).toBe("omt_b");
    await setChatSettings(app, at.channel, at.chatId, { context: "chat" });
    expect(await topic("om_c")).toBeUndefined();
    await setChatSettings(app, at.channel, at.chatId, { context: "topic", reply: "flat" });
    expect(await topic("om_d")).toBeUndefined();
  } finally { app.db.close(); }
});
