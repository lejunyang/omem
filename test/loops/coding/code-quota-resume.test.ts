import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { clearOutOfQuota, outOfQuotaUntil } from "../../../src/kernel/agent/backends/capacity.ts";
import { setWorkAI } from "../../../src/loops/coding/code-loop.ts";
import { CodingStopped, type QuotaWait } from "../../../src/loops/coding/code-recovery.ts";
import { addCodeNote } from "../../../src/loops/coding/code-steer.ts";
import { QUOTA_WAITS } from "../../../src/loops/coding/code-stops.ts";
import { codeWork } from "../../../src/loops/coding/tasks/code-works.ts";
import * as dispatch from "../../../src/kernel/agent/run/dispatch.ts";
import { retryRun } from "../../../src/kernel/agent/run/retry.ts";
import { __testHandlers, addRunEvent, createRun, getRun, queueReason, ResumeRunAt, runEvents, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { runRole } from "../../../src/kernel/agent/run/runner.ts";
import { agentRunError, type AgentEvent } from "../../../src/kernel/agent/types.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { all, one, run, dbLater } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { OWNER } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

/** What Codex says when the plan's quota is spent. */
const SPENT = "You've hit your usage limit. Visit https://example.com/usage to purchase more credits or try again in 2 hours.";
const spentError = () => agentRunError(SPENT, "quota");

afterEach(() => vi.restoreAllMocks());

describe("a coder whose quota is spent: the other models (agents.autoAdvance.codeOnQuota = switch)", () => {
  /** Three models in three tiers (alpha strong, beta standard, gamma cheap) and one in none, the delegation named for the strong one; `spent` have no quota left. */
  async function setup(spent: string[], named = "alpha") {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.profiles.push(...["alpha", "beta", "gamma", "loose"].map(id => agentProfileSchema.parse({ id, transport: "acp", command: process.execPath, model: id })));
    app.config.agents.tiers = { cheap: { profile: "gamma" }, standard: { profile: "beta" }, strong: { profile: "alpha" } };
    // The static order names the weakest first: what takes over goes by tier, not by this.
    app.config.agents.fallback = [{ profile: "loose" }, { profile: "gamma" }, { profile: "beta" }];
    const root = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "示例编码" });
    const backend = vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, profile) => {
      if (spent.includes(profile.id)) throw spentError();
      return { text: "继续完成", agent: profile.id, stopReason: "end_turn" };
    });
    const events: AgentEvent[] = [];
    /** `session`: the session and AI the round's last turn ran in (code.ts keeps them for the next). */
    const code = (quotaSwitch: boolean, session?: { id: string; profile: string; model?: string }) => runRole(app, { role: "coder", task: "这一轮的任务", runId: root.id, spaceId: "personal", onEvent: e => events.push(e),
      ...(session ? { resumeSessionId: session.id } : {}),
      codingRecovery: { freshTask: () => "已有提交和修改项状态", onSession: () => {}, quotaSwitch, ...(session ? { resumeAI: { profile: session.profile, model: session.model ?? session.profile } } : {}) }, execution: { profile: named, source: "user", reason: "本人指定" } });
    return { app, backend, events, code, close: () => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } };
  }

  it("stays stopped without the setting, and says when the quota is due back", async () => {
    const t = await setup(["alpha"]);
    try {
      const error = await t.code(false).catch(e => e);
      expect(error).toBeInstanceOf(CodingStopped);
      expect(error.message).toContain("不低于原编码档位");
      // “try again in 2 hours”, as the host recorded it for the account.
      expect(error.quotaBackAt).toBe(await outOfQuotaUntil(t.app, t.app.config.agents.profiles.find(p => p.id === "alpha")!));
      expect(Date.parse(error.quotaBackAt) - Date.now()).toBeGreaterThan(110 * 60_000);
      expect(t.backend.mock.calls.map(([, p]) => p.id)).toEqual(["alpha"]);
    } finally { t.close(); }
  });

  it("moves on to the strongest tier left, told what the round already did, and marks the move as below the floor", async () => {
    const t = await setup(["alpha"]);
    try {
      await expect(t.code(true)).resolves.toMatchObject({ profileId: "beta" });
      expect(t.backend.mock.calls.map(([, p]) => p.id)).toEqual(["alpha", "beta"]);
      // The one taking over starts a session of its own from the round's progress, like any backend taking over coding.
      expect(t.backend.mock.calls[1][2]).toMatchObject({ resumeSessionId: undefined, prompt: expect.stringContaining("已有提交和修改项状态") });
      const moved = t.events.filter(e => e.type === "status" && e.failover);
      expect(moved).toHaveLength(1);
      expect(moved[0]).toMatchObject({ failover: { belowFloor: "quota", to: expect.stringContaining("beta") } });
      expect(t.events.some(e => e.type === "status" && e.text.includes("按设置改用其余可用的模型"))).toBe(true);

      // The next turn finds the named AI still spent: straight on, nothing sent to it.
      t.backend.mockClear();
      await expect(t.code(true)).resolves.toMatchObject({ profileId: "beta" });
      expect(t.backend.mock.calls.map(([, p]) => p.id)).toEqual(["beta"]);
      // …and a later turn goes on in the session of the model that took over, while the quota is still out.
      t.backend.mockClear();
      await expect(t.code(true, { id: "beta-session", profile: "beta" })).resolves.toMatchObject({ profileId: "beta" });
      expect(t.backend.mock.calls.map(([, p, req]) => [p.id, req.resumeSessionId])).toEqual([["beta", "beta-session"]]);
      // The quota is back: the named AI again, in a session of its own (the weaker model's is not for it).
      await clearOutOfQuota(t.app, "alpha");
      t.backend.mockClear();
      t.backend.mockImplementation(async (_app, profile) => ({ text: "继续完成", agent: profile.id, stopReason: "end_turn" }));
      await expect(t.code(true, { id: "beta-session", profile: "beta" })).resolves.toMatchObject({ profileId: "alpha" });
      expect(t.backend.mock.calls.map(([, p, req]) => [p.id, req.resumeSessionId])).toEqual([["alpha", undefined]]);
    } finally { t.close(); }
  });

  it("stops when the others are spent too, with the earliest time any of them is back", async () => {
    const t = await setup(["alpha", "beta", "gamma", "loose"]);
    try {
      const error = await t.code(true).catch(e => e);
      expect(error).toBeInstanceOf(CodingStopped);
      expect(error.message).toContain("其余可用的模型也试过了");
      expect(error.quotaBackAt).toBeTruthy();
      // By tier, then what is in none.
      expect(t.backend.mock.calls.map(([, p]) => p.id)).toEqual(["alpha", "beta", "gamma", "loose"]);
    } finally { t.close(); }
  });

  it("moves on the same way when the queues of the coder's tier are full, and not without the setting", async () => {
    const t = await setup([]);
    try {
      t.backend.mockImplementation(async (_app, profile) => {
        if (profile.id === "alpha") throw agentRunError("TraeX (ACP) · alpha 排队第 190 位 / 已等 300 秒，换备选", "queue");
        return { text: "继续完成", agent: profile.id, stopReason: "end_turn" };
      });
      await expect(t.code(true)).resolves.toMatchObject({ profileId: "beta" });
      expect(t.backend.mock.calls.map(([, p]) => p.id)).toEqual(["alpha", "beta"]);
      expect(t.events.find(e => e.type === "status" && e.failover)).toMatchObject({ failover: { belowFloor: "busy" } });
      expect(t.events.some(e => e.type === "status" && e.text.startsWith("排队太久，没有不低于原编码档位的后端可换"))).toBe(true);
      t.backend.mockClear();
      const error = await t.code(false).catch(e => e);
      expect(error).toBeInstanceOf(CodingStopped);
      expect(error.message).toContain("不降档");
    } finally { t.close(); }
  });

  it("counts the same model on another backend as the coder's own tier", async () => {
    const t = await setup(["alpha"]);
    try {
      // Another backend serving alpha's model, spelled its own way: it is not weaker, so it takes over without the setting.
      t.app.config.agents.profiles.push(agentProfileSchema.parse({ id: "relay", transport: "acp", command: process.execPath, model: "ALPHA" }));
      t.app.config.agents.fallback = [{ profile: "relay" }];
      await expect(t.code(false)).resolves.toMatchObject({ profileId: "relay" });
      expect(t.events.find(e => e.type === "status" && e.failover)).not.toMatchObject({ failover: { belowFloor: expect.anything() } });
    } finally { t.close(); }
  });

  it("goes back to the named AI once it can take the round, though the one that took over serves the same model", async () => {
    const t = await setup(["alpha"]);
    try {
      t.app.config.agents.profiles.push(agentProfileSchema.parse({ id: "relay", transport: "acp", command: process.execPath, model: "ALPHA" }));
      t.app.config.agents.fallback = [{ profile: "relay" }];
      await expect(t.code(false)).resolves.toMatchObject({ profileId: "relay" });
      // While the named one's quota is out, the next round goes on in the session that took over.
      t.backend.mockClear();
      await expect(t.code(false, { id: "relay-session", profile: "relay", model: "ALPHA" })).resolves.toMatchObject({ profileId: "relay" });
      expect(t.backend.mock.calls.map(([, p, req]) => [p.id, req.resumeSessionId])).toEqual([["relay", "relay-session"]]);
      // It is back: the named AI in a new session, said so in the run.
      await clearOutOfQuota(t.app, "alpha");
      t.backend.mockClear();
      t.backend.mockImplementation(async (_app, profile) => ({ text: "继续完成", agent: profile.id, stopReason: "end_turn" }));
      await expect(t.code(false, { id: "relay-session", profile: "relay", model: "ALPHA" })).resolves.toMatchObject({ profileId: "alpha" });
      expect(t.backend.mock.calls.map(([, p, req]) => [p.id, req.resumeSessionId])).toEqual([["alpha", undefined]]);
      expect(t.events.some(e => e.type === "status" && e.text.includes("回到本人指定的 AI"))).toBe(true);
    } finally { t.close(); }
  });

  it("leaves the choice alone when the owner said a named AI is never replaced", async () => {
    const t = await setup(["alpha"]);
    try {
      t.app.config.agents.routing.pinnedFallback = "never";
      await expect(t.code(true)).rejects.toBeInstanceOf(CodingStopped);
      expect(t.backend.mock.calls.map(([, p]) => p.id)).toEqual(["alpha"]);
    } finally { t.close(); }
  });
  it("counts a group named for the coding, all of it spent, as a stop on that quota", async () => {
    const t = await setup(["alpha"], "strong");
    try {
      // The first turn finds the group's one member and spends it; the next finds the group empty.
      await expect(t.code(false)).rejects.toBeInstanceOf(CodingStopped);
      const error = await t.code(false).catch(e => e);
      expect(error).toBeInstanceOf(CodingStopped);
      expect(error.message).toContain("AI 组 strong 没有符合规则的可用后端");
      expect(error.quotaBackAt).toBe(await outOfQuotaUntil(t.app, t.app.config.agents.profiles.find(p => p.id === "alpha")!));
    } finally { t.close(); }
  });
});

