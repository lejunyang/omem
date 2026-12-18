import { resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import { receive, registerThreadSender, flushRecoveredReplies, deliverToThread, retireRecoveredReplies } from "../../../src/kernel/agent/session/inbox.ts";
import { createRun, getRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { App } from "../../../src/core/app.ts";
import { all, run, one } from "../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { userBy } from "../../../src/kernel/runs/run-trigger.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { boot } from "../../../src/main.ts";
import { testApp, writeHomeConfig } from "../../helpers.ts";

it("resumes channel turns without a live adapter waiter and retries their saved reply after reconnecting", async () => {
  const previous = testApp();
  writeHomeConfig(previous.home, {
    agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } }] },
    sessions: { mergeMs: 0 },
  });
  const pending = await receive(previous, { userId: "owner", channel: "recovery-test", chatId: "room", text: "请核对项目 A", mergeMs: 0 });
  run(previous.db, "update runs set status = 'running' where id = ?", pending.runId);
  const web = await receive(previous, { userId: "owner", channel: "web", chatId: "web-room", text: "网页提问", mergeMs: 0 });
  const home = previous.home;
  previous.db.close();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  afterAll(async () => { releaseAll(); await server.close(); });

  expect((await waitForRun(app, pending.runId!)).status).toBe("done");
  expect(getRun(app, pending.runId!).input.recoverReply).toBe(true);
  expect(getRun(app, pending.runId!).output.channelDelivered).toBe(true);
  await waitForRun(app, web.runId!);
  expect(getRun(app, web.runId!).input.recoverReply).toBeUndefined();
  expect(all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toHaveLength(1);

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
    expect(all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toHaveLength(1);
    // A new database handle sees the persisted reply; concurrent checks do not send it twice.
    const reopened = App.open(home);
    try {
      const sending = flushRecoveredReplies(reopened);
      await flushRecoveredReplies(app);
      release();
      await sending;
      await flushRecoveredReplies(app);
    } finally { reopened.db.close(); }
    expect(posted).toHaveLength(1);
    expect(JSON.parse(posted[0].text).msgs).toEqual(["请核对项目 A"]);
    const answers = threadMessages(app, pending.thread.id).filter(m => m.role === "assistant");
    expect(answers).toHaveLength(1);
    expect(answers[0].id).toBe(posted[0].messageId);
    expect(answers[0].meta.deliveredAt).toBeTruthy();
    expect(all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toEqual([]);
  } finally { release(); unregister(); }

  // A flush waiting on the first reply must not resend the second one if another flush sent it.
  await deliverToThread(app, pending.thread.id, "第一份结果", { recoverReply: true, runId: pending.runId });
  await deliverToThread(app, pending.thread.id, "第二份结果", { recoverReply: true, runId: pending.runId });
  const firstKey = all<{ value: string }>(app.db, "select value from kv where key glob 'recovered-reply:*' order by key")[0];
  const firstId = JSON.parse(firstKey.value).messageId;
  const sent: string[] = [];
  let unblock!: () => void;
  const firstGate = new Promise<void>(ok => { unblock = ok; });
  const remove = registerThreadSender("recovery-test", async (_t, _text, _meta, id) => {
    if (id === firstId) await firstGate;
    sent.push(id);
  });
  try {
    const slow = flushRecoveredReplies(app);
    await flushRecoveredReplies(app);
    unblock();
    await slow;
    expect(sent).toHaveLength(2);
    expect(new Set(sent).size).toBe(2);
  } finally { unblock(); remove(); }
}, 30000);

it("drops a recovered reply its channel never takes after a day, keeping it in the conversation", async () => {
  const app = testApp();
  const t = { thread: createThread(app, { userId: "owner", channel: "no-sender-test", key: "room", spaceId: "personal" }) };
  // No sender for this channel (a watched group, a plugin's block): queued, tried again later.
  const reply = fixtureRun(app, t.thread);
  expect(await deliverToThread(app, t.thread.id, "结论", { recoverReply: true, runId: reply })).toBe(false);
  const [row] = all<{ key: string; value: string }>(app.db, "select key, value from kv where key glob 'recovered-reply:*'");
  await flushRecoveredReplies(app);
  expect(all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toHaveLength(1);
  // A day later it leaves the queue; the reply itself stays in the conversation.
  run(app.db, "update kv set value = json_set(value, '$.at', ?) where key = ?", new Date(Date.now() - 25 * 3600_000).toISOString(), row.key);
  await flushRecoveredReplies(app);
  expect(all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toEqual([]);
  expect(threadMessages(app, t.thread.id).some((m) => m.role === "assistant" && m.text === "结论")).toBe(true);
  app.db.close();
});

function fixtureRun(app: App, thread: ReturnType<typeof createThread>, input: Record<string, unknown> = {}) {
  const r = createRun(app, {
    kind: "ask", title: "例行回复", spaceId: thread.spaceId, userId: thread.userId,
    input: { conversationId: thread.id, ...input },
    trigger: { via: "chat", by: userBy(app, thread.userId) },
  });
  run(app.db, "update runs set status='done' where id=?", r.id);
  return r.id;
}

it("恢复只投原地址；改群、撤权、关闭来源的旧送达意图终止，但不改会话历史", async () => {
  const app = testApp();
  const member = createUser(app, { id: "member-fixture", name: "小明" });
  const thread = (key: string, person = "owner") => createThread(app, { userId: person, channel: "recovery-rights", key, spaceId: personalSpaceId(person) });
  const make = async (key: string, overrides: Record<string, unknown> = {}, person = "owner") => {
    const t = thread(key, person);
    const runId = fixtureRun(app, t, overrides);
    expect(await deliverToThread(app, t.id, key, { recoverReply: true, runId })).toBe(false);
    return { t, runId };
  };
  const sends: string[] = [];
  let unregister: (() => void) | undefined;
  try {
    const normal = await make("normal");
    const departed = await make("departed", {}, member.id);
    const moved = await make("moved");
    const fromDisabled = await make("old-mention", { mention: { id: "synthetic" } });
    const fromRemote = await make("old-remote", { mention: {}, boardDevice: { mode: "remote" } });
    const stale = await make("old-binding");
    run(app.db, "update runs set beneficiary_id=? where id=?", member.id, stale.runId);
    run(app.db, "update conversations set external_id=? where id=?", "other-room", moved.t.id);
    run(app.db, "update users set disabled_at=? where id=?", new Date().toISOString(), member.id);
    syncModules({ modules: { disabled: ["mentions"] } });
    retireRecoveredReplies(app); // No channel available during the whole disabled period.
    expect(all(app.db, "select key from kv where key glob 'recovered-reply:*'")).toHaveLength(1);
    syncModules({});
    unregister = registerThreadSender("recovery-rights", async (t, _text, _meta, _id, recovery) => {
      expect(recovery?.recheck()).toBe(true);
      expect(recovery?.userId).toBe("owner");
      sends.push(t.key!);
    });
    await flushRecoveredReplies(app);
    expect(sends).toEqual(["normal"]);
    for (const { t } of [departed, moved, fromDisabled, fromRemote, stale]) {
      const result = threadMessages(app, t.id).find(m => m.role === "assistant");
      expect(result?.meta).toMatchObject({ recoverSuppressed: "no-current-authority" });
      expect(result?.meta.deliveredAt).toBeUndefined();
    }
    expect(threadMessages(app, normal.t.id).some(m => !!m.meta.deliveredAt)).toBe(true);
    expect(one<{ n: number }>(app.db, "select count(*) n from runs")?.n).toBe(6);
  } finally { unregister?.(); syncModules({}); app.db.close(); }
});
