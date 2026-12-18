import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { hasSubscribers } from "node:diagnostics_channel";
import { afterEach, expect, it, vi } from "vitest";
import { all, dbBackend, exec, inTx, one, run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { AI_MINUTE, aiRateLimit, AiRateLimitWaitExpired } from "../../../../src/kernel/agent/ai/ai-rate-limit.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { decide, decideMany, resetDecisionCooldownForTests, setDecisionTransportForTests } from "../../../../src/kernel/asks/decision.ts";
import type { DecisionSent } from "../../../../src/kernel/asks/decision-transport.ts";
import { DECISION_SEND_PENDING_MAX, decisionSendQueueStatus, enqueueDecisionCleanup, enqueueDecisionSample, stopDecisionSendQueue } from "../../../../src/kernel/base/diagnostics/decision-send-queue.ts";
import { openDatabase } from "../../../../src/kernel/db/database.ts";
import { audit, auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { auditRows } from "../../../../src/kernel/identity/audit-view.ts";
import { activeRunId } from "../../../../src/kernel/runs/active-run.ts";
import { withTrigger } from "../../../../src/kernel/runs/run-trigger.ts";
import { pgMode, testApp } from "../../../helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(async () => {
  vi.useRealTimers();
  setDecisionTransportForTests(null);
  resetDecisionCooldownForTests();
  for (const app of apps.splice(0)) { await stopDecisionSendQueue(app); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
const q = { type: "yesno" as const, instructions: "fixture-private-instructions" };
const material = "fixture-private-material";
const answer = () => Response.json({ answers: [{ name: "q", type: "predicate", probability: 0.9 }], usage: { input_tokens: 21, output_tokens: 4 } });
function setup(kind: "openai" | "ark" = "openai", baseUrl?: string) {
  const app = testApp(); apps.push(app);
  const model = kind === "ark" ? "ep-fixture" : "fixture-private-model";
  const provider = { id: "fixture-private-provider", name: "fixture-private-alias", kind, baseUrl, backends: [] };
  app.config.ai.providers = [provider];
  app.config.ai.decision = { ...app.config.ai.decision, provider: provider.id, model, pick: "fixed" };
  setKey(app.home, provider.id, "fixture-private-credential");
  return { app, provider, model };
}
const events = (app: ReturnType<typeof testApp>) => all<{ at: number; detail: string }>(app.db,
  "select at,detail from decision_send_samples order by id").map(r => ({ ...r, detail: JSON.parse(r.detail) }));
async function drain(app: ReturnType<typeof testApp>) {
  for (let attempt = 0; attempt < 300 && decisionSendQueueStatus(app).pending; attempt++) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(32);
    await delay(10);
  }
  expect(decisionSendQueueStatus(app).pending).toBe(0);
}


it("无模型、排队到期和只启动 Promise 都算零次发送", async () => {
  const { app, provider, model } = setup();
  app.config.ai.providers[0].limits = { rpm: 1 };
  const noWire = vi.fn(async () => { throw new TypeError("连接失败 fixture-private-error"); });
  setDecisionTransportForTests(noWire);
  await aiRateLimit(app, app.config.ai.providers[0], model)!.acquire(1, { signal: new AbortController().signal });
  await expect(decide(app, material, q, { timeoutMs: 50 })).rejects.toBeInstanceOf(AiRateLimitWaitExpired);
  expect(noWire).not.toHaveBeenCalled();
  app.config.ai.providers[0].limits = undefined;
  await expect(decide(app, material, q, { only: { provider: provider.id, model } })).rejects.toThrow("连接失败");
  expect(noWire).toHaveBeenCalledTimes(1);
  app.config.ai.decision.provider = "";
  expect(await decide(app, material, q)).toBeNull();
  expect(events(app)).toEqual([]);
});

it("同批多题只记实际一次；绑定可信后台运行，不保留正文、模型名、凭据或题 ID", async () => {
  const { app } = setup("ark");
  createUser(app, { id: "fixture-member", name: "示例" });
  const owner = createRun(app, { kind: "heartbeat", title: "fixture-private-run-title", userId: "fixture-member" });
  setDecisionTransportForTests(async (_url, _init, sent) => {
    const first = sent();
    expect(decisionSendQueueStatus(app).pending).toBe(1);
    first?.headers(200);
    return Response.json({ answers: { sampleA: { type: "noul", noul: 0.1 }, sampleB: { type: "noul", noul: 0.8 } },
      usage: { input_tokens: 42, output_tokens: 3 } });
  });
  await activeRunId.run(owner.id, () => decideMany(app, material, { sampleA: q, sampleB: q }, { meter: { scenes: ["heartbeat"] } }));
  await drain(app);
  const [row] = events(app);
  expect(events(app)).toHaveLength(1);
  expect(row).toMatchObject({ detail: { source: "background", via: "run", runId: owner.id, provider: "ark",
    questions: 2, scenes: ["heartbeat"], candidate: 1, retry: 0, ordinal: 1, outcome: "http-ok", http: 200, usage: { input: 42, output: 3 } } });
  expect(JSON.stringify(row)).not.toMatch(/fixture-private|fixture-member|ep-fixture|sampleA|sampleB/);
  audit(app, "system", "test.fixture", "示例");
  expect(auditLog(app)).toMatchObject([{ action: "test.fixture" }]);
  expect(auditRows(app, "owner").rows).toMatchObject([{ action: "test.fixture" }]);
  expect(JSON.stringify(auditRows(app, "owner"))).not.toContain(owner.id);
});

it("两个供应商回退是同一逻辑请求的两次发送；无有效运行引用单列未知", async () => {
  const { app } = setup("ark");
  app.config.ai.providers.push({ id: "fixture-cf", name: "fixture-cf", kind: "cloudflare", backends: [], accountId: "0".repeat(32) });
  setKey(app.home, "fixture-cf", "fixture-other-key");
  app.config.ai.decision.others = [{ provider: "fixture-cf", model: "clef-flash" }];
  const send = vi.fn(async (url: string, _init: RequestInit, sent: DecisionSent) => {
    sent();
    if (!url.includes("cloudflare.com")) return new Response("fixture-private-provider-error", { status: 503 });
    return Response.json({ result: { answers: { q: { type: "noul", noul: 0.67 } } } });
  });
  setDecisionTransportForTests(send);
  await expect(decide(app, material, q, { meter: { runRef: "fixture-not-a-run" } })).resolves.toMatchObject({ choice: "yes" });
  await drain(app);
  const rows = events(app);
  expect(send).toHaveBeenCalledTimes(2);
  expect(rows.map(x => x.detail)).toMatchObject([
    { call: rows[0].detail.call, source: "unknown", via: "unknown", provider: "ark", ordinal: 1, candidate: 1, retry: 0, outcome: "http-error", http: 503 },
    { call: rows[0].detail.call, source: "unknown", via: "unknown", provider: "cloudflare", ordinal: 2, candidate: 2, retry: 0, outcome: "http-ok", http: 200 },
  ]);
  expect(rows.every(x => !x.detail.runId)).toBe(true);
  expect(JSON.stringify(rows)).not.toMatch(/fixture-(private|not-a-run|cf|other-key)|0000000000000000/);
});

it("区分同一供应商的分钟重试，等队列期间仍只有上一笔", async () => {
  const { app } = setup("ark");
  vi.useFakeTimers();
  app.config.ai.providers[0].limits = { rpm: 10 };
  let tries = 0;
  setDecisionTransportForTests(async (_url, _init, sent) => {
    sent(); tries++;
    if (tries === 1) return Response.json({ error: { code: "ModelAccountRpmRateLimitExceeded", message: "per minute" } }, { status: 429 });
    return Response.json({ answers: { q: { type: "noul", noul: 0.9 } } });
  });
  const pending = decide(app, material, q, { timeoutMs: AI_MINUTE * 2 });
  await vi.advanceTimersByTimeAsync(20);
  await drain(app);
  expect(events(app).map(x => x.detail.retry)).toEqual([0]);
  await vi.advanceTimersByTimeAsync(AI_MINUTE);
  await expect(pending).resolves.toMatchObject({ choice: "yes" });
  await drain(app);
  expect(events(app).map(x => x.detail)).toMatchObject([
    { provider: "ark", candidate: 1, retry: 0, outcome: "http-error" },
    { provider: "ark", candidate: 1, retry: 1, outcome: "http-ok" },
  ]);
});

it("已发后断开、拒答、无效答复和计量写失败不触发额外发送", async () => {
  const { app, provider, model } = setup();
  const outcomes = [
    () => { throw new TypeError("fixture-private-wire-error"); },
    () => Response.json({ answers: [{ name: "q", type: "refusal" }] }),
    () => new Response("fixture-private-invalid"),
  ];
  let n = 0;
  setDecisionTransportForTests(async (_url, _init, sent) => {
    sent();
    if (n < outcomes.length) return outcomes[n++]();
    n++; return answer();
  });
  const options = { only: { provider: provider.id, model }, probe: true };
  for (let i = 0; i < outcomes.length; i++) await expect(decide(app, material, q, options)).rejects.toThrow();
  await drain(app);
  expect(events(app).map(x => x.detail.outcome)).toEqual(["transport-error", "refused", "invalid-reply"]);
  run(app.db, "drop table decision_send_samples"); // Disposable fixture: simulate failed metering storage.
  await expect(decide(app, material, q, options)).resolves.toMatchObject({ choice: "yes" });
  await drain(app);
  expect(decisionSendQueueStatus(app).sends).toBe(1);
  expect(n).toBe(4);
});

it("真实 Node fetch 只记录 loopback 决策 POST，不记录旁路流量；监听器使用后释放", async () => {
  const received: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", s => { body += s; });
    req.on("end", () => {
      received.push(req.url!);
      if (req.url === "/redirect/decisions") { res.writeHead(307, { location: "/decisions" }).end(); return; }
      if (req.url === "/decisions") expect(body).toContain(material);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ answers: [{ name: "q", type: "predicate", probability: 0.77 }] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const origin = `http://127.0.0.1:${port}`;
  const subscribed = hasSubscribers("undici:request:bodySent");
  const { app } = setup("openai", origin);
  try {
    await Promise.all([
      withTrigger({ via: "schedule" }, () => decide(app, material, q)),
      fetch(origin + "/unrelated", { method: "POST", body: "fixture-private-unrelated" }),
    ]);
    await drain(app);
    expect(received.sort()).toEqual(["/decisions", "/unrelated"]);
    expect(events(app)).toMatchObject([{ detail: { source: "background", via: "schedule", provider: "openai", outcome: "http-ok", http: 200 } }]);
    expect(hasSubscribers("undici:request:bodySent")).toBe(subscribed);
    app.config.ai.providers[0].baseUrl = origin + "/redirect";
    const waiting = createRun(app, { kind: "ask", title: "互动示例", userId: "owner", input: { answer: true } });
    await activeRunId.run(waiting.id, () => decide(app, material, q));
    await drain(app);
    const redirected = events(app).slice(1).map(r => r.detail);
    expect(redirected).toMatchObject([
      { source: "interactive", via: "run", runId: waiting.id, candidate: 1, retry: 0, ordinal: 1, outcome: "http-redirect", http: 307 },
      { source: "interactive", via: "run", runId: waiting.id, candidate: 1, retry: 0, ordinal: 2, outcome: "http-ok", http: 200 },
    ]);
    expect(redirected[0].call).toBe(redirected[1].call);
    expect(received.slice(2)).toEqual(["/redirect/decisions", "/decisions"]);
    expect(hasSubscribers("undici:request:bodySent")).toBe(subscribed);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

it("计量库被另一连接锁住时，真实 loopback 决策和主计时器不等写；恢复后还能入账", async () => {
  let received = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      received++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ answers: [{ name: "q", type: "predicate", probability: 0.8 }] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const { app } = setup("openai", `http://127.0.0.1:${port}`);
  const other = openDatabase(app.home, app.config);
  try {
    await expect(decide(app, material, q)).resolves.toMatchObject({ choice: "yes" });
    await drain(app); // Warm the worker and verify the connection before taking the write lock.
    let stored = 1;
    expect(events(app)).toHaveLength(stored);

    if (dbBackend(app.db) === "postgres") {
      exec(other, "begin immediate"); // Omem's global writer advisory lock.
      await expect(decide(app, material, q)).resolves.toMatchObject({ choice: "yes" });
      await drain(app);
      expect(events(app)).toHaveLength(++stored);
      exec(other, "rollback");
      exec(other, "begin");
      exec(other, "lock table decision_send_samples in share row exclusive mode");
    } else exec(other, "begin immediate");
    const start = performance.now();
    const [result, timer] = await Promise.all([decide(app, material, q), delay(25).then(() => performance.now() - start)]);
    expect(result).toMatchObject({ choice: "yes" });
    expect(Math.max(timer, performance.now() - start)).toBeLessThan(900);
    await drain(app); // Timeout only the isolated writer, not model or service.
    expect(received).toBe(stored + 1);
    expect(events(app)).toHaveLength(stored);
    expect(decisionSendQueueStatus(app)).toMatchObject({ sends: 1, pending: 0 });
    exec(other, "rollback");

    await expect(decide(app, material, q)).resolves.toMatchObject({ choice: "yes" });
    await drain(app);
    expect(events(app).map(row => row.detail.outcome)).toEqual(Array(stored + 1).fill("http-ok"));
    expect(received).toBe(stored + 2);
  } finally {
    if (inTx(other)) exec(other, "rollback");
    other.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("等待中的有界队列按物理发送合并状态，过载丢样本并计数", () => {
  const { app } = setup();
  for (let n = 0; n < DECISION_SEND_PENDING_MAX; n++)
    expect(enqueueDecisionSample(app, { key: "fixture:" + n, at: 1, detail: "{}", insert: true })).toBe(true);
  expect(enqueueDecisionSample(app, { key: "fixture:0", at: 1, detail: '{"done":1}', insert: false })).toBe(true);
  expect(enqueueDecisionSample(app, { key: "overflow", at: 1, detail: "{}", insert: true })).toBe(false);
  expect(decisionSendQueueStatus(app)).toMatchObject({ pending: DECISION_SEND_PENDING_MAX, sends: 1 });
});

it("关闭从未启用的队列后，空闲清理也不会拉起新的连接", async () => {
  const { app } = setup();
  await stopDecisionSendQueue(app);
  enqueueDecisionCleanup(app);
  expect(enqueueDecisionSample(app, { key: "fixture-after-close", at: Date.now(), detail: "{}", insert: true })).toBe(false);
  expect(decisionSendQueueStatus(app)).toMatchObject({ pending: 0, sends: 0 });
});

it.skipIf(!pgMode)("整批使用一个 PostgreSQL 连接，关闭后释放回原有连接数", async () => {
  const { app } = setup();
  const connected = () => Number(one<{ n: number }>(app.db,
    "select count(*) n from pg_stat_activity where datname=current_database()")!.n);
  const before = connected();
  for (let i = 0; i < 60; i++)
    enqueueDecisionSample(app, { key: "fixture-connection:" + i, at: Date.now(), detail: "{}", insert: true });
  await drain(app);
  expect(events(app)).toHaveLength(60);
  expect(connected()).toBe(before + 1);
  await stopDecisionSendQueue(app);
  await vi.waitFor(() => expect(connected()).toBe(before));
});
