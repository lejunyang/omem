import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setJudgeUrlForTests } from "../../../../src/context/sources/judge.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { keyedProfiles } from "../../../../src/core/config.ts";
import { all } from "../../../../src/core/db.ts";
import { setKey, setModelListFetchForTests } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { AI_MINUTE, aiRateLimitStats } from "../../../../src/kernel/agent/ai/ai-rate-limit.ts";
import { relayToken, useRelayBase } from "../../../../src/kernel/agent/ai/ai-relay-addr.ts";
import { keyPaused, relayFailure, relayStats, setRelayFetchForTests } from "../../../../src/kernel/agent/ai/ai-relay.ts";
import { requestModelText } from "../../../../src/kernel/agent/ai/ai-request.ts";
import { outOfQuotaList, outOfQuotaUntil } from "../../../../src/kernel/agent/backends/capacity.ts";
import { noteQuota } from "../../../../src/kernel/agent/run/profiles.ts";
import { decide, DecisionCooling, resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { testApp, testHome, until } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const first = { provider: "demo", model: "small" };
const question = { type: "yesno", instructions: "要跟进吗？" } as const;
const ask = () => decide(app, "项目 A", question, { task: "watch" });
const yes = async () => Response.json({ answers: [{ name: "q", type: "predicate", probability: 0.9 }] });
const oneoff = (send: () => Promise<Response>, model = "image") => requestModelText(app, app.config.ai.providers[0], model, () => 0,
  { site: "oneoff", task: model }, send);

beforeEach(async () => {
  app = await testApp(await testHome({
    timezone: "Asia/Tokyo",
    ai: { providers: [{ id: "demo", kind: "openai", backends: ["codex"] }, { id: "other", kind: "openai" }], decision: first },
  }));
  setKey(app.home, "demo", "demo-key");
  setKey(app.home, "other", "other-key");
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-19T10:00:00Z") });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setModelListFetchForTests(null);
  setDecisionFetchForTests(null);
  setJudgeUrlForTests(null);
  setRelayFetchForTests(null);
  useRelayBase(null);
  resetDecisionCooldownForTests();
  app.db.close();
});

it("决策耗尽额度后，跳过同一提供方的备选模型、一次性请求，中转仍转发，检查 key 成功后恢复", async () => {
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    app.config.ai.decision.others = [{ provider: "demo", model: "large" }];
    const decision = vi.fn(async () => Response.json({ error: { code: "insufficient_quota" } }, { status: 429 }));
    setDecisionFetchForTests(decision);
    await expect(ask()).rejects.toThrow("429");
    expect(decision).toHaveBeenCalledTimes(1);
    const until = "2026-12-20T10:00:00.000Z";
    expect(await keyPaused(app, "demo")).toMatchObject({ reason: "quota", until });
    const profile = keyedProfiles(app.config).find(p => p.id === "codex@demo")!;
    expect(await outOfQuotaUntil(app, profile)).toBe(until);
    const send = vi.fn(yes);
    const refused = await oneoff(send);
    expect(refused.response.ok).toBe(false);
    expect(JSON.parse(refused.text)).toEqual(refused.payload);
    expect(refused.payload.error.message).toContain(until);
    expect(send).not.toHaveBeenCalled();
    expect(await all(app.db, "select site, outcome, sends, tokens_in, tokens_out from model_sends order by site")).toEqual([
      { site: "decision", outcome: "refused", sends: 1, tokens_in: 0, tokens_out: 0 },
      { site: "oneoff", outcome: "refused", sends: 1, tokens_in: 0, tokens_out: 0 },
    ]);
    const relay = () => server.inject({ method: "POST", url: "/api/ai/relay/demo/codex%40demo/openai/responses",
      headers: { authorization: "Bearer " + relayToken(profile.id) }, payload: { model: "general" } });
    const upstream = vi.fn(yes);
    setRelayFetchForTests(upstream);
    vi.setSystemTime(Date.now() + 5000);
    expect((await relay()).statusCode).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(relayFailure(app, profile, Date.now())).toBeNull();
    expect(relayStats(app, "demo")?.counts).toEqual({ quota: 1 });
    const load = async () => (await server.inject({ url: "/api/agents/load" })).json().outOfQuota;
    expect(await load()).toMatchObject([{ source: "key:demo", reason: "quota", until }]);

    setDecisionFetchForTests(auth);
    for (const model of ["small", "large"]) {
      await expect(decide(app, "项目 A", question, { task: "route", only: { provider: "demo", model } })).rejects.toThrow("403");
    }
    expect(await load()).toHaveLength(3);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }));
    setModelListFetchForTests(async () => Response.json({ data: [] }));
    expect((await server.inject({ method: "POST", url: "/api/ai/providers/demo/test" })).json().ok).toBe(true);
    expect(await load()).toEqual([]);
    setDecisionFetchForTests(yes);
    expect((await ask())?.choice).toBe("yes");
    expect((await oneoff(send)).response.ok).toBe(true);
    expect((await relay()).statusCode).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);

    await oneoff(auth);
    setRelayFetchForTests(async () => Response.json({ error: { code: "invalid_api_key", message: "上一次请求的内容" } }, { status: 401 }));
    expect((await relay()).statusCode).toBe(401);
    expect(await noteQuota(app, profile, relayFailure(app, profile, Date.now()), vi.fn())).toBe(true);
    expect(await load()).toContainEqual(expect.objectContaining({ source: "key:demo", until: "2026-12-20T10:00:05.000Z" }));
    const local = await oneoff(send);
    expect(local.response.ok).toBe(false);
    expect(local.text).not.toContain("上一次请求的内容");
    expect(send).toHaveBeenCalledTimes(1);
    await expect(ask()).rejects.toBeInstanceOf(DecisionCooling);
    expect((await server.inject({ method: "DELETE", url: "/api/agents/quota/key%3Ademo" })).statusCode).toBe(200);
    expect(await load()).toEqual([]);
    expect((await ask())?.choice).toBe("yes");
  } finally { await server.close(); }
}, 60_000);

