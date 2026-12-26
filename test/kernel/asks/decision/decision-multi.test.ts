import { afterEach, expect, it, vi } from "vitest";
import { categoryStatus, decisionStatuses, setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { AI_MINUTE, AiRateLimitWaitExpired, aiRateLimit, aiRateLimitStats } from "../../../../src/kernel/agent/ai/ai-rate-limit.ts";
import { relayStats } from "../../../../src/kernel/agent/ai/ai-relay.ts";
import { decide, decisionOrder, judgeYesNo, resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { all } from "../../../../src/core/db.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
  vi.useRealTimers();
  for (const app of apps.splice(0)) app.db.close();
});

/** Three decision models: 甲 (OpenAI Decisions) and 乙 (Jev) have keys, 丙 has none. */
async function setup(pick?: "fixed" | "random") {
  const app = await testApp();
  apps.push(app);
  app.config.ai.providers = [
    { id: "a", name: "甲", kind: "openai" as never, backends: [] },
    { id: "b", name: "乙", kind: "typesafe" as never, backends: [] },
    { id: "c", name: "丙", kind: "openrouter" as never, backends: [] },
  ];
  app.config.ai.decision = { provider: "a", model: "m-a", others: [{ provider: "b", model: "m-b" }, { provider: "c", model: "m-c" }, { provider: "b", model: "m-b" }], pick, fallback: "general", gatekeeper: true };
  setKey(app.home, "a", "k-a");
  setKey(app.home, "b", "k-b");
  return app;
}

type Reply = { status?: number; yes?: number; refuse?: boolean };
/** Answers by provider: 甲 is asked at /decisions, 乙 at /v1/systemone. Returns who was asked, in order. */
function answers(by: { a?: Reply; b?: Reply }) {
  const asked: string[] = [];
  setDecisionFetchForTests((async (url: string) => {
    const who = String(url).endsWith("/decisions") ? "a" : "b";
    asked.push(who);
    const r = by[who] ?? {};
    if (r.status) return new Response("{}", { status: r.status });
    if (who === "a") return new Response(JSON.stringify({ answers: [r.refuse ? { type: "refusal", name: "q" } : { type: "predicate", name: "q", probability: r.yes ?? 0.9 }] }));
    return new Response(JSON.stringify({ answers: { q: r.refuse ? { type: "refusal" } : { type: "noul", noul: r.yes ?? 0.9 } } }));
  }) as unknown as typeof fetch);
  return asked;
}
const q = { type: "yesno" as const, instructions: "要不要看" };

it("lists every named decision model once and is usable when any of them is", async () => {
  const app = await setup();
  const all = await decisionStatuses(app.config, app.home);
  expect(all.map((s) => [s.provider, s.ready])).toEqual([["a", true], ["b", true], ["c", false]]);
  expect(await categoryStatus(app.config, "decision", app.home)).toMatchObject({ ready: true, provider: "a", detail: "甲 · m-a 等 2 个" });
  // Only an unusable one named: says why.
  app.config.ai.decision = { provider: "c", model: "", fallback: "general", gatekeeper: true };
  expect(await categoryStatus(app.config, "decision", app.home)).toMatchObject({ ready: false, detail: "丙 还没有填写 API key" });
  app.config.ai.decision = { provider: "", model: "", fallback: "general", gatekeeper: true };
  expect(await categoryStatus(app.config, "decision", app.home)).toMatchObject({ ready: false, detail: "没有选择提供方" });
});