describe("a delegation whose coder ran out of quota", () => {
  type T = Awaited<ReturnType<typeof start>>;
  /** A task-driven delegation in a repository, its coder on an account of its own (`coder-ai`); everything else on `fake`. */
  async function start(mode: "stop" | "wait" | "switch") {
    const app = await testApp();
    const fake = (id: string) => agentProfileSchema.parse({ id, name: id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "tasks" }, idleTimeoutMs: 60000 });
    app.config.agents.profiles.push(fake("fake"), fake("coder-ai"));
    app.config.agents.default = "fake";
    app.config.agents.roles = { coder: "coder-ai" };
    app.config.agents.autoAdvance.codeOnQuota = mode;
    const dir = mkdtempSync(join(tmpdir(), "omem-quota-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    const server = await startServer(app, { port: 0, quiet: true });
    // The real fake agent codes, except while the coder's account is spent.
    const state = { spent: true };
    const real = dispatch.runBackend;
    const backend = vi.spyOn(dispatch, "runBackend").mockImplementation(async (a, profile, ...rest) => {
      if (profile.id === "coder-ai" && state.spent) throw spentError();
      return real(a, profile, ...rest);
    });
    const r = await createRun(app, { kind: "code", spaceId: "shop-api", title: "退款金额", input: { task: "退款只按未发货的行计算", repos: ["shop-api"], taskMode: true }, userId: OWNER });
    /** One turn of the worker on the round: the handler's result, or the time it put itself back in the queue for. */
    const turn = async (): Promise<{ out?: Record<string, unknown>; resumeAt?: string; error?: Error }> => {
      await run(app.db, "update runs set status = 'running', not_before = null where id = ?", r.id);
      const at = await getRun(app, r.id);
      try {
        const out = await __testHandlers.get("code")!({ app, run: at, signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, r.id, type, data)), output: (data) => setRunOutput(app, r.id, data) }) as Record<string, unknown>;
        await setRunOutput(app, r.id, out ?? {});
        await run(app.db, "update runs set status = 'done' where id = ?", r.id);
        return { out };
      } catch (error) {
        if (error instanceof ResumeRunAt) {
          await run(app.db, "update runs set status = 'queued', not_before = ? where id = ?", error.at, r.id);
          return { resumeAt: error.at };
        }
        await run(app.db, "update runs set status = 'failed', error = ? where id = ?", (error as Error).message, r.id);
        return { error: error as Error };
      }
    };
    const notes = () => all<{ id: string; title: string; body: string; replaces: string | null; urgency: string | null; tone: string | null }>(app.db,
      "select id, title, body, json_extract(context, '$.replaces') replaces, json_extract(context, '$.urgency') urgency, json_extract(context, '$.tone') tone from notifications order by rowid");
    const waiting = async () => (await getRun(app, r.id)).output.quotaWait as QuotaWait | null | undefined;
    const notBefore = async () => (await one<{ not_before: string | null }>(app.db, "select not_before from runs where id = ?", r.id))!.not_before;
    return { app, r, state, backend, turn, notes, waiting, notBefore, close: async () => { await server.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); } };
  }
  const coderCalls = (t: T) => t.backend.mock.calls.filter(([, p, req]) => p.id === "coder-ai" && (req as { hostSlot?: string }).hostSlot === "coder").length;

  it("waits in the queue until the quota resets and goes on by itself; the owner's word ends the wait early", async () => {
    const t = await start("wait");
    try {
      // The coder's first prompt is refused: the round is back in the queue for when the account resets, not failed.
      const first = await t.turn();
      expect(first.resumeAt).toBeTruthy();
      expect(Date.parse(first.resumeAt!) - Date.now()).toBeGreaterThan(110 * 60_000);
      expect(await t.waiting()).toMatchObject({ tries: 1, until: first.resumeAt });
      expect(await getRun(t.app, t.r.id)).toMatchObject({ status: "queued", error: null });
      expect(await queueReason(t.app, await getRun(t.app, t.r.id))).toContain("等 AI 额度恢复");
      expect(await codeWork(t.app, t.r.id)).toMatchObject({ stage: { key: "quota-wait", text: "等额度恢复", group: "active" }, next: { actions: ["retry", "stop"] } });
      expect(await t.notes()).toMatchObject([{ title: "AI 额度用完，等恢复后接着做：退款金额", urgency: "later", tone: null }]);
      expect((await t.notes())[0].body).toContain("额度恢复后自己接着上次的进度做");

      // A restart does not lose the wait: it is the queued round itself.
      const again = await testApp(t.app.home);
      try {
        expect(await one<{ status: string; not_before: string }>(again.db, "select status, not_before from runs where id = ?", t.r.id)).toEqual({ status: "queued", not_before: first.resumeAt });
        expect((await codeWork(again, t.r.id))?.stage.key).toBe("quota-wait");
      } finally { again.db.close(); }

      // The owner presses “接着做” before the time: it tries now, and the count of waits starts again.
      await expect(retryRun(t.app, t.r.id)).resolves.toMatchObject({ id: t.r.id, continued: true });
      expect(Date.parse((await t.notBefore())!)).toBeLessThanOrEqual(Date.now());
      expect(await t.waiting()).toMatchObject({ tries: 0 });
      // Still spent: back to waiting, the same notification brought up to date.
      const second = await t.turn();
      expect(second.resumeAt).toBeTruthy();
      expect(await t.waiting()).toMatchObject({ tries: 1 });
      expect(await t.notes()).toHaveLength(2);
      expect((await t.notes())[1]).toMatchObject({ replaces: (await t.notes())[0].id, urgency: "later" });
      // Words for the coder end the wait too, and reach it when it codes.
      await addCodeNote(t.app, t.r.id, "金额按分计算", OWNER);
      expect(Date.parse((await t.notBefore())!)).toBeLessThanOrEqual(Date.now());

      // The quota is back: the same round codes, is reviewed and goes on as any round does.
      t.state.spent = false;
      await clearOutOfQuota(t.app, "coder-ai");
      const before = coderCalls(t);
      const third = await t.turn();
      expect(third.error).toBeUndefined();
      expect(third.out?.verdict).toBeTruthy();
      expect(coderCalls(t)).toBeGreaterThan(before);
      expect(await t.waiting()).toBeNull();
      expect((await getRun(t.app, t.r.id)).output.coderAI).toMatchObject({ profile: "coder-ai" });
      const coderPrompts = t.backend.mock.calls.filter(([, p]) => p.id === "coder-ai").map(([, , req]) => String((req as { prompt?: string }).prompt));
      expect(coderPrompts.some(p => p.includes("金额按分计算"))).toBe(true);
      // No new ping for going on: the notification that said it waits now says it went on.
      const last = (await t.notes()).findLast(n => !n.title.startsWith("有问题等你回答"));
      expect(last).toMatchObject({ title: "交办接着做了：退款金额", urgency: "silent", replaces: (await t.notes())[1].id });
      expect((await t.notes()).filter(n => n.title.startsWith("AI 额度用完") || n.title.startsWith("交办接着做了"))).toHaveLength(3);
    } finally { await t.close(); }
  }, 180_000);

  it("stops for the owner after waiting a few times in a row for a quota that never came back", async () => {
    const t = await start("wait");
    try {
      for (let i = 1; i <= QUOTA_WAITS; i++) {
        expect((await t.turn()).resumeAt).toBeTruthy();
        expect(await t.waiting()).toMatchObject({ tries: i });
      }
      const last = await t.turn();
      expect(last.error?.message).toContain("usage limit");
      expect((await getRun(t.app, t.r.id)).status).toBe("failed");
      const told = (await t.notes()).at(-1)!;
      expect(told).toMatchObject({ title: "AI 额度用完，交办停下：退款金额", urgency: "normal", tone: "warning", replaces: null });
      expect(told.body).toContain(`已经连着等了 ${QUOTA_WAITS} 次额度恢复都没接上`);
      // From here it is as any failed round: the owner's retry continues it.
      expect((await codeWork(t.app, t.r.id))?.stage.key).toBe("failed");
    } finally { await t.close(); }
  }, 180_000);

  it("takes another AI the owner picks while it waits, in a new session, at once", async () => {
    const t = await start("wait");
    try {
      expect((await t.turn()).resumeAt).toBeTruthy();
      const said = await setWorkAI(t.app, t.r.id, { execution: { profile: "fake", source: "user", reason: "本人指定" } });
      expect(said).toContain("原来在等额度恢复，现在就用它接着做");
      expect((await getRun(t.app, t.r.id)).input.execution).toMatchObject({ profile: "fake" });
      expect(Date.parse((await t.notBefore())!)).toBeLessThanOrEqual(Date.now());
      const next = await t.turn();
      expect(next.error).toBeUndefined();
      expect((await getRun(t.app, t.r.id)).output.coderAI).toMatchObject({ profile: "fake" });
      expect(await t.waiting()).toBeNull();
    } finally { await t.close(); }
  }, 180_000);

  it("stays failed for the owner when the setting says stop", async () => {
    const t = await start("stop");
    try {
      const first = await t.turn();
      expect(first.error).toBeInstanceOf(CodingStopped);
      expect(await t.waiting()).toBeUndefined();
      expect(await t.notes()).toMatchObject([{ title: "AI 额度用完，交办停下：退款金额", urgency: "normal", tone: "warning" }]);
      expect((await t.notes())[0].body).toContain("停着等你，额度恢复后不会自己接着跑");
    } finally { await t.close(); }
  }, 120_000);

  it("goes on with another model inside the same round when set to switch, leaving a trace and no ping", async () => {
    const t = await start("switch");
    try {
      // `fake` is in no tier the coder's AI is in: only the setting lets it take over.
      t.app.config.agents.fallback = [{ profile: "fake" }];
      const first = await t.turn();
      expect(first.error).toBeUndefined();
      expect(first.resumeAt).toBeUndefined();
      expect((await getRun(t.app, t.r.id)).output.coderAI).toMatchObject({ profile: "fake" });
      expect((await runEvents(t.app, t.r.id)).some(e => e.type === "status" && String((e.data as { text?: string }).text).includes("按设置改用其余可用的模型"))).toBe(true);
      const told = (await t.notes()).filter(n => n.title.startsWith("AI 额度用完"));
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ urgency: "silent", tone: null });
      expect(told[0].title).toMatch(/^AI 额度用完，已换成 fake.* 接着做：退款金额$/);
    } finally { await t.close(); }
  }, 180_000);
});