const daily = async () => Response.json({ error: { code: "rate_limit_exceeded", message: "requests per day" } }, { status: 429 });
const auth = async () => Response.json({ error: { code: "invalid_api_key", message: "demo-key" } }, { status: 403 });

it("向量达到每日上限，重开主库后只停向量，实例午夜恢复", async () => {
  await oneoff(daily, "vector");
  const until = "2026-12-19T15:00:00.000Z";
  app.db.close();
  app = await testApp(app.home);
  expect(await outOfQuotaList(app)).toMatchObject([{ source: "key:demo|vector", reason: "daily", until }]);
  const send = vi.fn(yes);
  setDecisionFetchForTests(send);
  expect((await ask())?.choice).toBe("yes");
  expect((await oneoff(send, "rerank")).response.ok).toBe(true);
  expect((await oneoff(send, "vector")).response.ok).toBe(false);
  expect(send).toHaveBeenCalledTimes(2);
  vi.setSystemTime(new Date(until));
  expect((await oneoff(send, "vector")).response.ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(3);
});

it("图片鉴权失败只停图片，决策答上后图片仍暂停", async () => {
  await oneoff(auth);
  const pause = await keyPaused(app, "demo", "image");
  expect(pause).toMatchObject({ reason: "auth", until: "2026-12-20T10:00:00.000Z" });
  expect(pause?.message).not.toContain("demo-key");
  setDecisionFetchForTests(yes);
  expect((await ask())?.choice).toBe("yes");
  expect((await oneoff(yes, "speech")).response.ok).toBe(true);
  const send = vi.fn(yes);
  expect((await oneoff(send)).response.status).toBe(401);
  expect(send).not.toHaveBeenCalled();
});

it("决策只跳过当天额度用完的模型，only 单独试答清掉该模型和整把 key", async () => {
  await oneoff(auth);
  setDecisionFetchForTests(daily);
  await expect(ask()).rejects.toThrow("429");
  await expect(ask()).rejects.toBeInstanceOf(DecisionCooling);
  app.config.ai.decision.others = [{ provider: "demo", model: "large" }];
  setDecisionFetchForTests(yes);
  expect((await ask())?.by).toContain("large");
  await oneoff(async () => Response.json({ error: { code: "insufficient_quota" } }, { status: 429 }), "vector");
  await expect(ask()).rejects.toBeInstanceOf(DecisionCooling);
  expect(await outOfQuotaList(app)).toHaveLength(3);
  const trial = { task: "decision-test", only: first };
  setDecisionFetchForTests(auth);
  await expect(decide(app, "项目 A", question, { ...trial, probe: true })).rejects.toThrow("403");
  expect(await outOfQuotaList(app)).toHaveLength(3);
  setDecisionFetchForTests(yes);
  expect((await decide(app, "项目 A", question, trial))?.choice).toBe("yes");
  expect(await outOfQuotaList(app)).toMatchObject([{ source: "key:demo|image" }]);
});

it("内置决策提供方连续失败只在进程内退避", async () => {
  app.config.guard.modelDir = "/nowhere";
  setJudgeUrlForTests("https://judge.example.invalid/");
  const send = vi.fn(auth);
  setDecisionFetchForTests(send);
  for (let i = 0; i < 3; i++) {
    await expect(decide(app, "项目 A", question, { task: "watch", only: { provider: "startlux", model: "" } })).rejects.toThrow("403");
  }
  expect(send).toHaveBeenCalledTimes(3);
  expect(await outOfQuotaList(app)).toEqual([]);
});

it("分钟限速的 429 只做短暂退避，不写入持久暂停", async () => {
  const rate = async () => Response.json({ error: { code: "rate_limit_exceeded", message: "requests per minute" } }, { status: 429 });
  setDecisionFetchForTests(rate);
  await expect(ask()).rejects.toThrow("429");
  const send = vi.fn(rate);
  await oneoff(send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await outOfQuotaList(app)).toEqual([]);
  expect(await all(app.db, "select value from kv where key = 'agent_quota_exhausted'")).toEqual([]);
});

it("一次性调用排队时，同一提供方的决策模型用完额度，出队后也停发", async () => {
  const now = Date.now();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now });
  const provider = app.config.ai.providers[0];
  provider.limits = { rpm: 1 };
  await oneoff(yes);
  const send = vi.fn(yes);
  const pending = oneoff(send);
  await until(() => aiRateLimitStats(app, provider)?.windows[0].queued === 1);
  setDecisionFetchForTests(async () => Response.json({ error: { code: "insufficient_quota" } }, { status: 429 }));
  await expect(ask()).rejects.toThrow("429");
  await vi.advanceTimersByTimeAsync(AI_MINUTE);
  expect((await pending).response.ok).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect((await keyPaused(app, "demo"))?.until).toBe("2026-12-20T10:00:00.000Z");
});
