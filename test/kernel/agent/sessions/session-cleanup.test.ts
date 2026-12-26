import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { createApiToken, createUser, setUserRole } from "../../../../src/core/users.ts";
import { App } from "../../../../src/core/app.ts";
import { all, run } from "../../../../src/core/db.ts";
import { sessionCleanup, recoverSessionCleanup, retireRecordedSession, retryFailedSessionCleanup } from "../../../../src/kernel/agent/session/session-cleanup.ts";
import { sandboxSupport, setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { saveDoubaoToken, setDoubaoFetchForTests } from "../../../../src/adapters/backends/doubao/doubao.ts";
import { saveLarkSecret } from "../../../../src/adapters/channels/lark/lark-setup.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { agentProfileSchema, saveConfig } from "../../../../src/core/config.ts";
import { keepSession } from "../../../../src/loops/coding/branch/code-overlap.ts";
import { createRun, markRestarted, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";

const opened: App[] = [];
const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));
const pending = (app: App) => all<{ session_id: string; ready: number; app_id: string }>(app.db, "select * from session_cleanup");
const due = (app: App) => run(app.db, "update session_cleanup set retry_at = ''");
async function authorized() {
  const app = await testApp(); opened.push(app);
  testLarkConfig(app).appId = "cli_bot";
  // The subprocess loads its own config, which must select the same application.
  saveLarkSecret(app.home, { appId: "cli_bot", appSecret: "s" });
  saveDoubaoToken(app.home, { appId: "cli_bot", accessToken: "user-token", expiresAt: new Date(Date.now() + 3600_000).toISOString(), savedAt: "" });
  return app;
}
afterEach(() => { setDoubaoFetchForTests(null); for (const app of opened.splice(0)) app.db.close(); });

