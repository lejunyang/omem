import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import type { AgentProfile } from "../../../../src/core/config.ts";
import { AiRateLimitWaitExpired, FIRST_TRY_MS } from "../../../../src/kernel/agent/ai/ai-rate-limit.ts";
import { requestModelText } from "../../../../src/kernel/agent/ai/ai-request.ts";
import { acquire, hasRoom, keyPaused, markKeyPaused, markOutOfQuota, outOfQuotaUntil } from "../../../../src/kernel/agent/backends/capacity.ts";
import { agentSend } from "../../../../src/kernel/agent/run/agent-send.ts";
import { decide, DecisionCooling, resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { testApp, testHome, rested, until } from "../../../helpers.ts";

/** A pause that ran out lets one request (or one run) go first; the rest wait for how it went. */
let app: App;
let home: string;

beforeEach(async () => {
  home = await testHome({
    timezone: "Asia/Tokyo",
    agents: { capacity: { perModel: 3 } },
    ai: { providers: [{ id: "demo", kind: "openai" }, { id: "other", kind: "openai" }], decision: { provider: "demo", model: "small" } },
  });
  app = await testApp(home);
  setKey(app.home, "demo", "demo-key");
  setKey(app.home, "other", "other-key");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2026-12-19T10:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
  app.db.close();
});

describe("API key 的暂停到期以后", () => {
  type Call = { reply: (r: Response) => void; fail: (e: Error) => void };
  const calls: Call[] = [];
  const send = () => new Promise<Response>((reply, fail) => calls.push({ reply, fail }));
  const ask = (opts: { deadline?: number } = {}, on = app) => requestModelText(on, on.config.ai.providers[0]!, "image", () => 0, { site: "oneoff", task: "image", ...opts }, send);
  const ok = () => Response.json({ ok: true });
  const daily = () => Response.json({ error: { code: "rate_limit_exceeded", message: "requests per day" } }, { status: 429 });
  beforeEach(async () => {
    calls.length = 0;
    await markKeyPaused(app, "demo", "image", "daily");
    vi.setSystemTime(Date.parse((await keyPaused(app, "demo", "image"))!.until) + 1000);
  });

  it("只发一个，答上了其余的才发", async () => {
    const all = [ask(), ask(), ask(), ask()];
    await until(() => calls.length === 1);
    expect(calls).toHaveLength(1);
    calls[0]!.reply(ok());
    // 并发读取暂停记录，先取得试发资格的可能是任意一个请求。
    expect((await Promise.race(all)).response.ok).toBe(true);
    await until(() => calls.length === 4);
    expect(calls).toHaveLength(4);
    for (const c of calls) c.reply(ok());
    expect((await Promise.all(all))[0].response.ok).toBe(true);
    // It is over: later ones do not wait for each other.
    const later = [ask(), ask()];
    await until(() => calls.length === 6);
    expect(calls).toHaveLength(6);
    for (const c of calls) c.reply(ok());
    await Promise.all(later);
  });

  it("第一个还是被拒：其余一个都不发，按新的暂停返回", async () => {
    const all = [ask(), ask(), ask()];
    await until(() => calls.length === 1);
    calls[0]!.reply(daily());
    const answers = await Promise.all(all);
    expect(calls).toHaveLength(1);
    expect(answers.map(a => a.response.status)).toEqual([429, 429, 429]);
    expect(Date.parse((await keyPaused(app, "demo", "image"))!.until)).toBeGreaterThan(Date.now());
  });

  it("第一个连接断了说明不了什么，换下一个试，仍然一次一个", async () => {
    const first = ask().catch(e => (e as Error).message);
    await until(() => calls.length === 1);
    // Which of these two goes next is open.
    const rest = [ask(), ask()];
    calls[0]!.fail(new Error("连接断开"));
    expect(await first).toBe("连接断开");
    await until(() => calls.length === 2);
    expect(calls).toHaveLength(2);
    calls[1]!.reply(Response.json({ error: { message: "参数不对" } }, { status: 400 }));
    await Promise.race(rest);
    await until(() => calls.length === 3);
    expect(calls).toHaveLength(3);
    calls[2]!.reply(ok());
    await Promise.all(rest);
  });

  it("第一个迟迟没有被拒，算放行；等的时间算在自己的时限里", async () => {
    const first = ask();
    await until(() => calls.length === 1);
    const timers = vi.getTimerCount();
    const all = [first, ask({ deadline: Date.now() + 3000 }).catch(e => e), ask()];
    await until(() => vi.getTimerCount() > timers);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await all[1]).toBeInstanceOf(AiRateLimitWaitExpired);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(FIRST_TRY_MS - 3000);
    await until(() => calls.length === 2);
    expect(calls).toHaveLength(2);
    for (const c of calls) c.reply(ok());
    await Promise.all(all);
  });

  it("重启后照样先发一个", async () => {
    const again = await testApp(home);
    try {
      const all = [ask({}, again), ask({}, again)];
      await until(() => calls.length === 1);
      expect(calls).toHaveLength(1);
      calls[0]!.reply(ok());
      await until(() => calls.length === 2);
      calls[1]!.reply(ok());
      await Promise.all(all);
    } finally { again.db.close(); }
  });

  it("决策请求也一样：第一个被拒后，同一把 key 上等着的都不再发", async () => {
    await markKeyPaused(app, "demo", "small", "quota");
    vi.setSystemTime(Date.parse((await keyPaused(app, "demo", "small"))!.until) + 1000);
    const fetch = vi.fn(async () => Response.json({ error: { code: "insufficient_quota" } }, { status: 429 }));
    setDecisionFetchForTests(fetch);
    const judge = () => decide(app, "项目 A", { type: "yesno", instructions: "要跟进吗？" }, { task: "watch" }).catch(e => e);
    const answers = await Promise.all([judge(), judge(), judge()]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(answers.filter(e => e instanceof DecisionCooling)).toHaveLength(2);
  });
});

describe("Agent 账号的额度恢复以后", () => {
  const profile = (id: string, model = "m1"): AgentProfile => ({ id, transport: "acp", command: id, args: [], env: {}, idleTimeoutMs: 1000, model });
  const a = profile("codex"), b = profile("traex");
  const starts = (n: number, options: AgentProfile[]) => {
    const got: { index: number; release: () => void }[] = [], said: string[] = [];
    for (let i = 0; i < n; i++) void acquire(app, options, { runId: `r${i}`, onWait: t => said.push(t) }).then(s => got.push(s));
    return { got, said };
  };
  beforeEach(async () => {
    const until = await markOutOfQuota(app, a, "You've hit your usage limit");
    vi.setSystemTime(until.getTime() + 1000);
  });

  it("先放一个运行，它的模型开始干活后其余的才开始", async () => {
    const { got, said } = starts(3, [a]);
    await until(() => got.length === 1 && said.length > 0);
    expect(got).toHaveLength(1);
    expect(said[0]).toContain("先让一个任务试");
    const turn = agentSend(app, "agent", "ask:assistant");
    let finish!: () => void;
    const running = turn.run(a, () => new Promise(r => { finish = () => r({ text: "", stopReason: "end_turn", agent: "codex" }); }));
    await until(() => finish);
    await turn.event({ type: "text", text: "You've hit your usage limit" });
    await rested();
    expect(got).toHaveLength(1);
    await turn.event({ type: "tool", id: "t1", title: "read" });
    await until(() => got.length === 3);
    expect(got).toHaveLength(3);
    finish();
    await running;
  });

  it("试的那个还是没额度：等着的去用别的后端，不再一个个撞上去", async () => {
    const hold = [await acquire(app, [b], { runId: "x1" }), await acquire(app, [b], { runId: "x2" }), await acquire(app, [b], { runId: "x3" })];
    const { got, said } = starts(3, [a, b]);
    await until(() => got.length === 1 && said.length === 2);
    expect(got.map(s => s.index)).toEqual([0]);
    await markOutOfQuota(app, a, "You've hit your usage limit");
    got[0]!.release();
    await rested();
    expect(await outOfQuotaUntil(app, a)).not.toBeNull();
    for (const h of hold) h.release();
    await until(() => got.length === 3);
    expect(got.map(s => s.index)).toEqual([0, 1, 1]);
  });

  it("试的那个没说到额度就结束了，换下一个试", async () => {
    const { got } = starts(2, [a]);
    await until(() => got.length === 1);
    expect(await hasRoom(app, a)).toBe(false);
    got[0]!.release();
    await until(() => got.length === 2);
    expect(got).toHaveLength(2);
    expect(await hasRoom(app, a)).toBe(false);
  });
});
