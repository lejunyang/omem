import { resolve } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { agentProfileSchema, loadConfig } from "../../../../src/core/config.ts";
import { acquire, clearDown, clearOutOfQuota, downReason, excluded, excludedReason, markDown, markOutOfQuota, noteFailure, noteQueueAbandoned, outOfQuotaUntil, queuePolicyOf, queueProfileOf, queueReport, queueUnavailableReason, sourceOf, usedOf } from "../../../../src/kernel/agent/backends/capacity.ts";
import { openAcp } from "../../../../src/kernel/agent/acp/acp.ts";
import { runAcp } from "../../../../src/kernel/agent/acp/run-acp.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import type { AgentEvent } from "../../../../src/kernel/agent/types.ts";
import { releaseAll, threadTurn } from "../../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, getThread, threadMessages } from "../../../../src/kernel/agent/session/threads.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { policySchema } from "../../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { cachedProbe, recordModelId, saveProbe } from "../../../../src/loops/improve/probe.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { candidateProfiles, chooseAI } from "../../../../src/kernel/agent/backends/choose-ai.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { run } from "../../../../src/core/db.ts";

const fake = (id: string, queued = true) => agentProfileSchema.parse({ id, transport: "acp", source: id, model: "m1", command: process.execPath,
  args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", ...(queued ? { FAKE_TRAE: "1", FAKE_QUEUE: "3000" } : {}) }, idleTimeoutMs: 20_000 });

describe("provider queue policy", () => {
  it("merges model fields with a backend rule, matching profile id or source", async () => {
    const app = await testApp();
    try {
      app.config.agents.queue = [{ profile: "shared", maxWaitSeconds: 5, maxPosition: 10, dailyAfter: 3 }, { profile: "alias", model: "m1", maxWaitSeconds: 1 }];
      expect(queuePolicyOf(app, { ...fake("alias"), source: "shared" })).toMatchObject({ maxWaitSeconds: 1, maxPosition: 10, dailyAfter: 3 });
      // No rule: only the general limit on how many may be ahead.
      expect(queuePolicyOf(app, fake("other"))).toEqual({ maxPosition: 800 });
      app.config.agents.queueMaxPosition = 300;
      expect(queuePolicyOf(app, fake("other")).maxPosition).toBe(300);
      // A rule without a position keeps the general one; a model's own position wins over its backend's.
      expect(queuePolicyOf(app, fake("alias"))).toMatchObject({ maxWaitSeconds: 1, maxPosition: 300 });
      app.config.agents.queue.push({ profile: "shared", model: "m1", maxPosition: 2000 });
      expect(queuePolicyOf(app, { ...fake("alias"), source: "shared" }).maxPosition).toBe(2000);
    } finally { app.db.close(); }
  });

  it("gives up at once when more are ahead than the general limit, with no rule for the backend", async () => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
    try {
      app.config.agents.profiles = [fake("queued"), fake("spare", false)];
      app.config.agents.default = "queued";
      app.config.agents.fallback = [{ profile: "spare" }];
      app.config.agents.queueMaxPosition = 2;
      const events: AgentEvent[] = [];
      const result = await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结", onEvent: e => events.push(e) });
      expect(result.profileId).toBe("spare");
      expect(events).toContainEqual(expect.objectContaining({ type: "status", text: expect.stringMatching(/queued · m1 排队第 3 位 \/ 已等 \d+ 秒，换备选/) }));
    } finally { app.db.close(); }
  }, 30_000);

  it.each([{ maxPosition: 2 }, { maxWaitSeconds: 0.2 }])("abandons the queued model and runs the fallback (%j)", async rule => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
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
      expect(await queueReport(app)).toMatchObject([{ source: "queued", model: "m1", abandonedToday: 1 }]);
      expect(await excluded(app, fake("queued"))).toBe(true);
    } finally { app.db.close(); }
  }, 30_000);

  it("moves queued coding directly to its fallback without retrying the original session", async () => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
    const queued = fake("queued"), spare = fake("spare", false);
    const log = resolve(app.home, "coding-queue-prompts.jsonl");
    queued.env.FAKE_PROMPT_LOG = log;
    app.config.agents.profiles = [queued, spare];
    app.config.agents.default = queued.id;
    app.config.agents.fallback = [{ profile: spare.id }];
    app.config.agents.tiers = { standard: { profile: queued.id }, strong: { profile: spare.id } };
    app.config.agents.queue = [{ profile: queued.id, maxPosition: 2, dailyAfter: 3 }];
    try {
      const result = await runRole(app, { role: "coder", spaceId: "personal", runId: null, task: "继续本轮",
        codingRecovery: { freshTask: () => "已有进展", onSession() {} } });
      expect(result.profileId).toBe(spare.id);
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
      expect((await queueReport(app))[0].abandonedToday).toBe(1);
    } finally { app.db.close(); }
  }, 30_000);

  it("uses the global budget when absent, and a configured wait can exceed it", async () => {
    const app = await testApp();
    try {
      const profile = fake("queued");
      await expect(runAcp(profile, { app, cwd: process.cwd(), prompt: "hi", queueTimeoutMs: 100 }, () => {})).rejects.toMatchObject({ kind: "queue" });
      app.config.agents.queue = [{ profile: "queued", maxWaitSeconds: 4 }];
      expect((await runAcp(profile, { app, cwd: process.cwd(), prompt: "hi", queueTimeoutMs: 100 }, () => {})).text).toBe("queued-ok m1");
      expect((await queueReport(app))[0].abandonedToday).toBe(1);
    } finally { app.db.close(); }
  }, 30_000);

  it("recomputes rules on each prompt of a kept session", async () => {
    const app = await testApp();
    const profile = fake("queued");
    const handle = await openAcp(profile, { app, cwd: process.cwd(), queueTimeoutMs: 20_000 });
    try {
      expect((await handle.prompt("hi", () => {})).text).toBe("queued-ok m1");
      app.config.agents.queue = [{ profile: "queued", maxPosition: 1 }];
      await expect(handle.prompt("hi", () => {})).rejects.toMatchObject({ kind: "queue" });
      expect((await queueReport(app))[0].abandonedToday).toBe(1);
    } finally { handle.close(); app.db.close(); }
  }, 30_000);

  it("persists the count across app instances, excludes only that source's model and clears it", async () => {
    const app = await testApp();
    app.config.timezone = "Asia/Shanghai";
    app.config.agents.queue = [{ profile: "shared", dailyAfter: 2 }];
    const profile = { ...fake("alias"), source: "shared" };
    try {
      await noteQueueAbandoned(app, profile);
      expect(await excluded(app, profile)).toBe(false);
      const restarted = await testApp(app.home);
      restarted.config.timezone = app.config.timezone;
      restarted.config.agents.queue = app.config.agents.queue;
      try {
        expect((await queueReport(restarted, profile))[0].abandonedToday).toBe(1);
        await noteQueueAbandoned(restarted, { ...profile, id: "another-alias" });
      } finally { restarted.db.close(); }
      expect(await excluded(app, profile)).toBe(true);
      expect(await excludedReason(app, profile)).toBe("今天排队太多，明天 0 点再用");
      expect(await excluded(app, { ...profile, model: "m2" })).toBe(false);
      expect(await excluded(app, fake("other"))).toBe(false);
      const until = (await outOfQuotaUntil(app, profile))!;
      expect(new Intl.DateTimeFormat("en-GB", { timeZone: app.config.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(until))).toBe("00:00");
      const slot = await acquire(app, [profile, fake("spare", false)], { runId: null });
      expect(slot.index).toBe(1); slot.release();
      await clearOutOfQuota(app, `${sourceOf(profile)}|${profile.model}`);
      expect(await queueReport(app)).toEqual([]);
      expect(await excluded(app, profile)).toBe(false);
      const restored = await acquire(app, [profile, fake("spare", false)], { runId: null });
      expect(restored.index).toBe(0); restored.release();
    } finally { app.db.close(); }
  });

  it("starts a new local day at zero and resets at midnight across a daylight-saving change", async () => {
    const app = await testApp(); app.config.timezone = "America/New_York";
    app.config.agents.queue = [{ profile: "queued", dailyAfter: 2 }];
    const p = fake("queued");
    const now = Date.parse("2026-11-01T04:30:00Z");
    try {
      await noteQueueAbandoned(app, p, now - 3_600_000);
      await noteQueueAbandoned(app, p, now);
      expect((await queueReport(app, p, now))[0].abandonedToday).toBe(1);
      await noteQueueAbandoned(app, p, now);
      expect(await outOfQuotaUntil(app, p, new Date(now))).toBe("2026-11-02T05:00:00.000Z");
      expect(await queueReport(app, p, Date.parse("2026-11-02T05:00:00Z"))).toEqual([]);
    } finally { app.db.close(); }
  });

  it("never allocates a slot to daily queue avoidance, including the last excluded fallback", async () => {
    const app = await testApp();
    const queued = fake("queued"), spare = fake("spare", false);
    app.config.agents.queue = [{ profile: "queued", dailyAfter: 1 }];
    app.config.agents.capacity.limits = [{ profile: "spare", max: 0 }];
    try {
      await noteQueueAbandoned(app, queued);
      await expect(acquire(app, [queued], { runId: null })).rejects.toThrow(/当前没有可用模型.*queued.*今天排队太多.*恢复/);
      expect(usedOf(app, queued)).toBe(0);
      // Existing explicit use of a model with limit 0 stays available, without reviving the queued one.
      const slot = await acquire(app, [queued, spare], { runId: null });
      expect(slot.index).toBe(1);
      expect(usedOf(app, queued)).toBe(0);
      slot.release();
    } finally { app.db.close(); }
  });

  it("continues coding recovery on an available fallback without prompting the daily-avoided model", async () => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
    const queued = fake("queued"), spare = fake("spare", false);
    const log = resolve(app.home, "queue-prompts.jsonl");
    queued.env.FAKE_PROMPT_LOG = log;
    app.config.agents.profiles = [queued, spare];
    app.config.agents.default = "queued";
    app.config.agents.fallback = [{ profile: "spare" }];
    app.config.agents.tiers = { standard: { profile: "queued" }, strong: { profile: "spare" } };
    app.config.agents.queue = [{ profile: "queued", dailyAfter: 1 }];
    try {
      await noteQueueAbandoned(app, queued);
      const result = await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结",
        codingRecovery: { freshTask: () => "继续本轮", onSession() {} } });
      expect(result.profileId).toBe("spare");
      expect(existsSync(log)).toBe(false);
      expect((await queueReport(app))[0].abandonedToday).toBe(1);
    } finally { app.db.close(); }
  }, 30_000);

  it.each([false, true])("recovers coding with a same-tier group member while preserving effort and policy (shared backend: %s)", async shared => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
    const queued = { ...fake("queued"), model: "m2", effort: "high" };
    const spare = { ...fake(shared ? "queued" : "spare", false), model: "m3", effort: "high" };
    // Its own model: the same model name on another backend counts as that model (code-recovery.ts).
    const cheap = { ...fake("cheap", false), model: "m4", effort: "high" };
    const shallow = { ...fake("shallow", false), effort: "low" };
    const denied = { ...fake("denied", false), effort: "high" };
    for (const p of [queued, spare, cheap, shallow, denied]) {
      p.env.FAKE_TRAE = "1";
      p.env.FAKE_MODEL_EFFORTS = JSON.stringify({ m1: ["low", "high"], m2: ["low", "high"], m3: ["low", "high"], m4: ["low", "high"] });
    }
    const log = resolve(app.home, "queue-prompts.jsonl");
    queued.env.FAKE_PROMPT_LOG = log;
    const spareLog = shared ? log : resolve(app.home, "spare-prompts.jsonl");
    spare.env.FAKE_PROMPT_LOG = spareLog;
    const rejectedLogs = [cheap, shallow, denied].map(p => p.env.FAKE_PROMPT_LOG = resolve(app.home, `${p.id}-prompts.jsonl`));
    app.config.agents.profiles = [queued, ...(shared ? [] : [spare]), cheap, shallow, denied];
    app.config.agents.default = queued.id;
    app.config.agents.groups.find(g => g.id === "standard")!.items = [queued, spare, shallow, denied].map(p => ({ profile: p.id, model: p.model, effort: p.effort }));
    app.config.agents.groups.find(g => g.id === "cheap")!.items = [{ profile: cheap.id, effort: cheap.effort }];
    app.config.agents.policy = policySchema.parse({ classes: { coding: { use: ["standard", "cheap"], deny: ["ai:denied"], strict: true, order: "fixed" } } });
    app.config.agents.fallback = [cheap, shallow, denied, spare].map(p => ({ profile: p.id, model: p.model, effort: p.effort }));
    app.config.agents.queue = [{ profile: queued.id, model: queued.model, maxPosition: 2, dailyAfter: 1 }];
    const turn = () => runRole(app, { role: "coder", spaceId: "personal", runId: null, task: "继续本轮", profileId: queued.id, model: queued.model, effort: queued.effort,
      codingRecovery: { freshTask: () => "已有提交和修改项状态", onSession() {} } });
    try {
      await expect(runAcp(queued, { app, cwd: process.cwd(), prompt: "hi" }, () => {})).rejects.toMatchObject({ kind: "queue" });
      const result = await turn();
      expect(result).toMatchObject({ profileId: spare.id, ai: { model: spare.model, effort: "high" } });
      const prompts = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as string);
      expect(prompts).toHaveLength(shared ? 2 : 1);
      expect(prompts[0]).toBe("hi");
      expect(readFileSync(spareLog, "utf8")).toContain("已有提交和修改项状态");
      app.config.agents.capacity.limits = [{ profile: spare.id, model: spare.model, max: 0 }];
      await expect(turn()).rejects.toThrow(/范围内没有可用后端/);
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(shared ? 2 : 1);
      expect(rejectedLogs.every(path => !existsSync(path))).toBe(true);
      expect((await queueReport(app))[0]).toMatchObject({ model: queued.model, abandonedToday: 1 });
    } finally { app.db.close(); }
  }, 30_000);

  it("keeps daily avoidance when a waiting run wakes after the active run abandons its queue", async () => {
    const app = await testApp();
    const queued = fake("queued");
    app.config.agents.queue = [{ profile: "queued", dailyAfter: 1 }];
    app.config.agents.capacity.perModel = 1;
    try {
      const active = await acquire(app, [queued], { runId: null });
      const waiting = acquire(app, [queued], { runId: null });
      await noteQueueAbandoned(app, queued);
      active.release();
      await expect(waiting).rejects.toThrow(/当前没有可用模型.*今天排队太多/);
      expect(usedOf(app, queued)).toBe(0);
    } finally { app.db.close(); }
  });

  describe.each(["background", "conversation"] as const)("daily queue avoidance in %s", path => {
    it.each(["clear", "reset"] as const)("sends no new prompt without usable alternatives until %s", async restore => {
      const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
      app.config.timezone = "Asia/Shanghai";
      const log = resolve(app.home, "queue-prompts.jsonl");
      const spareLog = resolve(app.home, "spare-prompts.jsonl");
      const queued = fake("queued"), spare = fake("spare", false);
      queued.env.FAKE_PROMPT_LOG = log;
      spare.env.FAKE_PROMPT_LOG = spareLog;
      app.config.agents.profiles = [queued, spare];
      app.config.agents.default = "queued";
      app.config.agents.fallback = [{ profile: "spare" }];
      app.config.agents.queue = [{ profile: "queued", maxPosition: 2, dailyAfter: 1 }];
      const thread = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal" });
      await addMessage(app, thread.id, "user", "总结");
      const turn = async () => {
        if (path === "background") return runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结" });
        const run = await createRun(app, { userId: "owner", kind: "ask", title: "总结", input: { conversationId: thread.id } });
        return threadTurn({ app, run, signal: new AbortController().signal, event() {}, output() {} }, thread.id, await threadMessages(app, thread.id), "owner");
      };
      try {
        await expect(runAcp(queued, { app, cwd: process.cwd(), prompt: "hi" }, () => {})).rejects.toMatchObject({ kind: "queue" });
        expect((await queueReport(app))[0]).toMatchObject({ abandonedToday: 1, until: expect.any(String) });
        app.config.agents.capacity.limits = [{ profile: "spare", max: 0 }];
        // Repeated automatic runs must keep the daily marker even when the fallback chain is empty.
        for (let i = 0; i < 2; i++) await expect(turn()).rejects.toThrow(/当前没有可用模型.*queued.*今天排队太多.*恢复/);
        expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
        expect(existsSync(spareLog)).toBe(false);
        expect((await queueReport(app))[0].abandonedToday).toBe(1);
        if (restore === "clear") await clearOutOfQuota(app, "queued|m1");
        else {
          const until = (await outOfQuotaUntil(app, queued))!;
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date(until));
        }
        expect(await excluded(app, queued)).toBe(false);
        queued.env.FAKE_QUEUE = "1";
        app.config.agents.queue[0].maxPosition = 3;
        expect((await turn()).profileId).toBe("queued");
        expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
        expect(existsSync(spareLog)).toBe(false);
      } finally { await releaseAll(); vi.useRealTimers(); app.db.close(); }
    }, 30_000);
  });

  it("keeps a member's own account apart from the owner's and tracks an unspecified default model", async () => {
    const app = await testApp();
    app.config.agents.queue = [{ profile: "queued", dailyAfter: 1 }];
    const owner = { ...fake("queued"), model: undefined };
    const member = { ...owner, ownAccount: { userId: "member", backend: "queued", home: app.home, env: {}, hide: [], ro: [] } };
    try {
      await noteQueueAbandoned(app, member);
      expect(await excluded(app, member)).toBe(true);
      expect(await excluded(app, owner)).toBe(false);
      expect(await queueReport(app)).toEqual([]);
      expect((await queueReport(app, member))[0]).toMatchObject({ model: "", abandonedToday: 1, until: expect.any(String) });
      await noteQueueAbandoned(app, owner);
      expect(await excluded(app, owner)).toBe(true);
      expect(await excluded(app, fake("queued"))).toBe(false);
      await clearOutOfQuota(app, "queued|");
      expect(await excluded(app, owner)).toBe(false);
      expect(await excluded(app, member)).toBe(true);
    } finally { app.db.close(); }
  });

  it.skipIf(process.platform !== "linux")("isolates queue cooldown by the running account and clears only that account's queue", async () => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
    const owner = fake("queued"), spare = fake("spare", false);
    const member = { ...owner, ownAccount: { userId: "member", backend: owner.id, home: app.home, env: {}, hide: [], ro: [] } };
    app.config.agents.profiles = [member, spare];
    app.config.agents.default = owner.id;
    app.config.agents.fallback = [{ profile: spare.id }];
    app.config.agents.queue = [{ profile: owner.id, maxPosition: 2, dailyAfter: 3 }];
    // Linux account isolation uses a shell fixture; ACP and account bookkeeping keep the running profile.
    const bwrap = resolve(app.home, "fake-bwrap");
    writeFileSync(bwrap, '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o700 });
    setSandboxSupportForTests({ ok: true, bwrap });
    try {
      expect((await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结" })).profileId).toBe(spare.id);
      expect(await downReason(app, member)).toMatch(/排队/);
      expect(await downReason(app, owner)).toBeNull();
      expect((await queueReport(app, member))[0].abandonedToday).toBe(1);
      owner.env.FAKE_QUEUE = "1";
      app.config.agents.queue[0].maxPosition = 3;
      app.config.agents.profiles[0] = owner;
      expect((await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结" })).profileId).toBe(owner.id);
      expect(await downReason(app, member)).toMatch(/排队/);
      await noteFailure(app, owner, "queue", "owner queue");
      await clearDown(app, member);
      expect(await downReason(app, owner)).toBe("owner queue");
      await noteFailure(app, member, "queue", "member queue");
      await clearOutOfQuota(app, "acct:member/queued|m1");
      expect(await downReason(app, member)).toBeNull();
      expect(await downReason(app, owner)).toBe("owner queue");
      await clearOutOfQuota(app, "queued|m1");
      expect(await downReason(app, owner)).toBeNull();
    } finally { setSandboxSupportForTests(undefined); app.db.close(); }
  }, 30_000);

  it.each([false, true])("clears queue cooldown using the exact reported source key (member: %s)", async member => {
    const app = await testApp();
    const server = await startServer(app, { port: 0, quiet: true });
    const owner = { ...fake("custom"), source: "codex-cli" };
    const own = { ...owner, ownAccount: { userId: "member", backend: owner.id, home: app.home, env: {}, hide: [], ro: [] } };
    const target = member ? own : owner;
    const counterpart = member ? owner : own;
    const otherSource = { ...fake("codex-cli"), source: undefined, ...(member ? { ownAccount: own.ownAccount } : {}) };
    const otherModel = { ...target, model: "m2" };
    app.config.agents.queue = [{ profile: "codex-cli", dailyAfter: 1 }, { profile: "codex", dailyAfter: 1 }];
    try {
      expect(sourceOf(target)).toBe("codex-cli");
      expect(sourceOf(otherSource)).toBe("codex");
      for (const p of [target, counterpart, otherSource, otherModel]) {
        await noteQueueAbandoned(app, p);
        await noteFailure(app, p, "queue", "queue wait");
      }
      const otherReason = await downReason(app, otherSource);
      const key = `${member ? "acct:member/" : ""}codex-cli|m1`;
      expect((await server.inject({ method: "DELETE", url: "/api/agents/quota/" + encodeURIComponent(key) })).statusCode).toBe(200);
      expect(await downReason(app, target)).toBeNull();
      expect(await outOfQuotaUntil(app, target)).toBeNull();
      expect(await queueReport(app, target)).toEqual([]);
      expect(await downReason(app, counterpart)).toBe("queue wait");
      expect(await downReason(app, otherSource)).toBe(otherReason);
      expect(await downReason(app, otherModel)).toBe("queue wait");
      for (const p of [counterpart, otherSource, otherModel]) expect(await outOfQuotaUntil(app, p)).not.toBeNull();
      if (!member) {
        markDown(app, target, "custom crash");
        markDown(app, otherSource, "other crash");
        expect((await server.inject({ method: "DELETE", url: "/api/agents/quota/" + encodeURIComponent(key) })).statusCode).toBe(200);
        expect(await downReason(app, target)).toBeNull();
        expect(await downReason(app, otherSource)).toBe("other crash");
        expect(await downReason(app, counterpart)).toBe("queue wait");
      }
    } finally { await server.close(); app.db.close(); }
  });

  it("keeps queue cooldown separate from shared failures on a source starting with queue:", async () => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
    const queued = { ...fake("queued"), source: "codex-cli" };
    const other = { ...fake("other", false), source: "queue:codex-cli" };
    other.env.FAKE_TRAE = "1";
    app.config.agents.profiles = [queued, other]; app.config.agents.default = queued.id;
    app.config.agents.fallback = [{ profile: other.id }];
    app.config.agents.queue = [{ profile: queued.id, maxPosition: 2, dailyAfter: 3 }];
    await saveProbe(app, other.id, { at: new Date().toISOString(), agent: "fake", models: ["m1"], efforts: [] });
    const server = await startServer(app, { port: 0, quiet: true });
    const restore = async (key: string) => expect((await server.inject({ method: "DELETE", url: "/api/agents/quota/" + encodeURIComponent(key) })).statusCode).toBe(200);
    try {
      expect((await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结" })).profileId).toBe(other.id);
      expect(await queueReport(app)).toMatchObject([{ source: queued.source, model: "m1", abandonedToday: 1 }]);
      expect(await outOfQuotaUntil(app, queued)).toBeNull();
      expect(await downReason(app, queued)).toMatch(/排队/);
      expect(await downReason(app, other)).toBeNull();
      const listing = await callTool({ userId: "owner", app, actor: "agent", tools: new Set(["list_ai_backends"]), runId: null, spaceId: "personal", spaces: ["personal"] }, "list_ai_backends", { profile: other.id });
      expect(listing.isError, listing.text).toBe(false);
      expect(JSON.parse(listing.text).backends[0].models[0].unavailable).toBeUndefined();
      app.config.agents.routing.automatic = true;
      app.config.agents.routing.candidates = [{ profile: other.id, model: "m1", when: "日常总结" }];
      app.config.agents.routing.choose.tasks = "decision";
      app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
      app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
      setKey(app.home, "d", "test-key");
      setDecisionFetchForTests((async () => new Response(JSON.stringify({ answers: [{ type: "choice", name: "q", choice: "c1", probabilities: [{ value: "keep", probability: 0.1 }, { value: "c1", probability: 0.9 }] }] }))) as typeof fetch);
      expect((await chooseAI(app, { userId: "owner", scope: undefined, scene: "tasks", task: "总结", who: "summarizer", current: queued }))?.pick?.profile).toBe(other.id);

      await noteFailure(app, other, "transient", "other upstream");
      await noteFailure(app, other, "transient", "other upstream");
      expect(await downReason(app, other)).toBe("other upstream");
      expect(await downReason(app, queued)).toMatch(/排队/);
      await restore("codex-cli|m1");
      expect(await downReason(app, queued)).toBeNull();
      expect(await queueReport(app)).toEqual([]);
      expect(await downReason(app, other)).toBe("other upstream");
      await noteFailure(app, queued, "queue", "queued again");
      await clearDown(app, queued);
      expect(await downReason(app, queued)).toBeNull();
      expect(await downReason(app, other)).toBe("other upstream");
      await noteFailure(app, queued, "queue", "queued again");
      await clearDown(app, other);
      expect(await downReason(app, other)).toBeNull();
      expect(await downReason(app, queued)).toBe("queued again");
      await noteFailure(app, other, "transient", "other upstream");
      expect(await downReason(app, other)).toBeNull();
      await noteFailure(app, other, "transient", "other upstream");
      await restore("queue:codex-cli|m1");
      expect(await downReason(app, other)).toBeNull();
      expect(await downReason(app, queued)).toBe("queued again");
      await noteFailure(app, other, "crash", "other crash");
      await restore("codex-cli|m1");
      expect(await downReason(app, queued)).toBeNull();
      expect(await downReason(app, other)).toBe("other crash");
    } finally { setDecisionFetchForTests(null); await server.close(); app.db.close(); }
  }, 30_000);

  it("round-trips complete queue arrays in settings and reports/clears a model through the existing routes", async () => {
    const app = await testApp();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const queue = [{ profile: "queued", model: "m1", maxPosition: 2, maxWaitSeconds: 5, dailyAfter: 1 }];
      const saved = await server.inject({ method: "PUT", url: "/api/settings", payload: { agents: { queue } } });
      expect(saved.statusCode).toBe(200);
      expect(loadConfig(app.home).agents.queue).toEqual(queue);
      await noteQueueAbandoned(app, fake("queued"));
      expect((await server.inject({ url: "/api/agents/load" })).json().queue).toMatchObject([{ source: "queued", model: "m1", abandonedToday: 1, message: "今天排队太多，明天 0 点再用", until: expect.any(String) }]);
      expect((await server.inject({ method: "DELETE", url: "/api/agents/quota/" + encodeURIComponent("queued|m1") })).statusCode).toBe(200);
      expect(await excluded(app, fake("queued"))).toBe(false);
      expect((await server.inject({ url: "/api/agents/load" })).json().queue).toEqual([]);
      expect((await server.inject({ method: "PUT", url: "/api/settings", payload: { agents: { queue: [] } } })).statusCode).toBe(200);
      expect(app.config.agents.queue).toEqual([]);
    } finally { await server.close(); app.db.close(); }
  });

  it.each([false, true])("shares queue rules and counts across canonical, alias and reported default models before prompting again (legacy: %s)", async legacy => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
    const log = resolve(app.home, "model-alias-prompts.jsonl");
    const profile = { ...fake("queued"), model: undefined };
    profile.env.FAKE_PROMPT_LOG = log;
    profile.env.FAKE_MODEL_NAMES = JSON.stringify({ m1: "Model One" });
    if (legacy) profile.env.FAKE_LEGACY = "1";
    app.config.agents.profiles = [profile]; app.config.agents.default = profile.id;
    app.config.agents.queueTimeoutMinutes = 0.01;
    app.config.agents.queue = [{ profile: profile.id, model: "m1", maxPosition: 2, dailyAfter: 3 }];
    const server = await startServer(app, { port: 0, quiet: true });
    const turn = async (model?: string) => {
      const thread = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal", settings: { profile: profile.id, model } });
      await addMessage(app, thread.id, "user", "总结");
      const run = await createRun(app, { userId: "owner", kind: "ask", title: "总结", input: { conversationId: thread.id } });
      return threadTurn({ app, run, signal: new AbortController().signal, event() {}, output() {} }, thread.id, await threadMessages(app, thread.id), "owner");
    };
    try {
      const probe = await server.inject({ method: "POST", url: `/api/agents/${profile.id}/probe`, payload: { refresh: true } });
      expect(probe.statusCode).toBe(200);
      expect(probe.json()).toMatchObject({ models: expect.arrayContaining(["m1"]), modelNames: { m1: "Model One" } });
      expect(existsSync(log)).toBe(false);
      expect(queuePolicyOf(app, await queueProfileOf(app, { ...profile, model: "Model One" })).maxPosition).toBe(2);
      for (const model of ["m1", "M-1", undefined]) await expect(turn(model)).rejects.toMatchObject({ kind: "queue" });
      expect(await queueReport(app)).toMatchObject([{ source: profile.id, model: "m1", abandonedToday: 3, until: expect.any(String) }]);
      expect(await queueReport(app)).toHaveLength(1);
      expect(await excluded(app, { ...profile, model: "M-1" })).toBe(true);
      for (const model of ["M-1", "Model One", undefined]) await expect(turn(model)).rejects.toThrow(/今天排队太多/);
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(3);
      expect((await server.inject({ method: "DELETE", url: "/api/agents/quota/" + encodeURIComponent("queued|m1") })).statusCode).toBe(200);
      expect(await queueReport(app)).toEqual([]);
      profile.env.FAKE_QUEUE = "1";
      app.config.agents.queue[0].maxPosition = 3;
      expect((await turn("M-1")).profileId).toBe(profile.id);
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(4);
      app.config.agents.queue[0].maxPosition = 2;
      app.config.agents.queue[0].dailyAfter = 1;
      profile.env.FAKE_QUEUE = "3000";
      await expect(turn("Model One")).rejects.toMatchObject({ kind: "queue", model: "m1" });
      expect(await queueReport(app)).toMatchObject([{ model: "m1", abandonedToday: 1 }]);
      expect(await excluded(app, { ...profile, model: "m1" })).toBe(true);
      expect(await excluded(app, { ...profile, model: "Model One" })).toBe(true);
    } finally { await releaseAll(); await server.close(); app.db.close(); }
  }, 30_000);

  it.each(["role", "conversation"])("keeps the daily reset time after discovering a blocked default model before prompting (%s)", async scene => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
    app.config.timezone = "Asia/Shanghai";
    const profile = { ...fake("queued"), model: undefined };
    const actual = { ...profile, model: "m1" }, spare = fake("spare", false);
    const log = resolve(app.home, "blocked-default-prompts.jsonl");
    profile.env.FAKE_PROMPT_LOG = log;
    app.config.agents.profiles = [profile, spare]; app.config.agents.default = profile.id;
    app.config.agents.queue = [{ profile: profile.id, model: "m1", dailyAfter: 1 }];
    await saveProbe(app, profile.id, { at: new Date().toISOString(), agent: "fake", models: ["m1", "m2", "m3"], efforts: [] });
    const turn = async () => {
      if (scene === "role") return runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结" });
      const thread = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal", settings: { profile: profile.id } });
      await addMessage(app, thread.id, "user", "总结");
      const run = await createRun(app, { userId: "owner", kind: "ask", title: "总结", input: { conversationId: thread.id } });
      return threadTurn({ app, run, signal: new AbortController().signal, event() {}, output() {} }, thread.id, await threadMessages(app, thread.id), "owner");
    };
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-29T15:40:00Z"));
      await noteQueueAbandoned(app, actual);
      await noteFailure(app, actual, "queue", "original queue");
      const until = (await outOfQuotaUntil(app, actual))!;
      vi.setSystemTime(new Date("2026-11-29T15:58:00Z"));
      await expect(turn()).rejects.toMatchObject({ kind: "unavailable", model: "m1" });
      expect(existsSync(log)).toBe(false);
      expect(await downReason(app, actual)).toBeNull();
      expect(await queueReport(app)).toMatchObject([{ model: "m1", abandonedToday: 1, until }]);
      app.config.agents.fallback = [{ profile: spare.id }];
      expect((await turn()).profileId).toBe(spare.id);
      expect(existsSync(log)).toBe(false);
      expect(await downReason(app, actual)).toBeNull();
      vi.setSystemTime(new Date(until));
      expect(await queueReport(app)).toEqual([]);
      expect(await excluded(app, actual)).toBe(false);
      expect(await downReason(app, actual)).toBeNull();
      const slot = await acquire(app, [actual, spare], { runId: null });
      expect(slot.index).toBe(0); slot.release();
      profile.env.FAKE_QUEUE = "1";
      expect((await turn()).profileId).toBe(profile.id);
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
    } finally { await releaseAll(); vi.useRealTimers(); app.db.close(); }
  }, 30_000);

  it("keeps confirmed catalog IDs in the running account across restarts and quota recovery", async () => {
    const app = await testApp();
    const owner = fake("queued");
    const member = { ...owner, ownAccount: { userId: "member", backend: owner.id, home: app.home, env: {}, hide: [], ro: [] } };
    const known = { at: new Date().toISOString(), agent: "fake", models: ["m1-preview"], efforts: [] };
    await saveProbe(app, owner.id, known);
    await saveProbe(app, member.id, known, "member");
    try {
      await recordModelId(app, member, "m1");
      await recordModelId(app, member, "m1");
      await clearOutOfQuota(app, "acct:member/queued|m1");
      expect((await cachedProbe(app, owner.id))?.models).toEqual(["m1-preview"]);
      expect((await cachedProbe(app, member.id, "member"))?.models).toEqual(["m1-preview", "m1"]);
      const restarted = await testApp(app.home);
      try {
        expect((await queueProfileOf(restarted, { ...member, model: "M-1" })).model).toBe("m1");
        expect((await queueProfileOf(restarted, { ...owner, model: "m1" })).model).toBe("m1-preview");
      } finally { restarted.db.close(); }
    } finally { app.db.close(); }
  });

  it.each([
    { legacy: true, model: "vendor/m1", oldProbe: false },
    { legacy: true, model: "m1", oldProbe: true },
    { legacy: false, model: "m1", oldProbe: true },
  ])("uses a confirmed default ID unchanged for policy, quota and success cleanup (%j)", async ({ legacy, model, oldProbe }) => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
    const profile = { ...fake("queued"), source: "codex", model: undefined };
    const actual = { ...profile, model }, preview = { ...profile, model: "m1-preview" };
    const log = resolve(app.home, "confirmed-default-prompts.jsonl");
    Object.assign(profile.env, { FAKE_PROMPT_LOG: log, FAKE_DEFAULT_MODEL: model,
      ...(legacy ? { FAKE_LEGACY: "1", FAKE_LEGACY_MODELS: JSON.stringify([model, "m2"]) } : {}) });
    app.config.agents.profiles = [profile]; app.config.agents.default = profile.id;
    app.config.agents.queue = [{ profile: profile.id, model, maxPosition: 2, dailyAfter: 2 }];
    const reset = new Date(Date.now() + 3_600_000).toISOString();
    const previewReset = new Date(Date.now() + 7_200_000).toISOString();
    await run(app.db, "insert into kv(key,value) values('agent_quota',?)", JSON.stringify({ codex: { at: new Date().toISOString(), via: "command", windows: [
      { name: "actual daily", model: model.toLowerCase(), models: [model.toLowerCase()], usedPercent: 0, windowMinutes: 1440, resetsAt: reset },
      { name: "preview daily", model: preview.model, models: [preview.model], usedPercent: 0, windowMinutes: 1440, resetsAt: previewReset },
    ] } }));
    if (oldProbe) await saveProbe(app, profile.id, { at: new Date().toISOString(), agent: "fake", models: [preview.model], efforts: [] });
    const turn = async () => {
      const thread = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal", settings: { profile: profile.id } });
      await addMessage(app, thread.id, "user", "总结");
      const task = await createRun(app, { userId: "owner", kind: "ask", title: "总结", input: { conversationId: thread.id } });
      return threadTurn({ app, run: task, signal: new AbortController().signal, event() {}, output() {} }, thread.id, await threadMessages(app, thread.id), "owner");
    };
    try {
      await markOutOfQuota(app, actual, "actual queue", new Date(), new Date(reset), true, "queue");
      await expect(turn()).rejects.toMatchObject({ kind: "unavailable", model });
      expect(existsSync(log)).toBe(false);
      await clearOutOfQuota(app, `codex|${model}`);
      if (oldProbe) {
        await markOutOfQuota(app, preview, "preview queue", new Date(), new Date(previewReset), true, "queue");
        await noteFailure(app, preview, "queue", "preview cooldown");
      }
      await expect(turn()).rejects.toMatchObject({ kind: "queue", model });
      expect(await queueReport(app, actual)).toMatchObject([{ model, abandonedToday: 1 }]);
      expect(await queueUnavailableReason(app, actual)).toBeNull();
      app.config.agents.queue[0].maxPosition = 3;
      profile.env.FAKE_QUEUE = "1";
      expect((await turn()).profileId).toBe(profile.id);
      if (oldProbe) {
        expect(await downReason(app, preview)).toBe("preview cooldown");
        app.config.agents.routing.automatic = true;
        app.config.agents.routing.candidates = [model, "M-1", "M1", preview.model].map(model => ({ profile: profile.id, model, when: "日常总结" }));
        expect((await candidateProfiles(app, undefined, "owner")).map(p => p.model)).toEqual([model, "M-1", "M1"]);
        const listing = await callTool({ userId: "owner", app, actor: "agent", tools: new Set(["list_ai_backends"]), runId: null, spaceId: "personal", spaces: ["personal"] }, "list_ai_backends", { profile: profile.id });
        expect(listing.isError, listing.text).toBe(false);
        const rows = JSON.parse(listing.text).backends[0].models;
        expect(rows.find((p: { model: string }) => p.model === model).unavailable).toBeUndefined();
        expect(rows.find((p: { model: string }) => p.model === preview.model).unavailable).toBe("preview queue");
      }
      expect(await downReason(app, actual)).toBeNull();
      app.config.agents.queue[0].maxPosition = 2;
      // Long enough to be given up while it still queues.
      profile.env.FAKE_QUEUE = "3000";
      await expect(turn()).rejects.toMatchObject({ kind: "queue", model });
      expect(await queueReport(app)).toEqual([expect.objectContaining({ source: "codex", model, abandonedToday: 2, until: reset })]);
      await expect(turn()).rejects.toMatchObject({ kind: "unavailable", model });
      if (oldProbe) {
        expect(await excluded(app, { ...profile, model: "M-1" })).toBe(true);
        expect(await excluded(app, { ...profile, model: "M1" })).toBe(true);
        expect(await downReason(app, { ...profile, model: "M-1" })).toMatch(/排队/);
        expect(await candidateProfiles(app, undefined, "owner")).toEqual([]);
      }
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(3);
      await clearOutOfQuota(app, `codex|${model}`);
      expect(await queueReport(app)).toEqual([]);
      if (oldProbe) {
        expect((await candidateProfiles(app, undefined, "owner")).map(p => p.model)).toEqual([model, "M-1", "M1"]);
        expect(await queueUnavailableReason(app, preview)).toContain("preview queue");
      }
      profile.env.FAKE_QUEUE = "1";
      app.config.agents.queue[0].maxPosition = 3;
      expect((await turn()).profileId).toBe(profile.id);
    } finally { await releaseAll(); app.db.close(); }
  }, 30_000);

  it("splits a reported effort suffix only when it is known and the full ID is not offered", async () => {
    const app = await testApp();
    const profile = { ...fake("queued", false), model: undefined, effort: "high",
      env: { FAKE_MODE: "thread", FAKE_LEGACY: "1", FAKE_DEFAULT_MODEL: "vendor/m1", FAKE_CURRENT_MODEL: "vendor/m1/high", FAKE_LEGACY_MODELS: '["vendor/m1"]' } };
    try {
      expect((await runAcp(profile, { app, cwd: process.cwd(), prompt: "hi", strictSelection: { effort: true } }, () => {})).model).toBe("vendor/m1");
      profile.env.FAKE_LEGACY_MODELS = '["vendor/m1/high"]';
      expect((await runAcp({ ...profile, effort: undefined }, { app, cwd: process.cwd(), prompt: "hi" }, () => {})).model).toBe("vendor/m1/high");
      profile.env.FAKE_CURRENT_MODEL = "vendor/m1/variant";
      expect((await runAcp({ ...profile, effort: undefined }, { app, cwd: process.cwd(), prompt: "hi" }, () => {})).model).toBe("vendor/m1/variant");
    } finally { app.db.close(); }
  });

  it("keeps an empty model key when the backend does not report a model ID", async () => {
    const app = await testApp();
    const profile = { ...fake("queued"), model: undefined, env: { FAKE_MODE: "thread", FAKE_TRAE: "1", FAKE_NO_MODELS: "1", FAKE_QUEUE: "3000" } };
    app.config.agents.queue = [{ profile: profile.id, maxPosition: 2 }];
    try {
      await expect(runAcp(profile, { app, cwd: process.cwd(), prompt: "hi" }, () => {})).rejects.toMatchObject({ kind: "queue" });
      expect(await queueReport(app)).toMatchObject([{ source: profile.id, model: "", abandonedToday: 1 }]);
    } finally { app.db.close(); }
  });

  it("keeps queue time out of idle time and accepts a position equal to the limit", async () => {
    const app = await testApp();
    const profile = { ...fake("queued"), idleTimeoutMs: 2000 };
    app.config.agents.queue = [{ profile: profile.id, maxPosition: 3, maxWaitSeconds: 5 }];
    try {
      expect((await runAcp(profile, { app, cwd: process.cwd(), prompt: "hi" }, () => {})).text).toBe("queued-ok m1");
      expect(await queueReport(app)).toEqual([]);
    } finally { app.db.close(); }
  });

  it("continues an explicitly selected conversation on its existing fallback chain after queue abandonment", async () => {
    const app = await testApp(); app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles = [fake("queued"), fake("spare", false)];
    app.config.agents.default = "queued";
    app.config.agents.fallback = [{ profile: "spare" }];
    app.config.agents.queue = [{ profile: "queued", maxPosition: 2 }];
    const thread = await createThread(app, { userId: "owner", channel: "web", spaceId: "personal", settings: { profile: "queued", model: "m1" } });
    await addMessage(app, thread.id, "user", "总结");
    const run = await createRun(app, { userId: "owner", kind: "ask", title: "总结", input: { conversationId: thread.id } });
    try {
      const result = await threadTurn({ app, run, signal: new AbortController().signal, event() {}, output() {} }, thread.id, await threadMessages(app, thread.id), "owner");
      expect(result.profileId).toBe("spare");
      expect((await getThread(app, thread.id)).settings.profile).toBe("queued");
      expect((await queueReport(app))[0].abandonedToday).toBe(1);
    } finally { app.db.close(); }
  }, 30_000);
});