describe("durable Doubao cleanup", () => {
  it("cleans a ready Doubao session using the recorded application", async () => {
    const app = await authorized();
    await run(app.db, `insert into session_cleanup(backend_key,session_id,transport,app_id,owner_pid,ready,retry_at)
      values('doubao:cli_bot','legacy','doubao-cli','cli_bot',1,1,'')`);
    expect(await pending(app)).toMatchObject([{ session_id: "legacy", app_id: "cli_bot", ready: 1 }]);
    let deleted = false;
    setDoubaoFetchForTests(async (_input, init) => {
      if (init?.method === "DELETE") { deleted = true; return ok({}); }
      return ok({ session: { status: "idle" } });
    });
    await recoverSessionCleanup(app, () => {});
    expect(deleted).toBe(true);
    expect(await pending(app)).toEqual([]);
  });
  it("recovers a session after the owning process exits, waits until idle, then deletes once", async () => {
    const original = await authorized();
    execFileSync(process.execPath, [resolve("test/kernel/agent/sessions/session-cleanup-child.ts"), original.home], { timeout: 10000, stdio: "pipe" });
    expect(await pending(original)).toMatchObject([{ session_id: "s-1", ready: 0, app_id: "cli_bot" }]);
    // A fresh App reads only the persisted state; no live turn or in-memory id survives.
    const app = await App.open(original.home); opened.push(app);
    let status = "in_progress";
    const deleted: string[] = [];
    setDoubaoFetchForTests(async (input, init) => {
      if (init?.method === "DELETE") { deleted.push(String(input)); return ok({}); }
      return ok({ session: { status } });
    });
    await recoverSessionCleanup(app, () => {});
    expect(deleted).toEqual([]);
    expect(await pending(app)).toHaveLength(1);
    status = "idle"; await due(app);
    await recoverSessionCleanup(app, () => {});
    expect(deleted).toHaveLength(1);
    expect(await pending(app)).toEqual([]);
    await recoverSessionCleanup(app, () => {});
    expect(deleted).toHaveLength(1);
  });

  it("leaves sessions owned by a live turn alone", async () => {
    const app = await authorized();
    const cleanup = await sessionCleanup(app, { id: "doubao-cli", transport: "doubao-cli", command: "doubao", args: [], env: {}, idleTimeoutMs: 5000 }, { cwd: app.home }, () => {});
    await cleanup.created("live");
    let calls = 0;
    setDoubaoFetchForTests(async () => { calls++; return ok({}); });
    await recoverSessionCleanup(app, () => {});
    expect(calls).toBe(0);
    expect(await pending(app)).toHaveLength(1);
  });

  it("retries a failed deletion with the original application after the configured bot changes", async () => {
    const app = await authorized();
    const cleanup = await sessionCleanup(app, { id: "doubao-cli", transport: "doubao-cli", command: "doubao", args: [], env: {}, idleTimeoutMs: 5000 }, { cwd: app.home }, e => { if (e.type === "status") messages.push(e.text); });
    await cleanup.created("retry");
    setDoubaoFetchForTests(async () => new Response(JSON.stringify({ code: 500, msg: "unavailable" }), { status: 503 }));
    const messages: string[] = [];
    await cleanup.discard("retry");
    expect(messages.some(m => m.includes("稍后重试"))).toBe(true);
    expect(await pending(app)).toMatchObject([{ session_id: "retry", ready: 1 }]);
    saveLarkSecret(app.home, { appId: "cli_other", appSecret: "other" });
    testLarkConfig(app).appId = "cli_other";
    saveDoubaoToken(app.home, { appId: "cli_other", accessToken: "other-token", expiresAt: new Date(Date.now() + 3600_000).toISOString(), savedAt: "" });
    const auth: string[] = [];
    setDoubaoFetchForTests(async (_input, init) => {
      auth.push((init?.headers as Record<string, string>).authorization);
      return init?.method === "DELETE" ? ok({}) : ok({ session: { status: "idle" } });
    });
    await due(app); await recoverSessionCleanup(app, () => {});
    expect(auth).toEqual(["Bearer user-token", "Bearer user-token"]);
    expect(await pending(app)).toEqual([]);
  });

  it("lets go of the sessions a delegation kept once it is confirmed or discarded, and of agent work idle for two days", async () => {
    const app = await authorized();
    const keep = (runId: string, id: string) =>
      run(app.db, "insert into session_cleanup(backend_key,session_id,transport,profile_id,fingerprint,app_id,cwd,run_id,owner_pid,ready,retry_at) values(?,?,?,?,?,?,?,?,?,-1,'')", "doubao:cli_bot", id, "doubao-cli", "doubao-cli", null, "cli_bot", app.home, runId, process.pid);
    const done = (id: string, at?: string) => run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", at ?? new Date().toISOString(), id);
    // A discarded delegation and its second round, each with a reviewer's kept session; an open one.
    const gone = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款改造", input: { task: "t" } });
    const round = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "第 2 轮", input: { task: "t", continueFrom: gone.id } });
    const open = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "导出改造", input: { task: "t" } });
    for (const r of [gone, round, open]) await done(r.id);
    await setRunOutput(app, gone.id, { discardedAt: new Date().toISOString() });
    await keep(gone.id, "review-1"); await keep(round.id, "review-2"); await keep(open.id, "review-open");
    // Work handed to an agent: one whose last run was ten days ago, one from yesterday.
    const old = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "调查", input: { spec: "assistant", task: "t", agentWorkId: "w-old" } });
    const recent = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "调查", input: { spec: "assistant", task: "t", agentWorkId: "w-new" } });
    await done(old.id, new Date(Date.now() - 10 * 86400_000).toISOString()); await done(recent.id, new Date(Date.now() - 86400_000).toISOString());
    await keep(old.id, "work-old"); await keep(recent.id, "work-new");
    const deleted: string[] = [];
    setDoubaoFetchForTests(async (input, init) => {
      if (init?.method === "DELETE") { deleted.push(String(input).split("/").pop()!.split("?")[0]); return ok({}); }
      return ok({ session: { status: "idle" } });
    });
    await recoverSessionCleanup(app, () => {});
    expect(deleted.sort()).toEqual(["review-1", "review-2", "work-old"]);
    expect((await pending(app)).map((x) => [x.session_id, x.ready]).sort()).toEqual([["review-open", -1], ["work-new", -1]]);
  });

  it("keeps a supervisor's session while its long task can run, and lets other unclaimed kept sessions go after a week", async () => {
    const app = await authorized();
    const keep = (runId: string, id: string) =>
      run(app.db, "insert into session_cleanup(backend_key,session_id,transport,profile_id,fingerprint,app_id,cwd,run_id,owner_pid,ready,retry_at) values(?,?,?,?,?,?,?,?,?,-1,'')", "doubao:cli_bot", id, "doubao-cli", "doubao-cli", null, "cli_bot", app.home, runId, process.pid);
    const done = (id: string, at?: string) => run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", at ?? new Date().toISOString(), id);
    const task = async (id: string, status: string, session: string) => {
      const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" }), item = await upsertItem(app, undefined, { spaceId: "personal", title: "导出改造" });
      await run(app.db, `insert into long_tasks(id,space_id,user_id,thread_id,item_id,goal,ai,status,brief,budget,notifications,state,created_at,updated_at)
        values(?,'personal','owner',?,?,'导出改造','{}',?,'{}','{}','{}',?,'','')`, id, thread.id, item.id, status, JSON.stringify({ session: { id: session, stage: "", ai: {} } }));
    };
    // Supervisor rounds: the active task's current session, an ended task's, a paused one's, and a
    // session from a round that broke off before it was saved.
    for (const name of ["live", "ended", "paused", "lost"]) {
      const r = await createRun(app, { userId: "owner", kind: "supervise", spaceId: "personal", title: "跟进", input: { longTaskId: name } });
      await done(r.id); await keep(r.id, "sup-" + name);
    }
    await task("live", "active", "sup-live"); await task("ended", "ended", "sup-ended"); await task("paused", "paused", "sup-paused");
    // A kind without a rule of its own: one idle for ten days, one from yesterday; and an ask
    // still attached to its conversation, which stays however old.
    const stale = await createRun(app, { userId: "owner", kind: "design", spaceId: "personal", title: "方案", input: {} });
    const fresh = await createRun(app, { userId: "owner", kind: "design", spaceId: "personal", title: "方案", input: {} });
    const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "问答", input: {} });
    await done(stale.id, new Date(Date.now() - 10 * 86400_000).toISOString()); await done(fresh.id, new Date(Date.now() - 86400_000).toISOString());
    await done(ask.id, new Date(Date.now() - 30 * 86400_000).toISOString());
    await keep(stale.id, "other-stale"); await keep(fresh.id, "other-fresh"); await keep(ask.id, "ask-kept");
    await run(app.db, "insert into conversations(id,space_id,title,created_at,updated_at,agent_session) values('c1','personal','问答','','','ask-kept')");
    const deleted: string[] = [];
    setDoubaoFetchForTests(async (input, init) => {
      if (init?.method === "DELETE") { deleted.push(String(input).split("/").pop()!.split("?")[0]); return ok({}); }
      return ok({ session: { status: "idle" } });
    });
    await recoverSessionCleanup(app, () => {});
    expect(deleted.sort()).toEqual(["other-stale", "sup-ended", "sup-lost", "sup-paused"]);
    expect((await pending(app)).map((x) => x.session_id).sort()).toEqual(["ask-kept", "other-fresh", "sup-live"]);
  });

  it("forgets an already deleted session, while retaining denied or malformed queries", async () => {
    const app = await authorized();
    const cleanup = await sessionCleanup(app, { id: "doubao-cli", transport: "doubao-cli", command: "doubao", args: [], env: {}, idleTimeoutMs: 5000 }, { cwd: app.home }, () => {});
    await cleanup.created("gone");
    await run(app.db, "update session_cleanup set ready = 1");
    for (const response of [() => new Response(JSON.stringify({ code: 403, msg: "denied" }), { status: 403 }), () => ok({})]) {
      setDoubaoFetchForTests(async () => response());
      await due(app); await recoverSessionCleanup(app, () => {});
      expect(await pending(app)).toHaveLength(1);
    }
    setDoubaoFetchForTests(async (_input, init) => {
      expect(init?.method).toBe("GET");
      return new Response(JSON.stringify({ code: 3440008, msg: "not found" }), { status: 404 });
    });
    await due(app); await recoverSessionCleanup(app, () => {});
    expect(await pending(app)).toEqual([]);
  });
});

