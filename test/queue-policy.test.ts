import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { testApp } from "./helpers.ts";
import { agentProfileSchema, loadConfig } from "../src/core/config.ts";
import { acquire, clearOutOfQuota, excluded, excludedReason, noteQueueAbandoned, outOfQuotaUntil, queuePolicyOf, queueReport, sourceOf } from "../src/agents/capacity.ts";
import { openAcp, runAcp } from "../src/agents/acp.ts";
import { runRole } from "../src/agents/runner.ts";
import { startServer } from "../src/server/http.ts";
import type { AgentEvent } from "../src/agents/types.ts";
import { threadTurn } from "../src/agents/sessions.ts";
import { addMessage, createThread, getThread, threadMessages } from "../src/agents/threads.ts";
import { createRun } from "../src/agents/runs.ts";

const fake = (id: string, queued = true) => agentProfileSchema.parse({ id, transport: "acp", source: id, model: "m1", command: process.execPath,
  args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", ...(queued ? { FAKE_TRAE: "1", FAKE_QUEUE: "3000" } : {}) }, idleTimeoutMs: 20_000 });

describe("provider queue policy", () => {
  it("merges model fields with a backend rule, matching profile id or source", () => {
    const app = testApp();
    try {
      app.config.agents.queue = [{ profile: "shared", maxWaitSeconds: 5, maxPosition: 10, dailyAfter: 3 }, { profile: "alias", model: "m1", maxWaitSeconds: 1 }];
      expect(queuePolicyOf(app, { ...fake("alias"), source: "shared" })).toMatchObject({ maxWaitSeconds: 1, maxPosition: 10, dailyAfter: 3 });
      expect(queuePolicyOf(app, fake("other"))).toEqual({});
    } finally { app.db.close(); }
  });

  it.each([{ maxPosition: 2 }, { maxWaitSeconds: 0.2 }])("abandons the queued model and runs the fallback (%j)", async rule => {
    const app = testApp(); app.baseUrl = "http://127.0.0.1:1";
    try {
      app.config.agents.profiles = [fake("queued"), fake("spare", false)];
      app.config.agents.default = "queued";
      app.config.agents.fallback = [{ profile: "spare" }];
      app.config.agents.queue = [{ profile: "queued", ...rule }];
      app.config.agents.queue[0].dailyAfter = 1;
      const events: AgentEvent[] = [];
      const result = await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结", onEvent: e => events.push(e) });
      expect(result.profileId).toBe("spare");
      expect(events).toContainEqual(expect.objectContaining({ type: "status", text: expect.stringMatching(/queued · m1 排队第 3 位 \/ 已等 \d+ 秒，换备选/) }));
      expect(queueReport(app)).toMatchObject([{ source: "queued", model: "m1", abandonedToday: 1 }]);
      expect(excluded(app, fake("queued"))).toBe(true);
    } finally { app.db.close(); }
  }, 30_000);

  it("uses the global budget when absent, and a configured wait can exceed it", async () => {
    const app = testApp();
    try {
      const profile = fake("queued");
      await expect(runAcp(profile, { app, cwd: process.cwd(), prompt: "hi", queueTimeoutMs: 100 }, () => {})).rejects.toMatchObject({ kind: "queue" });
      app.config.agents.queue = [{ profile: "queued", maxWaitSeconds: 4 }];
      expect((await runAcp(profile, { app, cwd: process.cwd(), prompt: "hi", queueTimeoutMs: 100 }, () => {})).text).toBe("queued-ok m1");
      expect(queueReport(app)[0].abandonedToday).toBe(1);
    } finally { app.db.close(); }
  }, 30_000);

  it("recomputes rules on each prompt of a kept session", async () => {
    const app = testApp();
    const profile = fake("queued");
    const handle = await openAcp(profile, { app, cwd: process.cwd(), queueTimeoutMs: 20_000 });
    try {
      expect((await handle.prompt("hi", () => {})).text).toBe("queued-ok m1");
      app.config.agents.queue = [{ profile: "queued", maxPosition: 1 }];
      await expect(handle.prompt("hi", () => {})).rejects.toMatchObject({ kind: "queue" });
      expect(queueReport(app)[0].abandonedToday).toBe(1);
    } finally { handle.close(); app.db.close(); }
  }, 30_000);

  it("persists the count across app instances, excludes only that source's model and clears it", async () => {
    const app = testApp();
    app.config.timezone = "Asia/Shanghai";
    app.config.agents.queue = [{ profile: "shared", dailyAfter: 2 }];
    const profile = { ...fake("alias"), source: "shared" };
    try {
      noteQueueAbandoned(app, profile);
      expect(excluded(app, profile)).toBe(false);
      const restarted = testApp(app.home);
      restarted.config.timezone = app.config.timezone;
      restarted.config.agents.queue = app.config.agents.queue;
      try {
        expect(queueReport(restarted, profile)[0].abandonedToday).toBe(1);
        noteQueueAbandoned(restarted, { ...profile, id: "another-alias" });
      } finally { restarted.db.close(); }
      expect(excluded(app, profile)).toBe(true);
      expect(excludedReason(app, profile)).toBe("今天排队太多，明天 0 点再用");
      expect(excluded(app, { ...profile, model: "m2" })).toBe(false);
      expect(excluded(app, fake("other"))).toBe(false);
      const until = outOfQuotaUntil(app, profile)!;
      expect(new Intl.DateTimeFormat("en-GB", { timeZone: app.config.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(until))).toBe("00:00");
      const slot = await acquire(app, [profile, fake("spare", false)], { runId: null });
      expect(slot.index).toBe(1); slot.release();
      clearOutOfQuota(app, `${sourceOf(profile)}|${profile.model}`);
      expect(queueReport(app)).toEqual([]);
      expect(excluded(app, profile)).toBe(false);
      const restored = await acquire(app, [profile, fake("spare", false)], { runId: null });
      expect(restored.index).toBe(0); restored.release();
    } finally { app.db.close(); }
  });

  it("starts a new local day at zero and resets at midnight across a daylight-saving change", () => {
    const app = testApp(); app.config.timezone = "America/New_York";
    app.config.agents.queue = [{ profile: "queued", dailyAfter: 2 }];
    const p = fake("queued");
    const now = Date.parse("2026-11-01T04:30:00Z");
    try {
      noteQueueAbandoned(app, p, now - 3_600_000);
      noteQueueAbandoned(app, p, now);
      expect(queueReport(app, p, now)[0].abandonedToday).toBe(1);
      noteQueueAbandoned(app, p, now);
      expect(outOfQuotaUntil(app, p, new Date(now))).toBe("2026-11-02T05:00:00.000Z");
      expect(queueReport(app, p, Date.parse("2026-11-02T05:00:00Z"))).toEqual([]);
    } finally { app.db.close(); }
  });

  it("keeps a member's own account apart from the owner's and tracks an unspecified default model", () => {
    const app = testApp();
    app.config.agents.queue = [{ profile: "queued", dailyAfter: 1 }];
    const owner = { ...fake("queued"), model: undefined };
    const member = { ...owner, ownAccount: { userId: "member", backend: "queued", home: app.home, env: {}, hide: [], ro: [] } };
    try {
      noteQueueAbandoned(app, member);
      expect(excluded(app, member)).toBe(true);
      expect(excluded(app, owner)).toBe(false);
      expect(queueReport(app)).toEqual([]);
      expect(queueReport(app, member)[0]).toMatchObject({ model: "", abandonedToday: 1, until: expect.any(String) });
      noteQueueAbandoned(app, owner);
      expect(excluded(app, owner)).toBe(true);
      expect(excluded(app, fake("queued"))).toBe(false);
      clearOutOfQuota(app, "queued|");
      expect(excluded(app, owner)).toBe(false);
      expect(excluded(app, member)).toBe(true);
    } finally { app.db.close(); }
  });

  it("round-trips complete queue arrays in settings and reports/clears a model through the existing routes", async () => {
    const app = testApp();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const queue = [{ profile: "queued", model: "m1", maxPosition: 2, maxWaitSeconds: 5, dailyAfter: 1 }];
      const saved = await server.inject({ method: "PUT", url: "/api/settings", payload: { agents: { queue } } });
      expect(saved.statusCode).toBe(200);
      expect(loadConfig(app.home).agents.queue).toEqual(queue);
      noteQueueAbandoned(app, fake("queued"));
      expect((await server.inject({ url: "/api/agents/load" })).json().queue).toMatchObject([{ source: "queued", model: "m1", abandonedToday: 1, message: "今天排队太多，明天 0 点再用", until: expect.any(String) }]);
      expect((await server.inject({ method: "DELETE", url: "/api/agents/quota/" + encodeURIComponent("queued|m1") })).statusCode).toBe(200);
      expect(excluded(app, fake("queued"))).toBe(false);
      expect((await server.inject({ url: "/api/agents/load" })).json().queue).toEqual([]);
      expect((await server.inject({ method: "PUT", url: "/api/settings", payload: { agents: { queue: [] } } })).statusCode).toBe(200);
      expect(app.config.agents.queue).toEqual([]);
    } finally { await server.close(); app.db.close(); }
  });

  it("keeps queue time out of idle time and accepts a position equal to the limit", async () => {
    const app = testApp();
    const profile = { ...fake("queued"), idleTimeoutMs: 2000 };
    app.config.agents.queue = [{ profile: profile.id, maxPosition: 3, maxWaitSeconds: 5 }];
    try {
      expect((await runAcp(profile, { app, cwd: process.cwd(), prompt: "hi" }, () => {})).text).toBe("queued-ok m1");
      expect(queueReport(app)).toEqual([]);
    } finally { app.db.close(); }
  });

  it("continues an explicitly selected conversation on its existing fallback chain after queue abandonment", async () => {
    const app = testApp(); app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles = [fake("queued"), fake("spare", false)];
    app.config.agents.default = "queued";
    app.config.agents.fallback = [{ profile: "spare" }];
    app.config.agents.queue = [{ profile: "queued", maxPosition: 2 }];
    const thread = createThread(app, { channel: "web", spaceId: "personal", settings: { profile: "queued", model: "m1" } });
    addMessage(app, thread.id, "user", "总结");
    const run = createRun(app, { kind: "ask", title: "总结", input: { conversationId: thread.id } });
    try {
      const result = await threadTurn({ app, run, signal: new AbortController().signal, event() {}, output() {} }, thread.id, threadMessages(app, thread.id));
      expect(result.profileId).toBe("spare");
      expect(getThread(app, thread.id).settings.profile).toBe("queued");
      expect(queueReport(app)[0].abandonedToday).toBe(1);
    } finally { app.db.close(); }
  }, 30_000);
});
