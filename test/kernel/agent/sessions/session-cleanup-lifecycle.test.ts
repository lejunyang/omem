import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all, run } from "../../../../src/core/db.ts";
import { runBackend } from "../../../../src/kernel/agent/run/dispatch.ts";
import { createRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { recoverSessionCleanup, sessionCleanup } from "../../../../src/kernel/agent/session/session-cleanup.ts";
import { createThread, updateThread } from "../../../../src/kernel/agent/session/threads.ts";
import { scheduleWake } from "../../../../src/loops/supervise/wakes.ts";
import { MENTION_FOLLOW_MS } from "../../../../src/loops/mentions/channel.ts";
import { testApp } from "../../../helpers.ts";

const opened: App[] = [];
afterEach(() => { for (const app of opened.splice(0)) app.db.close(); });

async function setup(mode = "background") {
  const app = await testApp(); opened.push(app);
  const log = join(app.home, "deleted.txt");
  const profile = agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: mode, FAKE_DELETE_LOG: log } });
  app.config.agents.profiles = [profile];
  const keep = async (runId: string, id: string) => {
    const cleanup = await sessionCleanup(app, profile, { cwd: app.home, runId, persistSession: true }, () => {});
    await cleanup.created(id);
    return cleanup;
  };
  const done = (id: string, status = "done") => run(app.db, "update runs set status=?,finished_at=? where id=?", status, new Date().toISOString(), id);
  const pending = () => all<{ session_id: string; ready: number }>(app.db, "select session_id,ready from session_cleanup order by session_id");
  const deleted = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").sort() : [];
  return { app, profile, keep, done, pending, deleted };
}

it.each([false, true])("cleans a fresh session after a failed resume unless explicitly kept (persist=%s)", async persistSession => {
  const { app, profile, pending, deleted } = await setup("echo");
  profile.env.FAKE_RESUME_FAIL = "1";
  const cleanup = await sessionCleanup(app, profile, { cwd: app.home, resumeSessionId: "old" }, () => {});
  await cleanup.created("old");
  const result = await runBackend(app, profile, { cwd: app.home, prompt: "检查临时会话", resumeSessionId: "old", persistSession }, () => {});
  expect(result.sessionId).toBeTruthy();
  expect(result.sessionId).not.toBe("old");
  expect(deleted()).toEqual(persistSession ? [] : [result.sessionId]);
  expect(await pending()).toEqual([
    { session_id: "old", ready: -1 },
    ...(persistSession ? [{ session_id: result.sessionId, ready: -1 }] : []),
  ].sort((a, b) => a.session_id!.localeCompare(b.session_id!)));
});

it("retains an actually resumed session even without an explicit persistence flag", async () => {
  const { app, profile, pending, deleted } = await setup("echo");
  const result = await runBackend(app, profile, { cwd: app.home, prompt: "接着检查", resumeSessionId: "resumed" }, () => {});
  expect(JSON.parse(result.text)).toMatchObject({ resumed: true });
  expect(result.sessionId).toBe("resumed");
  expect(await pending()).toEqual([{ session_id: "resumed", ready: -1 }]);
  expect(deleted()).toEqual([]);
});

it("recovers expired mention sessions, preserving the follow-up window and active turns", async () => {
  const { app, keep, done, pending, deleted } = await setup();
  const past = new Date(Date.now() - MENTION_FOLLOW_MS - 60_000).toISOString();
  const mention = { chatId: "room", topicId: null };
  const old = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent", input: { mention } });
  const recent = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent", input: { mention } });
  const failed = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent", input: { mention } });
  const active = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent", input: { mention } });
  for (const r of [old, recent, failed, active]) await done(r.id, r === failed ? "failed" : "done");
  for (const r of [old, active]) await run(app.db, "update runs set created_at=? where id=?", past, r.id);
  await keep(old.id, "expired"); await keep(recent.id, "recent"); await keep(failed.id, "failed");
  const live = await keep(active.id, "active"); live.active!("active", true);
  await recoverSessionCleanup(app, () => {});
  expect(deleted()).toEqual(["expired", "failed"]);
  expect(await pending()).toEqual([{ session_id: "active", ready: -1 }, { session_id: "recent", ready: -1 }]);
  live.active!("active", false);
  await recoverSessionCleanup(app, () => {});
  expect(deleted()).toEqual(["active", "expired", "failed"]);
});

it("keeps an expired mention while a queued continuation or wake can still resume it", async () => {
  const { app, keep, done, deleted } = await setup();
  const r = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent", input: { mention: { chatId: "room" } } }); await done(r.id);
  await run(app.db, "update runs set created_at=? where id=?", new Date(Date.now() - MENTION_FOLLOW_MS - 60_000).toISOString(), r.id);
  await keep(r.id, "mention"); await setRunOutput(app, r.id, { sessionId: "mention" });
  const next = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent", input: { resumeFromRun: r.id } });
  await recoverSessionCleanup(app, () => {});
  expect(deleted()).toEqual([]);
  await done(next.id, "cancelled");
  const wake = await scheduleWake(app, { at: new Date(Date.now() + 300_000).toISOString(), note: "接着检查", target: { spec: "assistant", resumeRunId: r.id }, setBy: { agent: "assistant", runId: r.id } });
  await recoverSessionCleanup(app, () => {});
  expect(deleted()).toEqual([]);
  await done(wake.id);
  await recoverSessionCleanup(app, () => {});
  expect(deleted()).toEqual(["mention"]);
});