async function acpApp(protocol: boolean) {
  const app = await testApp(); opened.push(app);
  const log = join(app.home, "deleted.txt");
  const profile = agentProfileSchema.parse({ id: "fake-acp", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], archiveArgs: [resolve("test/fake-session-archive.ts"), protocol ? join(app.home, "fallback.txt") : log], env: { FAKE_MODE: "background", ...(protocol ? { FAKE_DELETE_LOG: log } : {}) } });
  app.config.agents.profiles = [profile]; await saveConfig(app.config, app.home);
  // Saving merges with the file on disk and may replace the section: changes below must reach the configured profile.
  return { app, profile: app.config.agents.profiles.find((p) => p.id === profile.id)!, deleted: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
}

describe("unified ACP cleanup", () => {
  it.skipIf(!sandboxSupport().ok)("切换到强制隔离后，旧会话删除和归档也必须进沙箱，启动失败留待重试", async () => {
    const { app, profile } = await acpApp(true);
    const home = mkdtempSync(join(tmpdir(), "session-owner-"));
    const backend = join(home, "state"), log = join(backend, "deleted");
    const cwd = join(app.home, "library", "personal"), hidden = join(app.home, "private");
    mkdirSync(cwd, { recursive: true }); mkdirSync(backend);
    writeFileSync(hidden, "hidden");
    vi.stubEnv("HOME", home);
    try {
      profile.sessionHistory = { format: "codex-rollout", root: backend };
      profile.env = { ...profile.env, FAKE_DELETE_LOG: log, FAKE_DELETE_FAIL_FILE: hidden };
      const task = await createRun(app, { userId: "owner", kind: "ask", title: "旧会话" });
      const cleanup = await sessionCleanup(app, profile, { cwd, runId: task.id, persistSession: true }, () => {});
      await cleanup.created("previous");
      app.config.agents.ownSandbox = { mode: "require", includeKinds: ["ask"], writable: [], hidden: [] };
      setSandboxSupportForTests({ ok: false, reason: "暂不可用" });
      const messages: string[] = [];
      await retireRecordedSession(app, "previous", e => { if (e.type === "status") messages.push(e.text); });
      expect(messages.join(" ")).toContain("暂不可用");
      expect(await pending(app)).toMatchObject([{ session_id: "previous", ready: 1 }]);
      expect(existsSync(log)).toBe(false);
      setSandboxSupportForTests(undefined);
      await due(app);
      await recoverSessionCleanup(app, () => {});
      expect(await pending(app)).toEqual([]);
      expect(readFileSync(log, "utf8")).toBe("previous\n");

      // Older sessions may lack a run or an existing working directory.
      delete profile.env.FAKE_DELETE_LOG;
      profile.env.FAKE_ARCHIVE_FAIL_FILE = hidden;
      profile.archiveArgs = [resolve("test/fake-session-archive.ts"), log];
      const orphan = await sessionCleanup(app, profile, { cwd: join(home, "missing") }, () => {});
      await orphan.created("orphan");
      await orphan.discard("orphan");
      expect(await pending(app)).toEqual([]);
      expect(readFileSync(log, "utf8")).toBe("previous\norphan\n");
    } finally {
      vi.unstubAllEnvs(); setSandboxSupportForTests(undefined);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps a rule session for queued work and followed topics, then cleans after cancellation or expiry", async () => {
    const { app, profile, deleted } = await acpApp(true);
    const r = await createRun(app, { userId: "owner", kind: "agent", title: "规则的一批任务", lane: "rule:test", input: { rule: { id: "test" }, silent: {} } });
    const cleanup = await sessionCleanup(app, profile, { cwd: app.home, runId: r.id, persistSession: true }, () => {});
    await cleanup.created("rule-session"); await setRunOutput(app, r.id, { sessionId: "rule-session" });
    await run(app.db, "update runs set status='done' where id=?", r.id);
    const next = await createRun(app, { userId: "owner", kind: "agent", title: "下一条", lane: "rule:test", input: { rule: { id: "test" }, resumeFromRun: r.id } });
    await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual([]);
    await run(app.db, "insert into kv(key,value) values(?,?)", "rule_follow:chat#topic", JSON.stringify({ runId: r.id, until: new Date(Date.now() + 3600_000).toISOString() }));
    await run(app.db, "update runs set status='cancelled' where id=?", next.id);
    await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual([]);
    await run(app.db, "update kv set value=? where key=?", JSON.stringify({ runId: r.id, until: "2000-01-01T00:00:00Z" }), "rule_follow:chat#topic");
    await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual(["rule-session"]);
    expect(await pending(app)).toEqual([]);
  });

  it("keeps a rule session while a wake it set is pending, so the wake can continue it", async () => {
    const { app, profile, deleted } = await acpApp(true);
    const r = await createRun(app, { userId: "owner", kind: "agent", title: "规则的报警", input: { spec: "assistant", rule: { id: "test" }, silent: {} } });
    const cleanup = await sessionCleanup(app, profile, { cwd: app.home, runId: r.id, persistSession: true }, () => {});
    await cleanup.created("waking-session"); await setRunOutput(app, r.id, { sessionId: "waking-session" });
    await run(app.db, "update runs set status='done' where id=?", r.id);
    const { scheduleWake } = await import("../../../../src/loops/supervise/wakes.ts");
    const wake = await scheduleWake(app, { at: new Date(Date.now() + 300_000).toISOString(), note: "五分钟后接着查", target: { spec: "assistant", resumeRunId: r.id }, setBy: { agent: "assistant", runId: r.id } });
    await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual([]);
    await run(app.db, "update runs set status='done' where id=?", wake.id);
    await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual(["waking-session"]);
  });

  it("releases completed and failed rule sessions, including an id lost when a run restarted", async () => {
    const { app, profile, deleted } = await acpApp(true);
    const r = await createRun(app, { userId: "owner", kind: "agent", title: "规则重启", input: { rule: { id: "test" } } });
    const cleanup = await sessionCleanup(app, profile, { cwd: app.home, runId: r.id, persistSession: true }, () => {});
    await cleanup.created("lost-at-restart"); await cleanup.created("failed-attempt");
    await run(app.db, "update runs set status='failed' where id=?", r.id);
    await recoverSessionCleanup(app, () => {});
    expect(deleted().sort()).toEqual(["failed-attempt", "lost-at-restart"]);
    expect(await pending(app)).toEqual([]);
  });

  it("lets a restarted run's kept session go once the run ends, looking only at the runs it found still going", async () => {
    const { app, profile, deleted } = await acpApp(true);
    const r = await createRun(app, { userId: "owner", kind: "code", title: "重启前在跑" });
    await run(app.db, "update runs set status='running', started_at=? where id=?", new Date().toISOString(), r.id);
    // Disposable before the restart: markRestarted keeps it (ready -1) and the run's end gives it back.
    const cleanup = await sessionCleanup(app, profile, { cwd: app.home, runId: r.id }, () => {});
    await cleanup.created("kept-at-restart");
    await run(app.db, "insert into run_events(run_id, seq, at, type, data) values(?, 1, ?, 'session', ?)", r.id, new Date().toISOString(), JSON.stringify({ sessionId: "kept-at-restart" }));
    await markRestarted(app);
    expect(await pending(app)).toMatchObject([{ session_id: "kept-at-restart", ready: -1 }]);
    await recoverSessionCleanup(app, () => {});
    expect(await pending(app)).toMatchObject([{ ready: -1 }]);
    await run(app.db, "update runs set status='done' where id=?", r.id);
    await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual(["kept-at-restart"]);
    expect(await pending(app)).toEqual([]);
  });

  it("keeps the actual protocol error and retries, without switching to an archive command", async () => {
    const { app, profile, deleted } = await acpApp(true);
    const failFile = join(app.home, "protocol-busy");
    profile.env.FAKE_DELETE_FAIL_FILE = failFile;
    writeFileSync(failFile, "busy");
    const messages: string[] = [];
    const cleanup = await sessionCleanup(app, profile, { cwd: app.home }, e => { if (e.type === "status") messages.push(e.text); });
    await cleanup.created("protocol-retry");
    await cleanup.discard("protocol-retry");
    expect(messages.some(m => m.includes("session still active"))).toBe(true);
    expect(existsSync(join(app.home, "fallback.txt"))).toBe(false);
    expect(await pending(app)).toMatchObject([{ ready: 1 }]);
    rmSync(failFile); await due(app);
    await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual(["protocol-retry"]);
    expect(await pending(app)).toEqual([]);
  });
  it.each([true, false])("recovers a crashed host using advertised deletion or configured archive (protocol=%s)", async protocol => {
    const { app, deleted } = await acpApp(protocol);
    execFileSync(process.execPath, [resolve("test/kernel/agent/sessions/session-cleanup-child.ts"), app.home, "fake-acp"], { timeout: 10000, stdio: "pipe" });
    const records = await pending(app);
    expect(records).toHaveLength(1);
    await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual([records[0].session_id]);
    expect(existsSync(join(app.home, "fallback.txt"))).toBe(false);
    expect(await pending(app)).toEqual([]);
  });

  it("keeps retained sessions across process exit, but retires a review session when replaced", async () => {
    const { app, deleted, profile } = await acpApp(true);
    execFileSync(process.execPath, [resolve("test/kernel/agent/sessions/session-cleanup-child.ts"), app.home, "fake-acp", "keep"], { timeout: 10000, stdio: "pipe" });
    const old = (await pending(app))[0].session_id;
    expect((await pending(app))[0].ready).toBe(-1);
    await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual([]);
    const root = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "测试评审会话轮换" });
    await keepSession(app, root.id, "reviewer", old, 130000);
    const next = await sessionCleanup(app, profile, { cwd: app.home, persistSession: true }, () => {});
    await next.created("next-review");
    await keepSession(app, root.id, "reviewer", "next-review", 1000);
    await vi.waitFor(() => expect(deleted()).toEqual([old]));
    expect(await pending(app)).toMatchObject([{ session_id: "next-review", ready: -1 }]);
  });

  it("retries archive failures, and refuses a changed executable or account configuration", async () => {
    const { app, profile, deleted } = await acpApp(false);
    const failFile = join(app.home, "fail-archive");
    profile.env.FAKE_ARCHIVE_FAIL_FILE = failFile;
    writeFileSync(failFile, "fail");
    const cleanup = await sessionCleanup(app, profile, { cwd: app.home }, () => {});
    await cleanup.created("failed");
    await cleanup.discard("failed");
    expect(await pending(app)).toMatchObject([{ ready: 1 }]);
    profile.command = "a-different-agent";
    await due(app); await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual([]); // Credentials/config changed; do not act under the new identity.
    expect(await pending(app)).toHaveLength(1);
    profile.command = process.execPath;
    rmSync(failFile);
    // The same operation can succeed later without changing its credentials or executable.
    await due(app); await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual(["failed"]);
    expect(await pending(app)).toEqual([]);
  });

  it("still cleans a session after the same program's other settings changed, including a manual retry after giving up", async () => {
    const { app, profile, deleted } = await acpApp(true);
    const cleanup = await sessionCleanup(app, profile, { cwd: app.home, persistSession: true }, () => {});
    await cleanup.created("before-change");
    expect(await all(app.db, "select command from session_cleanup")).toEqual([{ command: process.execPath }]);
    // The owner adds a flag and a variable: a new fingerprint, the same program and session store.
    profile.args = [...profile.args, "--extra-flag"];
    profile.env.SAMPLE_SETTING = "1";
    await run(app.db, "update session_cleanup set ready = 1, retry_at = ''");
    await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual(["before-change"]);
    expect(await pending(app)).toEqual([]);
    await run(app.db, "insert into session_cleanup(backend_key,session_id,transport,profile_id,fingerprint,app_id,cwd,run_id,owner_pid,ready,retry_at,attempts,failed_at,failure_reason) values('acp:old','gave-up','acp','fake-acp','old',null,?,null,?,1,'',12,'2026-12-08T00:00:00Z','创建时使用的后端配置已变更或移除，等待原配置恢复后重试')", app.home, process.pid);
    await retryFailedSessionCleanup(app, "acp:old", "gave-up");
    expect(await all(app.db, "select attempts, failed_at from session_cleanup where session_id = 'gave-up'")).toEqual([{ attempts: 0, failed_at: null }]);
    await recoverSessionCleanup(app, () => {});
    expect(deleted()).toEqual(["before-change", "gave-up"]);
  });
});

