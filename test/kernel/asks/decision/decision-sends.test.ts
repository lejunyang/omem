import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { all } from "../../../../src/core/db.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { AI_MINUTE, AiRateLimitWaitExpired, aiRateLimitStats } from "../../../../src/kernel/agent/ai/ai-rate-limit.ts";
import { decideScene } from "../../../../src/kernel/asks/decision-log.ts";
import { decide, decideMany, resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const question = { type: "yesno", instructions: "要看吗？" } as const;
const answer = (name: string) => ({ name, type: "predicate", probability: 0.9 });
const target = { provider: "demo", model: "m-a" };

beforeEach(async () => {
  app = await testApp();
  app.config.ai.providers = [{ id: target.provider, name: "甲", kind: "openai", backends: [] }];
  app.config.ai.decision = { ...target, fallback: "general", gatekeeper: true };
  setKey(app.home, target.provider, "key-a");
});

afterEach(() => {
  vi.useRealTimers();
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

it("按发送结果记成功、限流和请求超时，场景名作任务名", async () => {
  setDecisionFetchForTests(async () => Response.json({ answers: [answer("q")], usage: { input_tokens: 14, output_tokens: 2 } }));
  await decideScene(app, "watch", "项目 A", question);
  setDecisionFetchForTests(async () => Response.json({}, { status: 429 }));
  await expect(decideScene(app, "watch", "项目 A", question)).rejects.toThrow("429");
  setDecisionFetchForTests((_url, init) => new Promise((_resolve, reject) => {
    const signal = init!.signal!;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  await expect(decideScene(app, "watch", "项目 A", question, { timeoutMs: 20 })).rejects.toMatchObject({ name: "TimeoutError" });

  const row = { site: "decision", task: "watch", ...target, sends: 1, tokens_in: 0, tokens_out: 0 };
  expect(await all(app.db, "select site, task, provider, model, outcome, sends, tokens_in, tokens_out from model_sends order by outcome")).toEqual([
    { ...row, outcome: "failed" },
    { ...row, outcome: "ok", tokens_in: 14, tokens_out: 2 },
    { ...row, outcome: "refused" },
  ]);
});

it("同一天两次合并提问记两次，按响应累加用量", async () => {
  setDecisionFetchForTests(async () => Response.json({ answers: [answer("a"), answer("b")], usage: { prompt_tokens: 9, completion_tokens: 3 } }));
  const batch = { a: question, b: question };
  for (let i = 0; i < 2; i++) await decideMany(app, "项目 A", batch, { task: "flow-blocker" });
  expect(await all(app.db, "select task, sends, tokens_in, tokens_out from model_sends")).toEqual([
    { task: "flow-blocker", sends: 2, tokens_in: 18, tokens_out: 6 },
  ]);
});

it("上游每次重试都记账，本机排队超时零发送", async () => {
  app.config.timezone = "Asia/Tokyo";
  vi.useFakeTimers({ now: new Date("2026-01-02T14:59:30Z") });
  app.config.ai.providers[0].limits = { rpm: 1 };
  let sent = 0;
  setDecisionFetchForTests(async () => ++sent === 1
    ? Response.json({ error: { message: "Requests per minute" } }, { status: 429 })
    : Response.json({ answers: [answer("q")] }));
  const pending = decide(app, "项目 A", question, { task: "triage", timeoutMs: AI_MINUTE * 2 });
  await vi.waitUntil(() => aiRateLimitStats(app, app.config.ai.providers[0])?.windows[0]?.queued === 1, { interval: 0 });
  await vi.advanceTimersByTimeAsync(AI_MINUTE);
  expect((await pending)?.choice).toBe("yes");
  await expect(decide(app, "项目 A", question, { task: "triage", timeoutMs: 100 })).rejects.toBeInstanceOf(AiRateLimitWaitExpired);
  expect(sent).toBe(2);
  expect(await all(app.db, "select day, outcome, sends, tokens_in, tokens_out from model_sends order by day")).toEqual([
    { day: "2026-01-02", outcome: "refused", sends: 1, tokens_in: 0, tokens_out: 0 },
    { day: "2026-01-03", outcome: "ok", sends: 1, tokens_in: 0, tokens_out: 0 },
  ]);
});
