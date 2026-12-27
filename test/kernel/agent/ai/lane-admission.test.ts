import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configSchema } from "../../../../src/core/config.ts";
import { all, one } from "../../../../src/core/db.ts";
import { zonedParts, zoneMidnight } from "../../../../src/core/util.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { AI_MINUTE, AiRateLimitWaitExpired } from "../../../../src/kernel/agent/ai/ai-rate-limit.ts";
import { requestModelText } from "../../../../src/kernel/agent/ai/ai-request.ts";
import { DecisionCooling, decide, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { openAlerts } from "../../../../src/kernel/base/diagnostics/health.ts";
import { testApp, until } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let midnight: number;
const question = { type: "yesno", instructions: "要看吗？" } as const;
const answer = () => Response.json({ answers: [{ name: "q", type: "predicate", probability: 0.9 }] });
const judge = () => decide(app, "项目 A", question, { task: "heartbeat" });
const request = (task: string, send: () => Promise<Response>) =>
  requestModelText(app, "demo", "small", () => 0, { site: "oneoff", task }, send);

beforeEach(async () => {
  app = await testApp();
  app.config.timezone = "Asia/Tokyo";
  midnight = zoneMidnight(zonedParts(Date.now(), app.config.timezone).date, app.config.timezone).getTime();
  vi.useFakeTimers({ now: midnight - 3 * AI_MINUTE });
  app.config.ai.providers = [{ id: "demo", name: "甲", kind: "openai", backends: [] }];
  app.config.ai.decision = { provider: "demo", model: "small", fallback: "general", gatekeeper: true };
  setKey(app.home, "demo", "demo-key");
});

afterEach(() => {
  setDecisionFetchForTests(null);
  vi.useRealTimers();
  app.db.close();
});

it("只接受后台通道的每日上限，默认各处照常发送", async () => {
  const lanes = { P2: { perDay: 0 } };
  expect(configSchema.parse({ agents: { capacity: { lanes } } }).agents.capacity.lanes).toEqual(lanes);
  expect(configSchema.safeParse({ agents: { capacity: { lanes: { P0: { perDay: 1 } } } } }).success).toBe(false);
  expect(app.config.agents.capacity.lanes).toBeUndefined();
  const send = vi.fn(async () => answer());
  setDecisionFetchForTests(send);
  for (let i = 0; i < 2; i++) {
    expect((await judge())?.choice).toBe("yes");
    expect((await request("notify-learn", send)).response.ok).toBe(true);
  }
  expect(send).toHaveBeenCalledTimes(4);
  expect(await all(app.db, "select site,outcome,sends from model_sends order by site")).toEqual([
    { site: "decision", outcome: "ok", sends: 2 }, { site: "oneoff", outcome: "ok", sends: 2 },
  ]);
});

it("同一通道的请求共用最后一个名额，决策暂停到当地次日开始，一次性调用返回 429", async () => {
  app.config.timezone = "Africa/Cairo";
  const resume = Date.parse("2026-04-23T22:00Z"); // 当地从 23:59 跳到次日 01:00。
  vi.setSystemTime(resume - 3 * AI_MINUTE);
  app.config.agents.capacity.lanes = { P1: { perDay: 0 }, P2: { perDay: 1 }, P3: { perDay: 0 } };
  const send = vi.fn(async () => answer());
  setDecisionFetchForTests(send);
  const first = request("notify-learn", async () => new Response("失败", { status: 500 }));
  const held = judge();
  await expect(held).rejects.toBeInstanceOf(DecisionCooling);
  await expect(held).rejects.toMatchObject({ until: resume });
  expect((await first).response.status).toBe(500);
  const result = await request("notify-learn", send);
  expect(result.response.status).toBe(429);
  expect(result.text).toBe("今天这一档的模型请求到上限了");
  expect(result.minuteRetriesExhausted).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
  expect(await all(app.db, "select site,outcome,sends from model_sends order by site,outcome")).toEqual([
    { site: "decision", outcome: "held", sends: 1 }, { site: "oneoff", outcome: "failed", sends: 1 },
    { site: "oneoff", outcome: "held", sends: 1 },
  ]);
  expect((await request("reply-outcome", send)).response.status).toBe(429);
  for (const task of ["embed", "ask"]) expect((await request(task, send)).response.ok).toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
});

it("分钟限速重试在出队时检查上限，纯等待过期不记发送或拦截", async () => {
  app.config.agents.capacity.lanes = { P2: { perDay: 1 } };
  const provider = app.config.ai.providers[0];
  provider.limits = { rpm: 1 };
  const send = vi.fn(async () => new Response("Requests per minute", { status: 429 }));
  setDecisionFetchForTests(send);
  const pending = requestModelText(app, provider, "small", () => 0, { site: "oneoff", task: "notify-learn" }, send);
  await until(() => send.mock.calls.length > 0);
  await expect(judge()).rejects.toBeInstanceOf(AiRateLimitWaitExpired);
  expect((await openAlerts(app))["send-budget"]).toBeUndefined();
  await vi.advanceTimersByTimeAsync(AI_MINUTE);
  expect((await pending).text).toBe("今天这一档的模型请求到上限了");
  expect(send).toHaveBeenCalledTimes(1);
  expect(await all(app.db, "select outcome,sends from model_sends order by outcome")).toEqual([
    { outcome: "held", sends: 1 }, { outcome: "refused", sends: 1 },
  ]);
});

it("多通道只开一条告警，重复拦截静默更新，次日各自首次放行后关闭", async () => {
  app.config.agents.capacity.lanes = { P1: { perDay: 1 }, P2: { perDay: 1 } };
  const send = async () => answer();
  setDecisionFetchForTests(send);
  const alert = async () => (await openAlerts(app))["send-budget"];
  await judge();
  expect(await alert()).toBeUndefined();
  await expect(judge()).rejects.toBeInstanceOf(DecisionCooling);
  const first = (await alert())!;
  expect(first.last).toContain("P2 每日上限 1 次，今天拦下了 1 次");
  expect(first.last).toContain("agents.capacity.lanes.P2.perDay");
  await expect(judge()).rejects.toBeInstanceOf(DecisionCooling);
  expect((await alert())!.last).toContain("今天拦下了 2 次");
  const update = (await one<{ title: string; context: string }>(app.db, "select title,context from notifications where id=?", (await alert())!.id))!;
  expect(update.title).toBe("后台模型请求到了今天的上限");
  expect(JSON.parse(update.context)).toMatchObject({ replaces: first.id, urgency: "silent" });
  await request("triage", send);
  await request("triage", send);
  expect((await alert())!.last).toContain("P1 每日上限 1 次");
  expect((await alert())!.last).toContain("P2 每日上限 1 次");
  vi.setSystemTime(midnight);
  expect((await judge())?.choice).toBe("yes");
  expect((await alert())!.last).not.toContain("P2");
  expect((await alert())!.last).toContain("P1");
  delete app.config.agents.capacity.lanes.P1;
  await request("triage", send);
  expect(await alert()).toBeUndefined();
});