it("fixed: asks the first, passes over one that fails and keeps it at the back for a while", async () => {
  const app = await setup();
  let asked = answers({ a: { yes: 0.8 } });
  expect((await decide(app, "材料", q, { task: "decision-test" }))?.by).toBe("甲 · m-a");
  expect(asked).toEqual(["a"]);
  asked = answers({ a: { status: 500 }, b: { yes: 0.2 } });
  const r = await decide(app, "材料", q, { task: "decision-test" });
  expect(r).toMatchObject({ choice: "no" });
  expect(r?.by).toContain("乙 · m-b");
  expect(r?.by).toContain("甲 · m-a没答上");
  expect(asked).toEqual(["a", "b"]);
  // 甲 just failed: 乙 is asked first now, and 甲 not at all while 乙 answers.
  asked = answers({ b: { yes: 0.7 } });
  expect((await decide(app, "材料", q, { task: "decision-test" }))?.by).toBe("乙 · m-b");
  expect(asked).toEqual(["b"]);
  expect((await decisionOrder(app)).map((s) => s.provider)).toEqual(["b", "a"]);
});

it("random: any usable one may go first, the others stay behind it", async () => {
  const app = await setup("random");
  expect((await decisionOrder(app, () => 0)).map((s) => s.provider)).toEqual(["a", "b"]);
  expect((await decisionOrder(app, () => 0.99)).map((s) => s.provider)).toEqual(["b", "a"]);
  app.config.ai.decision.pick = "fixed";
  expect((await decisionOrder(app, () => 0.99)).map((s) => s.provider)).toEqual(["a", "b"]);
});

it("skips a local minute wait beyond the per-provider budget without recording a failure", async () => {
  const app = await setup();
  const p = app.config.ai.providers[0];
  p.limits = { rpm: 1 };
  const asked = answers({});
  await decide(app, "材料", q, { task: "decision-test" });
  expect((await decide(app, "材料", q, { task: "decision-test", timeoutMs: 100 }))?.by).toContain("乙 · m-b");
  expect(asked).toEqual(["a", "b"]);
  expect((await decisionOrder(app)).map(s => s.provider)).toEqual(["a", "b"]);
  expect(relayStats(app, p.id)).toBeNull();
  await expect(decide(app, "材料", q, { task: "decision-test", only: { provider: "a", model: "m-a" }, timeoutMs: 100 })).rejects.toBeInstanceOf(AiRateLimitWaitExpired);
});

it.each(["none", "general"] as const)("uses the %s fallback when all decision models run out of time to wait for quota", async (fallback) => {
  const app = await setup();
  app.config.ai.decision.fallback = fallback;
  const asked = answers({});
  const general = vi.fn(async () => ({ yes: true, reason: "通用模型的判断" }));
  for (const s of await decisionOrder(app)) {
    const provider = app.config.ai.providers.find((p) => p.id === s.provider)!;
    provider.limits = { rpm: 1 };
    await aiRateLimit(app, provider, s.model)!.acquire(1, { signal: new AbortController().signal });
  }
  const result = await judgeYesNo(app, { task: "decision-test", preferDecision: true, instructions: q.instructions, material: "材料", general });
  expect(result).toEqual(fallback === "none"
    ? { yes: false, by: "decision", reason: "决策模型出错（API key 限额的等待时间超过本次调用时限），按否处理" }
    : { yes: true, by: "general", reason: "决策模型出错（API key 限额的等待时间超过本次调用时限），改用通用模型：通用模型的判断" });
  expect(general).toHaveBeenCalledTimes(fallback === "none" ? 0 : 1);
  expect(asked).toEqual([]);
  expect((await decisionOrder(app)).map((s) => s.provider)).toEqual(["a", "b"]);
  expect(relayStats(app, "a")).toBeNull();
  expect(relayStats(app, "b")).toBeNull();
});

