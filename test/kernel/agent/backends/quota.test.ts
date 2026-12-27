import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { runEvents, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { getThread, updateThread } from "../../../../src/kernel/agent/session/threads.ts";
import { boot } from "../../../../src/main.ts";
import { reconcileAccountQuota, outOfQuotaUntil, clearOutOfQuota, dailyCapReached, excluded, isQuotaMessage, markOutOfQuota, outOfQuotaList, perDayOf, quotaResetAt, usedToday, msSinceMidnight } from "../../../../src/kernel/agent/backends/capacity.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { run, dbTurn } from "../../../../src/core/db.ts";
import { isRetryableAgentError, runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { allProfiles } from "../../../../src/core/config.ts";
import type { AgentEvent } from "../../../../src/kernel/agent/types.ts";
import { testApp, readyHome } from "../../../helpers.ts";

describe("usage quota", () => {
  it("reads when the quota resets from the provider's message", () => {
    const at = new Date(2026, 10, 4, 10, 30);
    expect(quotaResetAt("You've hit your usage limit. … try again at 2:36 PM.", at)).toEqual(new Date(2026, 10, 4, 14, 36));
    // Earlier than now: tomorrow.
    expect(quotaResetAt("try again at 9:05 AM.", at)).toEqual(new Date(2026, 10, 5, 9, 5));
    expect(quotaResetAt("try again at Nov 6th, 2026 2:36 PM.", at)).toEqual(new Date(2026, 10, 6, 14, 36));
    expect(quotaResetAt("try again in 2 hours 5 minutes.", at)).toEqual(new Date(2026, 10, 4, 12, 35));
    expect(quotaResetAt("⚠ Individual quota reached. Resets in 1h9m34s.", at)).toEqual(new Date(2026, 10, 4, 11, 39, 34));
    // Nothing usable: an hour.
    expect(quotaResetAt("You've hit your usage limit.", at)).toEqual(new Date(2026, 10, 4, 11, 30));
    expect(isRetryableAgentError(new Error("Internal error：{\"codexErrorInfo\":\"usageLimitExceeded\"}"))).toBe(true);
  });

  it.each([
    ["2026-03-08T06:30:00Z", "2026-03-09T04:00:00Z", 23],
    ["2026-11-01T04:30:00Z", "2026-11-02T05:00:00Z", 25],
  ] as const)("uses the local day across a clock change starting at %s", (at, reset, hours) => {
    const zone = "America/New_York";
    expect(quotaResetAt("daily limit reached", new Date(at), zone)).toEqual(new Date(reset));
    expect(msSinceMidnight(zone, Date.parse(reset) - 1)).toBe(hours * 3_600_000 - 1);
    expect(quotaResetAt("weekly limit · resets 9pm", new Date(at), zone)).toEqual(new Date(Date.parse(reset) - 3 * 3_600_000));
  });

  it("a fresh Codex reading releases only an older account hold", async () => {
    const app = await testApp();
    const p = allProfiles(app.config).find(p => p.id === "codex")!;
    const now = Date.now(), at = new Date(now - 1000), until = new Date(now + 3600_000);
    const open = { name: "7d", usedPercent: 0, resetsAt: new Date(now + 7 * 86400_000).toISOString() };
    await markOutOfQuota(app, p, "spent", at, until, false);
    for (const windows of [[], [{ ...open, model: "other" }], [open, { ...open, usedPercent: 100 }], [{ ...open, resetsAt: at.toISOString() }]]) {
      await reconcileAccountQuota(app, p, now, windows);
      expect(await outOfQuotaUntil(app, p)).toBe(until.toISOString());
    }
    await reconcileAccountQuota(app, p, now - 2000, [open]);
    expect(await outOfQuotaUntil(app, p)).toBe(until.toISOString());
    const queued = { ...p, model: "queued" }, limited = { ...p, model: "limited" };
    await markOutOfQuota(app, queued, "queue", at, until, true, "queue");
    await markOutOfQuota(app, limited, "model", at, until, true);
    await reconcileAccountQuota(app, p, now, [open]);
    expect(await outOfQuotaUntil(app, p)).toBeNull();
    for (const model of [queued, limited]) expect(await outOfQuotaUntil(app, model)).toBe(until.toISOString());
  });

  it("leaves out only the model whose own daily limit was reached, until the owner's next midnight", async () => {
    const app = await testApp();
    app.config.timezone = "Asia/Shanghai";
    const base = { transport: "acp" as const, command: "x", args: [], env: {}, idleTimeoutMs: 1000 };
    const big = { ...base, id: "acct", model: "big-model" };
    const small = { ...base, id: "acct", model: "small-model" };
    for (const text of ["Daily limit reached for this model", "该模型今日额度已用完，请明天再试", "今日调用次数已达上限", "model big-model: per-day quota exhausted"]) expect(isQuotaMessage(text)).toBe(true);
    expect(isQuotaMessage("rate limit, slow down")).toBe(false);
    // Claude's plan limits come as the turn's text.
    for (const text of ["You've hit your weekly limit · resets 9pm (Asia/Shanghai)", "5-hour limit reached ∙ resets 2am", "Opus weekly limit reached ∙ resets Oct 9, 10am"]) expect(isQuotaMessage(text)).toBe(true);
    const evening = new Date("2026-12-15T03:24:00Z");
    expect(quotaResetAt("You've hit your weekly limit · resets 9pm (Asia/Shanghai)", evening).toISOString()).toBe("2026-12-15T13:00:00.000Z");
    expect(quotaResetAt("5-hour limit reached ∙ resets 2:30am", evening, "Asia/Shanghai").toISOString()).toBe("2026-12-15T18:30:00.000Z");
    // 2026-11-10 15:00 in Shanghai (07:00 UTC): the day ends at 16:00 UTC.
    const at = new Date(Date.UTC(2026, 10, 10, 7, 0));
    expect(quotaResetAt("该模型今日额度已用完", at, "Asia/Shanghai").toISOString()).toBe("2026-11-10T16:00:00.000Z");
    // A time in the message still wins.
    expect(quotaResetAt("daily limit reached, try again in 2 hours", at, "Asia/Shanghai").toISOString()).toBe("2026-11-10T09:00:00.000Z");
    await markOutOfQuota(app, big, "该模型今日额度已用完");
    expect(await excluded(app, big)).toBe(true);
    expect(await excluded(app, small)).toBe(false);
    expect((await outOfQuotaList(app))[0]).toMatchObject({ source: "acct|big-model", account: "acct", model: "big-model" });
    await clearOutOfQuota(app, "acct|big-model");
    expect(await excluded(app, big)).toBe(false);
  });

  it("keeps a model under the owner's own cap per day, counted from the runs that used it today", async () => {
    const app = await testApp();
    app.config.timezone = "Asia/Shanghai";
    app.config.agents.profiles.push({ id: "acct", name: "acct", transport: "acp", command: "x", args: [], env: {}, idleTimeoutMs: 1000, model: "big-model" });
    app.config.agents.capacity.limits = [{ profile: "acct", model: "big-model", max: 3, perDay: 2 }];
    const big = allProfiles(app.config).find((p) => p.id === "acct")!;
    expect(perDayOf(app, big)).toBe(2);
    const now = Date.now();
    for (let i = 0; i < 2; i++) {
      const r = await dbTurn(async () => {
        const r = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: `第 ${i} 次`, input: {} });
        await run(app.db, "update runs set ai = ?, started_at = ? where id = ?", JSON.stringify({ profile: "acct", model: "big-model" }), new Date(now - 1000).toISOString(), r.id);
        return r;
      });
    }
    expect(await usedToday(app, big, now)).toBe(2);
    expect(await dailyCapReached(app, big, now)).toContain("每天 2 次");
    expect(await excluded(app, big)).toBe(true);
    // Even a fresh cache entry from just before midnight belongs to yesterday.
    const midnight = quotaResetAt("daily limit", new Date(now), app.config.timezone).getTime();
    expect(await usedToday(app, big, midnight - 1)).toBe(2);
    expect(await usedToday(app, big, midnight)).toBe(0);
    // Another model of the same backend is not capped.
    expect(await excluded(app, { ...big, model: "small-model" })).toBe(false);
  });

  it("moves a run to the fallback when the account is out of quota, and leaves the account out until it resets", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    const agent = (id: string, env: Record<string, string>) => app.config.agents.profiles.push({ id, name: id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", ...env }, idleTimeoutMs: 60000, model: "m1" });
    agent("spent", { FAKE_QUOTA: "1" });
    agent("spare", {});
    app.config.agents.default = "spent";
    app.config.agents.fallback = [{ profile: "spare" }];
    const events: AgentEvent[] = [];
    const first = await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结一下", onEvent: (e) => events.push(e) });
    expect(first.profileId).toBe("spare");
    expect(events.some((e) => e.type === "status" && /spent 的额度用完了/.test(e.text))).toBe(true);
    const spent = allProfiles(app.config).find((p) => p.id === "spent")!;
    expect(await excluded(app, spent)).toBe(true);
    expect((await outOfQuotaList(app))[0]).toMatchObject({ source: "spent" });
    expect(Date.parse((await outOfQuotaList(app))[0].until) - Date.now()).toBeGreaterThan(110 * 60_000);
    // The next run goes to the fallback directly, without trying the spent account again.
    const later: AgentEvent[] = [];
    expect((await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "再总结", onEvent: (e) => later.push(e) })).profileId).toBe("spare");
    expect(later.some((e) => e.type === "status" && /额度用完了/.test(e.text))).toBe(false);
    await clearOutOfQuota(app, "spent");
    expect(await excluded(app, spent)).toBe(false);
  }, 60_000);

  it("hands a request the provider's safeguards declined to the next backend, without setting the first aside", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    const agent = (id: string, env: Record<string, string>) => app.config.agents.profiles.push({ id, name: id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", ...env }, idleTimeoutMs: 60000, model: "m1" });
    agent("guarded", { FAKE_REFUSAL: "1" });
    agent("spare", {});
    app.config.agents.default = "guarded";
    app.config.agents.fallback = [{ profile: "spare" }];
    const events: AgentEvent[] = [];
    const r = await runRole(app, { role: "summarizer", spaceId: "personal", runId: null, task: "总结一下", onEvent: (e) => events.push(e) });
    expect(r.profileId).toBe("spare");
    expect(r.text).not.toMatch(/API Error|safeguards/);
    expect(events.some((e) => e.type === "status" && /guarded 触发了风控.*竞品模型/.test(e.text) && /改用 spare/.test(e.text))).toBe(true);
    expect(await excluded(app, allProfiles(app.config).find((p) => p.id === "guarded")!)).toBe(false);
    expect(await outOfQuotaList(app)).toEqual([]);
  }, 60_000);

  it("answers a conversation turn the safeguards declined on the fallback and says so under the answer", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-quota-"));
    const agent = (id: string, env: Record<string, string>) => ({ id, name: id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", ...env } });
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "guarded", fallback: [{ profile: "spare" }], profiles: [agent("guarded", { FAKE_REFUSAL: "1" }), agent("spare", {})] } }));
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    try {
      const { runId } = await receive(app, { userId: "owner", channel: "web", chatId: "refusal", text: "你好", mergeMs: 0 });
      const r = await waitForRun(app, runId!);
      expect(r.error).toBeNull();
      expect(r.ai?.profile).toBe("spare");
      const answer = String(r.output.answer);
      expect(answer).not.toMatch(/API Error/);
      expect(answer).toMatch(/（guarded 触发了风控，拒绝回答这次请求（判定可能违反提供方关于开发竞品模型的条款），这次改由 spare 回答。）$/);
    } finally {
      await releaseAll();
      await server.close();
    }
  }, 60_000);

  it("switches backend on an unconfirmed remote turn and warns the next agent", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-remote-timeout-"));
    const agent = (id: string, env = {}) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", ...env } });
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "remote", fallback: [{ profile: "spare" }], profiles: [agent("remote", { FAKE_REMOTE_TIMEOUT: "1" }), agent("spare", { FAKE_PROMPT_LOG: join(home, "spare.log") })] } }));
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    try {
      const { runId } = await receive(app, { userId: "owner", channel: "web", chatId: "remote", text: "继续查询", mergeMs: 0 });
      const result = await waitForRun(app, runId!);
      expect(result.error).toBeNull();
      expect(result.ai?.profile).toBe("spare");
      expect(result.status, JSON.stringify(result.output)).toBe("done");
      expect(readFileSync(join(home, "spare.log"), "utf8")).toContain("上一个远端任务可能仍在运行");
      expect(await outOfQuotaList(app)).toEqual([]);
    } finally {
      await releaseAll();
      await server.close();
    }
  }, 60_000);

  it.each(["1", "text", "text-split"])("answers a conversation turn on the fallback (%s quota signal), and starts the next turn there", async (quotaSignal) => {
    const home = mkdtempSync(join(tmpdir(), "omem-quota-"));
    const agent = (id: string, env: Record<string, string>) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", ...env } });
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "spent", fallback: [{ profile: "spare" }], profiles: [agent("spent", { FAKE_QUOTA: quotaSignal }), agent("spare", {})] } }));
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    try {
      const turn = async (text: string) => {
        const { runId } = await receive(app, { userId: "owner", channel: "web", chatId: "quota", text, mergeMs: 0 });
        const r = await waitForRun(app, runId!);
        expect(r.error).toBeNull();
        expect(r.ai?.profile).toBe("spare");
        expect(JSON.parse(String(r.output.answer)).msgs).toContain(text);
        return (await runEvents(app, runId!)).filter((e) => e.type === "status").map((e) => String((e.data as { text?: string }).text ?? ""));
      };
      const first = await turn("你好");
      expect(first.some((t) => /spent 的额度用完了/.test(t))).toBe(true);
      expect(first.some((t) => /改用 spare/.test(t))).toBe(true);
      expect((await outOfQuotaList(app))[0]).toMatchObject({ source: "spent" });
      await releaseAll();
      const second = await turn("再问一句");
      expect(second.some((t) => /额度用完了/.test(t))).toBe(false);
    } finally {
      await releaseAll();
      await server.close();
    }
  }, 60_000);

  it.each(["auto", "pinned", "no alternative"])("checks cached quota before continuing an existing conversation (%s)", async (selection) => {
    const home = mkdtempSync(join(tmpdir(), "omem-quota-"));
    const agent = (id: string) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread" } });
    const primary = { ...agent("primary"), source: "antigravity", model: "m1" };
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: {
      default: "primary", profiles: [primary, agent("spare")], routing: { automatic: false }, capacity: { quotaAvoidAbove: 95 },
    } }));
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    try {
      const turn = async (text: string) => {
        const { runId, thread } = await receive(app, { userId: "owner", channel: "web", chatId: "quota-continue", text, mergeMs: 0 });
        const result = await waitForRun(app, runId!);
        expect(result.error).toBeNull();
        return { result, threadId: thread.id, answer: JSON.parse(String(result.output.answer)), events: await runEvents(app, runId!) };
      };
      const setQuota = async (usedPercent: number) => {
        const at = new Date().toISOString();
        const windows = [{ name: "Gemini Models · 5h", models: ["m1"], usedPercent }];
        await run(app.db, "insert or replace into kv(key,value) values ('agent_quota', ?)", JSON.stringify({ antigravity: { at, via: "antigravity-usage", windows } }));
      };
      await setQuota(62);
      const first = await turn("第一轮");
      expect(first.result.ai?.profile).toBe("primary");
      const settings = (await getThread(app, first.threadId)).settings;
      await updateThread(app, first.threadId, { settings: selection === "pinned" ? { ...settings, profile: "primary" } : { ...settings, auto: { profile: "primary", model: "m1" } } });
      if (selection !== "no alternative") app.config.agents.default = "spare";
      await setQuota(97.6);
      const next = await turn("继续核对");
      if (selection === "auto") {
        expect(next.result.ai?.profile).toBe("spare");
        expect(next.answer).toMatchObject({ cold: true, turn: 1 });
        expect(next.events.find((event) => event.type === "status" && "failover" in (event.data as object))?.data)
          .toMatchObject({ failover: { why: "Gemini Models · 5h 已用 98%" } });
        expect((await turn("再次追问")).answer.session).toBe(next.answer.session);
      } else {
        expect(next.result.ai?.profile).toBe("primary");
        expect(next.answer).toMatchObject({ session: first.answer.session, turn: 2 });
      }
    } finally {
      await releaseAll();
      await server.close();
    }
  }, 60_000);
});
