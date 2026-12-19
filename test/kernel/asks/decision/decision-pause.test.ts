import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { readFileSync, rmSync } from "node:fs";
import { expect, it } from "vitest";
import { decide, resetDecisionCooldownForTests } from "../../../../src/kernel/asks/decision.ts";
import { DecisionCooling, decisionPause } from "../../../../src/kernel/asks/decision-pause.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { stopDecisionSendQueue } from "../../../../src/kernel/base/diagnostics/decision-send-queue.ts";
import { testApp, openHome } from "../../../helpers.ts";

it("真实 POST 拿到 429 后，重新打开同一数据目录仍不发送；其他模型、轮换的新 key 不受影响", async () => {
  const question = { type: "yesno" as const, instructions: "值得看吗" };
  const material = "synthetic-fixture-source";
  const credential = "synthetic-fixture-key";
  let count = 0;
  const server = createServer((req, res) => {
    count++;
    req.resume();
    res.setHeader("content-type", "application/json");
    if (count === 1) { res.setHeader("retry-after", "900"); res.writeHead(429); res.end('{"error":{"message":"synthetic-fixture-error"}}'); }
    else res.end('{"answers":[{"name":"q","probability":0.9}]}');
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  let app = testApp();
  const home = app.home;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing loopback address");
  const p = { id: "local-fixture", name: "本机演示", kind: "openai" as const, baseUrl: `http://127.0.0.1:${address.port}`, backends: [] };
  const choose = (model: string) => {
    app.config.ai.providers = [p];
    app.config.ai.decision = { provider: p.id, model, fallback: "none", gatekeeper: true };
  };
  try {
    choose("model-a"); setKey(home, p.id, credential);
    await expect(decide(app, material, question)).rejects.toThrow("429");
    expect(count).toBe(1);
    await stopDecisionSendQueue(app); app.db.close(); resetDecisionCooldownForTests();
    app = openHome(home); choose("model-a");
    await expect(decide(app, material, question)).rejects.toBeInstanceOf(DecisionCooling);
    expect(count).toBe(1);
    choose("model-b"); await expect(decide(app, material, question)).resolves.toMatchObject({ choice: "yes" });
    choose("model-a"); setKey(home, p.id, credential + "-rotated"); await expect(decide(app, material, question)).resolves.toMatchObject({ choice: "yes" });
    expect(count).toBe(3);
    const saved = readFileSync(join(home, "secrets", "decision-pauses.db"));
    for (const secret of [credential, material, "synthetic-fixture-error", "127.0.0.1", p.id, "model-a"]) expect(saved.includes(Buffer.from(secret))).toBe(false);
  } finally {
    server.closeAllConnections(); await new Promise<void>(r => server.close(() => r()));
    await stopDecisionSendQueue(app); app.db.close(); rmSync(home, { recursive: true, force: true }); resetDecisionCooldownForTests();
  }
});

it("孤立的欠费文字、5xx 和输入错误不熔断；到期并发只放一个恢复探测", () => {
  const app = testApp();
  const gate = () => decisionPause(app, "fixture", "openai", "https://fixture.invalid", "m", "fake");
  const first = gate(), other = gate(), now = Date.now();
  const denied = (status: number, after: string) => new Response("{}", { status, headers: { "Retry-After": after } });
  try {
    first.refused(denied(503, "3600"), "quota limit");
    first.refused(denied(400, "3600"), '{"error":{"message":"credit quota exceeded"}}');
    first.before(now + 10000); other.before(now + 10000);
    first.refused(denied(429, "0"), "");
    first.before(now + 10000);
    expect(() => other.before(now + 10000)).toThrow(DecisionCooling);
    // A new quota response cannot be erased by the old probe's late success.
    other.refused(denied(429, new Date(now + 3600000).toUTCString()), "");
    first.finish();
    expect(() => other.before(now + 10000)).toThrow(DecisionCooling);
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