it("waits when a decision can make its deadline and skips an upstream minute refusal when it cannot", async () => {
  const app = await setup();
  const p = app.config.ai.providers[0];
  p.limits = { rpm: 1 };
  vi.useFakeTimers();
  await aiRateLimit(app, p, "m-a")!.acquire(5, { signal: new AbortController().signal });
  await vi.advanceTimersByTimeAsync(AI_MINUTE - 1000);
  let requests = 0;
  setDecisionFetchForTests(async () => {
    requests++;
    return Response.json({ answers: [{ name: "q", type: "predicate", probability: 0.9 }], usage: { total_tokens: 14 } });
  });
  const only = { provider: "a", model: "m-a" };
  const pending = decide(app, "材料", q, { task: "decision-test", only, timeoutMs: 2000 });
  expect(requests).toBe(0);
  // Wait for the real database reads before advancing the simulated minute.
  await vi.waitUntil(() => aiRateLimitStats(app, p)?.windows[0]?.queued === 1, { interval: 0 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(await pending).toMatchObject({ choice: "yes" });
  expect(aiRateLimitStats(app, p)).toMatchObject({ waits: { count: 1, ms: 1000 }, windows: [{ requests: 1, tokens: 14 }] });

  await vi.advanceTimersByTimeAsync(AI_MINUTE);
  setDecisionFetchForTests(async () => Response.json({ error: { code: "rate_limit_exceeded", message: "Exceeded tokens per minute" } }, { status: 429 }));
  await expect(decide(app, "材料", q, { task: "decision-test", only, timeoutMs: 2000 })).rejects.toBeInstanceOf(AiRateLimitWaitExpired);
  expect(relayStats(app, p.id)).toBeNull();
  expect((await decisionOrder(app)).map(s => s.provider)).toEqual(["a", "b"]);
});

it("a refusal moves on without setting the model aside; when none answers the last error is thrown; none usable is null", async () => {
  const app = await setup();
  let asked = answers({ a: { refuse: true }, b: { yes: 0.9 } });
  expect((await decide(app, "材料", q, { task: "decision-test" }))?.by).toContain("乙 · m-b");
  expect(asked).toEqual(["a", "b"]);
  expect((await decisionOrder(app)).map((s) => s.provider)).toEqual(["a", "b"]);
  asked = answers({ a: { status: 500 }, b: { status: 503 } });
  await expect(decide(app, "材料", q, { task: "decision-test" })).rejects.toThrow("503");
  expect(asked).toEqual(["a", "b"]);
  app.config.ai.decision = { provider: "c", model: "", fallback: "general", gatekeeper: true };
  expect(await decide(app, "材料", q, { task: "decision-test" })).toBeNull();
});

it("tells the owner once a day when a decision model's quota is spent or it keeps failing, and edits that card after", async () => {
  const app = await setup();
  app.config.ai.decision = { provider: "a", model: "m-a", fallback: "general", gatekeeper: true };
  const cards = () => all<{ title: string; replaced: string | null }>(app.db,
    "select title, json_extract(context,'$.replaces') replaced from notifications where json_extract(context,'$.cause') like 'decision-model:%' order by at");
  // A server error now and then is not worth a card; three within the hour is.
  setDecisionFetchForTests(async () => new Response("{}", { status: 500 }));
  for (let i = 0; i < 2; i++) await expect(decide(app, "材料", q, { task: "decision-test" })).rejects.toThrow("500");
  expect(await cards()).toEqual([]);
  await expect(decide(app, "材料", q, { task: "decision-test" })).rejects.toThrow("500");
  expect(await cards()).toMatchObject([{ title: "决策模型「甲 · m-a」接连出错", replaced: null }]);
  // More within the hour: nothing more.
  for (let i = 0; i < 5; i++) await expect(decide(app, "材料", q, { task: "decision-test" })).rejects.toThrow("500");
  expect(await cards()).toHaveLength(1);

  // The day's quota is said at once, but on the same day it only edits the card (no new ping).
  resetDecisionCooldownForTests();
  setDecisionFetchForTests(async () => Response.json({ error: { code: "rate_limit_exceeded", message: "Rate limit reached: requests per day (RPD)" } }, { status: 429 }));
  await expect(decide(app, "材料", q, { task: "decision-test" })).rejects.toThrow("429");
  expect((await cards()).at(-1)).toMatchObject({ title: "决策模型「甲 · m-a」今天的额度用完了（第 2 次）" });
  expect((await cards()).at(-1)?.replaced).toBeTruthy();
});