describe("a cleanup that keeps failing", () => {
  it("backs off, keeps the twelfth failure and stops retrying after restart", async () => {
    const app = await testApp(); opened.push(app);
    // An ACP session whose backend configuration is gone: every attempt fails.
    await run(app.db, "insert into session_cleanup(backend_key,session_id,transport,profile_id,fingerprint,app_id,cwd,run_id,owner_pid,ready,retry_at) values('acp:x','gone-1','acp','missing','x',null,?,null,?,1,'')", app.home, process.pid);
    const said: string[] = [];
    const sweep = async () => { await run(app.db, "update session_cleanup set retry_at = ''"); await recoverSessionCleanup(app, (_r, e) => { if (e.type === "status") said.push(e.text); }); };
    await sweep();
    const first = (await all<{ attempts: number; retry_at: string }>(app.db, "select attempts, retry_at from session_cleanup"))[0];
    expect(first.attempts).toBe(1);
    // Two minutes after the first failure, not one.
    expect(Date.parse(first.retry_at) - Date.now()).toBeGreaterThan(100_000);
    for (let i = 0; i < 11; i++) await sweep();
    expect(said.at(-1)).toContain("不再重试");
    const reopened = await App.open(app.home); opened.push(reopened);
    await due(reopened);
    await recoverSessionCleanup(reopened, () => { throw new Error("unexpected retry"); });
    expect(await all(reopened.db, "select attempts,failed_at,failure_reason from session_cleanup")).toEqual([{
      attempts: 12, failed_at: expect.stringMatching(/^\d{4}-/), failure_reason: expect.stringContaining("配置已变更或移除"),
    }]);
  });

  it("lets only the owner list failures and requeue a single recorded backend", async () => {
    const app = await authorized();
    const url = "/api/agents/session-cleanup";
    const payload = { backendKey: "doubao:cli_bot", sessionId: "same" };
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      for (const key of [payload.backendKey, "doubao:other"]) {
        await run(app.db, `insert into session_cleanup(backend_key,session_id,transport,app_id,cwd,owner_pid,ready,retry_at,attempts,failed_at,failure_reason)
          values(?,?,'doubao-cli',?,?,?,1,'',12,?,?)`, key, payload.sessionId, key.slice(7), app.home, process.pid, new Date().toISOString(), "删除失败");
      }
      await createUser(app, { id: "member", name: "示例成员" });
      const headers = { authorization: `Bearer ${await createApiToken(app, "member", "cleanup-test")}` };
      for (const role of ["member", "admin"] as const) {
        await setUserRole(app, "member", role);
        expect((await server.inject({ method: "GET", url: url + "/failures", headers })).statusCode).toBe(403);
        expect((await server.inject({ method: "POST", url: url + "/retry", headers, payload })).statusCode).toBe(403);
      }
      const failures = async () => (await server.inject({ method: "GET", url: url + "/failures" })).json().failures;
      expect(await failures()).toHaveLength(2);
      const retry = () => server.inject({ method: "POST", url: url + "/retry", payload });
      expect((await retry()).json()).toEqual({ queued: true });
      expect((await retry()).statusCode).toBe(404);
      expect(await failures()).toMatchObject([{ backendKey: "doubao:other", sessionId: "same", attempts: 12, reason: "删除失败" }]);
      const deleted = vi.fn();
      setDoubaoFetchForTests(async (_input, init) => {
        if (init?.method === "DELETE") deleted();
        return ok({ session: { status: "idle" } });
      });
      await recoverSessionCleanup(app, () => {});
      expect(deleted).toHaveBeenCalledTimes(1);
      expect(await pending(app)).toMatchObject([{ app_id: "other" }]);
    } finally { await server.close(); }
  });
});