it.each(["appliedAt", "discardedAt"])("cleans separate reviews and second looks after their coding root is closed (%s)", async field => {
  const { app, keep, done, deleted, pending } = await setup();
  const root = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "code" }); await done(root.id);
  const round = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "code", input: { continueFrom: root.id } }); await done(round.id);
  const review = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "review", input: { codeRunId: round.id } }); await done(review.id);
  const look = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent", input: { secondLookOf: round.id, workId: root.id } }); await done(look.id);
  const legacy = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent", input: { secondLookOf: round.id } }); await done(legacy.id);
  const unrelated = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent", input: { workId: root.id } }); await done(unrelated.id);
  for (const [r, id] of [[round, "coder"], [review, "review"], [look, "look"], [legacy, "legacy"], [unrelated, "unrelated"]] as const) await keep(r.id, id);
  await recoverSessionCleanup(app, () => {});
  expect(deleted()).toEqual([]); // An unfinished delegation can continue every check.
  await setRunOutput(app, root.id, { [field]: new Date().toISOString() });
  const next = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent", input: { resumeSessionId: "look" } });
  await recoverSessionCleanup(app, () => {});
  expect(deleted()).toEqual(["coder", "legacy", "review"]);
  expect(await pending()).toEqual([{ session_id: "look", ready: -1 }, { session_id: "unrelated", ready: -1 }]);
  await done(next.id, "cancelled");
  await recoverSessionCleanup(app, () => {});
  expect(deleted()).toEqual(["coder", "legacy", "look", "review"]);
});

it("cleans each backend's queue side by side, so a slow one does not hold back the rest", async () => {
  const { app, profile, done, deleted } = await setup();
  const slow = agentProfileSchema.parse({ ...profile, id: "slow", env: { ...profile.env, FAKE_DELETE_DELAY_MS: "4000" } });
  app.config.agents.profiles = [profile, slow];
  for (const [p, ids] of [[slow, ["slow-1", "slow-2"]], [profile, ["fast-1", "fast-2", "fast-3"]]] as const) {
    for (const id of ids) {
      const r = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent" }); await done(r.id);
      await (await sessionCleanup(app, p, { cwd: app.home, runId: r.id }, () => {})).created(id);
    }
  }
  await run(app.db, "update session_cleanup set ready = 1, owner_pid = 0");
  const sweep = recoverSessionCleanup(app, () => {});
  const t0 = Date.now();
  while (deleted().filter(id => id.startsWith("fast")).length < 3 && Date.now() - t0 < 20_000) await new Promise(r => setTimeout(r, 100));
  expect(deleted().filter(id => id.startsWith("fast"))).toHaveLength(3);
  expect(deleted().filter(id => id.startsWith("slow")).length).toBeLessThan(2);
  await sweep;
  expect(deleted()).toEqual(["fast-1", "fast-2", "fast-3", "slow-1", "slow-2"]);
}, 60_000);

it("lets a delegation left open go after a week without a run in it", async () => {
  const { app, keep, done, deleted, pending } = await setup();
  const old = (id: string, days: number) => run(app.db, "update runs set created_at=?, finished_at=? where id=?",
    new Date(Date.now() - days * 86400_000).toISOString(), new Date(Date.now() - days * 86400_000).toISOString(), id);
  const cancelled = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "code" }); await done(cancelled.id, "cancelled"); await old(cancelled.id, 9);
  const review = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "review", input: { codeRunId: cancelled.id } }); await done(review.id); await old(review.id, 8);
  const active = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "code" }); await done(active.id); await old(active.id, 9);
  const round = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "code", input: { continueFrom: active.id } }); await done(round.id, "failed"); await old(round.id, 2);
  const fresh = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "code" }); await done(fresh.id, "failed");
  for (const [r, id] of [[cancelled, "cancelled"], [review, "review"], [active, "active"], [round, "round"], [fresh, "fresh"]] as const) await keep(r.id, id);
  await recoverSessionCleanup(app, () => {});
  expect(deleted()).toEqual(["cancelled", "review"]);
  expect((await pending()).map(p => p.session_id)).toEqual(["active", "fresh", "round"]);
});

it("sweeps replaced chat sessions after restart while retaining current and archived conversations", async () => {
  const { app, keep, done, deleted } = await setup();
  const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const r = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "ask", input: { conversationId: thread.id } }); await done(r.id);
  await keep(r.id, "old"); await keep(r.id, "current");
  await updateThread(app, thread.id, { agentSession: "current" });
  const archived = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  await updateThread(app, archived.id, { agentSession: "archived" });
  await run(app.db, "update conversations set status='archived' where id=?", archived.id);
  await keep(r.id, "archived");
  const live = await keep(r.id, "active"); live.active!("active", true);
  const running = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "ask", input: { conversationId: thread.id } });
  await run(app.db, "update runs set status='running' where id=?", running.id);
  await keep(running.id, "running");
  const next = await createRun(app, { userId: "owner", title: "会话清理验收", kind: "agent", input: { resumeSessionId: "old" } });
  await recoverSessionCleanup(app, () => {});
  expect(deleted()).toEqual([]);
  await done(next.id, "cancelled");
  // A new App has no in-memory retirement callback or list of live sessions.
  const { App: AppClass } = await import("../../../../src/core/app.ts");
  const reopened = await AppClass.open(app.home); opened.push(reopened);
  reopened.config.agents.profiles = app.config.agents.profiles;
  await recoverSessionCleanup(reopened, () => {});
  expect(deleted()).toEqual(["old"]);
  live.active!("active", false);
  await recoverSessionCleanup(app, () => {});
  expect(deleted()).toEqual(["active", "old"]);
});
