import { resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import { receive, registerThreadSender, flushRecoveredReplies, deliverToThread } from "../../../src/kernel/agent/session/inbox.ts";
import { getRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { App } from "../../../src/core/app.ts";
import { all, run } from "../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { boot } from "../../../src/main.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { testApp, writeHomeConfig } from "../../helpers.ts";

it("resumes channel turns without a live adapter waiter and retries their saved reply after reconnecting", async () => {
  const previous = await testApp();
  writeHomeConfig(previous.home, {
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } }] },
    sessions: { mergeMs: 0 },
  });
  const pending = await receive(previous, { userId: "owner", channel: "recovery-test", chatId: "room", text: "请核对项目 A", mergeMs: 0 });
  await run(previous.db, "update runs set status = 'running' where id = ?", pending.runId);
  const web = await receive(previous, { userId: "owner", channel: "web", chatId: "web-room", text: "网页提问", mergeMs: 0 });
  const home = previous.home;
  previous.db.close();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  afterAll(async () => { await releaseAll(); await server.close(); });

  expect((await waitForRun(app, pending.runId!)).status).toBe("done");
  expect((await getRun(app, pending.runId!)).input.recoverReply).toBe(true);
  expect((await getRun(app, pending.runId!)).output.channelDelivered).toBe(true);
  await waitForRun(app, web.runId!);
  expect((await getRun(app, web.runId!)).input.recoverReply).toBeUndefined();
  expect(await all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toHaveLength(1);

  const posted: { text: string; messageId: string }[] = [];
  let attempts = 0;
  let release!: () => void;
  const gate = new Promise<void>(ok => { release = ok; });
  const unregister = registerThreadSender("recovery-test", async (_t, text, meta, messageId) => {
    attempts++;
    expect(meta.runId).toBe(pending.runId);
    if (attempts === 1) throw new Error("channel reconnecting");
    await gate;
    posted.push({ text, messageId });
  });
  try {
    await flushRecoveredReplies(app);
    expect(await all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toHaveLength(1);
    // A new database handle sees the persisted reply; concurrent checks do not send it twice.
    const reopened = await App.open(home);
    try {
      const sending = flushRecoveredReplies(reopened);
      await expect.poll(() => attempts).toBe(2);
      await flushRecoveredReplies(app);
      release();
      await sending;
      await flushRecoveredReplies(app);
    } finally { reopened.db.close(); }
    expect(posted).toHaveLength(1);
    expect(JSON.parse(posted[0].text).msgs).toEqual(["请核对项目 A"]);
    const answers = (await threadMessages(app, pending.thread.id)).filter(m => m.role === "assistant");
    expect(answers).toHaveLength(1);
    expect(answers[0].id).toBe(posted[0].messageId);
    expect(answers[0].meta.deliveredAt).toBeTruthy();
    expect(await all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toEqual([]);
  } finally { release(); unregister(); }

  // A flush waiting on the first reply must not resend the second one if another flush sent it.
  await deliverToThread(app, pending.thread.id, "第一份结果", { recoverReply: true });
  await deliverToThread(app, pending.thread.id, "第二份结果", { recoverReply: true });
  const firstKey = (await all<{ value: string }>(app.db, "select value from kv where key glob 'recovered-reply:*' order by key"))[0];
  const firstId = JSON.parse(firstKey.value).messageId;
  const sent: string[] = [];
  let unblock!: () => void;
  const firstGate = new Promise<void>(ok => { unblock = ok; });
  let waiting!: () => void;
  const firstStarted = new Promise<void>(ok => { waiting = ok; });
  const remove = registerThreadSender("recovery-test", async (_t, _text, _meta, id) => {
    if (id === firstId) { waiting(); await firstGate; }
    sent.push(id);
  });
  try {
    const slow = flushRecoveredReplies(app);
    await firstStarted;
    await flushRecoveredReplies(app);
    unblock();
    await slow;
    expect(sent).toHaveLength(2);
    expect(new Set(sent).size).toBe(2);
  } finally { unblock(); remove(); }
}, 30000);

it("drops a recovered reply its channel never takes after a day, keeping it in the conversation", async () => {
  const app = await testApp();
  const t = { thread: await createThread(app, { userId: "owner", channel: "no-sender-test", key: "room", spaceId: "personal" }) };
  // No sender for this channel (a watched group, a plugin's block): queued, tried again later.
  expect(await deliverToThread(app, t.thread.id, "结论", { recoverReply: true })).toBe(false);
  const [row] = await all<{ key: string; value: string }>(app.db, "select key, value from kv where key glob 'recovered-reply:*'");
  await flushRecoveredReplies(app);
  expect(await all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toHaveLength(1);
  // A day later it leaves the queue; the reply itself stays in the conversation.
  await run(app.db, "update kv set value = json_set(value, '$.at', ?) where key = ?", new Date(Date.now() - 25 * 3600_000).toISOString(), row.key);
  await flushRecoveredReplies(app);
  expect(await all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toEqual([]);
  expect((await threadMessages(app, t.thread.id)).some((m) => m.role === "assistant" && m.text === "结论")).toBe(true);
  expect(await listNotifications(app, "owner")).toEqual([]);
  app.db.close();
});

it("渠道在线却一天都没收下的回复，停止重试时告诉会话的主人去网页看", async () => {
  const app = await testApp();
  await createUser(app, { id: "member", name: "示例成员" });
  const thread = await createThread(app, { userId: "member", channel: "refusing-test", key: "room", spaceId: personalSpaceId("member"), title: "核对项目 A" });
  let attempts = 0;
  const unregister = registerThreadSender("refusing-test", async () => { attempts++; throw new Error("refused"); });
  try {
    await deliverToThread(app, thread.id, "结论", { recoverReply: true });
    expect(await listNotifications(app, "member")).toEqual([]);
    await run(app.db, "update kv set value = json_set(value, '$.at', ?) where key glob 'recovered-reply:*'", new Date(Date.now() - 25 * 3600_000).toISOString());
    await flushRecoveredReplies(app);
    await flushRecoveredReplies(app);
    expect(attempts).toBe(1);
    expect(await listNotifications(app, "member")).toMatchObject([{ title: "有一条回复没能发给你", link: `#/ask/${thread.id}` }]);
    expect(await listNotifications(app, "owner")).toEqual([]);
  } finally { unregister(); app.db.close(); }
});

it("持续跟进关着时不补发它会话里存下的回复，别的会话照发", async () => {
  const app = await testApp();
  const plain = await createThread(app, { userId: "owner", channel: "recovery-situation", key: "plain", spaceId: "personal" });
  const followed = await createThread(app, { userId: "owner", channel: "recovery-situation", key: "followed", spaceId: "personal", settings: { situation: "situation-fixture" } });
  const sent: string[] = [];
  let unregister = () => {};
  try {
    syncModules({ modules: { disabled: ["situations"] } });
    // Saved while the channel was down; sent once it is up.
    for (const t of [plain, followed]) await deliverToThread(app, t.id, "结论", { recoverReply: true });
    unregister = registerThreadSender("recovery-situation", async (t) => { sent.push(t.key!); });
    await flushRecoveredReplies(app);
    expect(sent).toEqual(["plain"]);
    expect(await all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toEqual([]);
    expect((await threadMessages(app, followed.id)).some((m) => m.role === "assistant" && m.text === "结论")).toBe(true);
  } finally { syncModules({}); unregister(); app.db.close(); }
});
