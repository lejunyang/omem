// A3 deliberately exists only at the synthetic transport seam. It is never loaded by App/CLI.
import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { AI_MINUTE, aiRateLimit, AiRateLimitWaitExpired } from "../../../../src/kernel/agent/ai/ai-rate-limit.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { decide, resetDecisionCooldownForTests, setDecisionTransportForTests } from "../../../../src/kernel/asks/decision.ts";
import { nativeDecisionTransport, type DecisionTransport } from "../../../../src/kernel/asks/decision-transport.ts";
import { stopDecisionSendQueue } from "../../../../src/kernel/base/diagnostics/decision-send-queue.ts";
import { activeRunId } from "../../../../src/kernel/runs/active-run.ts";
import { sqliteTestApp } from "../../../helpers.ts";

const q = { type: "yesno" as const, instructions: "fixture-instructions" }, material = "fixture-material";
const arkOk = () => Response.json({ answers: { q: { type: "noul", noul: 0.9 } } });
const openAiOk = () => Response.json({ answers: [{ name: "q", type: "predicate", probability: 0.8 }] });
const apps: ReturnType<typeof sqliteTestApp>[] = [];

function setup(openaiBase = "https://model.example.invalid", arkBase = "https://ark.example.invalid/api/v3") {
  const app = sqliteTestApp();
  apps.push(app);
  const a = { id: "fixture-ark-alias", kind: "ark" as const, name: "模拟 A", baseUrl: arkBase, backends: [] };
  const b = { id: "fixture-openai-alias", kind: "openai" as const, name: "模拟 B", baseUrl: openaiBase, backends: [] };
  app.config.ai.providers = [a, b];
  const ark = { provider: a.id, model: "ep-fixture-model" }, openai = { provider: b.id, model: "fixture-model-other" };
  setKey(app.home, a.id, "fixture-api-key-a"); setKey(app.home, b.id, "fixture-api-key-b");
  app.config.ai.decision = { ...app.config.ai.decision, ...ark, others: [openai], pick: "fixed" };
  return { app, ark, openai };
}
afterEach(async () => {
  vi.useRealTimers();
  setDecisionTransportForTests(null);
  resetDecisionCooldownForTests();
  for (const app of apps.splice(0)) {
    await stopDecisionSendQueue(app);
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

// These are the applicability gaps of the real decision boundary, not synthetic authority inputs.
// App run history, credential/router aliases or observed usage must not fill any of them.
const absentAuthority = [
  "registered-root-and-stable-business-invocation", "current-beneficiary-and-resource-scope",
  "effective-sender-and-source-grant-version", "approved-payer-and-canonical-upstream-account",
  "current-policy-account-windows-and-four-durable-buckets", "shared-send-gate-and-attempt-bound-outcome",
] as const;
type Sample = Readonly<{
  legacy: "entered-send";
  stage: "decision-request";
  strictCoverage: "not-eligible" | "outside-pilot";
  missing: typeof absentAuthority | readonly [];
  physicalPostWitnesses: number;
  extraPostsInsideTransport: number;
  redirect: "reject-in-old-path" | "follow-possible" | "follow-observed";
}>;
// Route is declared by the fixture exercising a specific host branch, never inferred from URL or data.
function compareInTest(transport: DecisionTransport, samples: Sample[], route: "cloud" | "local-judge" = "cloud"): DecisionTransport {
  return async (url, init, sent) => {
    let posts = 0, redirected = false;
    try {
      const response = await transport(url, init, () => { posts++; return sent(); });
      redirected = response.redirected;
      return response; // No extra call, no read of the response stream.
    } finally {
      samples.push({
        legacy: "entered-send", stage: "decision-request", strictCoverage: route === "cloud" ? "not-eligible" : "outside-pilot",
        missing: route === "cloud" ? absentAuthority : [], physicalPostWitnesses: posts, extraPostsInsideTransport: Math.max(0, posts - 1),
        redirect: init.redirect === "error" ? "reject-in-old-path" : redirected ? "follow-observed" : "follow-possible",
      });
    }
  };
}

it("only the explicitly wrapped fixture compares; old fallbacks, answers and transport call count are identical", async () => {
  const { app } = setup(), original = structuredClone(app.config.ai.decision);
  // Deliberately exercise a real run reference and a historical payer in the synthetic DB.
  createUser(app, { id: "fixture-member", name: "示例成员" });
  const job = createRun(app, { kind: "heartbeat", title: "fixture-title", userId: "fixture-member" });
  run(app.db, "update runs set payer_id=? where id=?", "fixture-historical-payer", job.id);
  const samples: Sample[] = [], route: string[] = [];
  const reply: DecisionTransport = async (url, _init, sent) => {
    sent();
    if (url.endsWith("/decisions")) { route.push("backup"); return openAiOk(); }
    route.push("first"); return new Response("fixture-provider-error", { status: 503 });
  };
  const ask = () => activeRunId.run(job.id, () => decide(app, material, q, { probe: true }));
  setDecisionTransportForTests(reply);
  const without = await ask();
  expect(route).toEqual(["first", "backup"]);
  expect(samples).toEqual([]);
  route.length = 0;
  setDecisionTransportForTests(compareInTest(reply, samples));
  expect(await ask()).toEqual(without);
  expect(route).toEqual(["first", "backup"]);
  expect(app.config.ai.decision).toEqual(original);
  const fact = { legacy: "entered-send", stage: "decision-request", strictCoverage: "not-eligible",
    missing: absentAuthority, physicalPostWitnesses: 1, extraPostsInsideTransport: 0 };
  expect(samples).toEqual([{ ...fact, redirect: "reject-in-old-path" }, { ...fact, redirect: "follow-possible" }]);
  expect(JSON.stringify(samples)).not.toContain("fixture-");
  expect(JSON.stringify(samples)).not.toContain(job.id);
});

it("StartLux reaches the same closure but stays outside the cloud trial even with the cloud minute queue full", async () => {
  const { app, ark } = setup(), samples: Sample[] = [];
  app.config.guard.provider = "startlux";
  app.config.guard.url = "https://judge.example.invalid/";
  app.config.ai.providers[0].limits = { rpm: 1 };
  await aiRateLimit(app, app.config.ai.providers[0], ark.model)!.acquire(1, { signal: new AbortController().signal });

  const fake: DecisionTransport = async (_url, _init, sent) => {
    sent();
    return Response.json({ answers: { q: { type: "choice", probabilities: { yes: .8, no: .2 } } } });
  };
  setDecisionTransportForTests(compareInTest(fake, samples, "local-judge"));
  await expect(decide(app, material, q, { only: { provider: "startlux", model: "" }, timeoutMs: 5000, probe: true }))
    .resolves.toMatchObject({ choice: "yes", by: "StartLux-Decision（本机）" });
  expect(samples).toMatchObject([{ legacy: "entered-send", strictCoverage: "outside-pilot", missing: [], physicalPostWitnesses: 1 }]);
});

it("observes each re-entry caused by the old minute retry, never a queued wait", async () => {
  const { app, ark } = setup();
  vi.useFakeTimers();
  app.config.ai.providers[0].limits = { rpm: 4 };
  const samples: Sample[] = [];
  let transportCalls = 0;
  setDecisionTransportForTests(compareInTest(async (_url, _init, sent) => {
    sent();
    return ++transportCalls === 1
      ? Response.json({ error: { code: "ModelAccountRpmRateLimitExceeded", message: "per minute" } }, { status: 429 })
      : arkOk();
  }, samples));
  const pending = decide(app, material, q, { only: ark, timeoutMs: AI_MINUTE * 2, probe: true });
  await vi.advanceTimersByTimeAsync(15);
  expect(samples).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(AI_MINUTE - 30);
  expect(transportCalls).toBe(1);
  await vi.advanceTimersByTimeAsync(40);
  await expect(pending).resolves.toMatchObject({ choice: "yes" });
  expect(transportCalls).toBe(2);
  expect(samples.map(r => [r.legacy, r.physicalPostWitnesses, r.strictCoverage])).toEqual([
    ["entered-send", 1, "not-eligible"], ["entered-send", 1, "not-eligible"],
  ]);
});

it("nothing enters the closure on queue expiry; a transport throwing without a witness is still not proof of no send", async () => {
  const { app, ark } = setup();
  const provider = app.config.ai.providers[0], samples: Sample[] = [];
  provider.limits = { rpm: 1 };
  const wire = vi.fn(async () => { throw new TypeError("fixture-network-error"); });
  setDecisionTransportForTests(compareInTest(wire, samples));
  await aiRateLimit(app, provider, ark.model)!.acquire(1, { signal: new AbortController().signal });
  await expect(decide(app, material, q, { only: ark, timeoutMs: 100, probe: true })).rejects.toBeInstanceOf(AiRateLimitWaitExpired);
  expect(wire).not.toHaveBeenCalled();
  expect(samples).toEqual([]);
  provider.limits = undefined;
  await expect(decide(app, material, q, { only: ark, probe: true })).rejects.toThrow("fixture-network-error");
  expect(wire).toHaveBeenCalledTimes(1);
  expect(samples).toMatchObject([{ legacy: "entered-send", physicalPostWitnesses: 0, strictCoverage: "not-eligible" }]);
  expect(JSON.stringify(samples)).not.toContain("fixture-network-error");
});

it("native redirects and retries below the closure do not get another pre-send gate", async () => {
  const seen: string[] = [];
  let misdirected = false;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push(req.method!);
      if (req.url === "/post/decisions") { res.writeHead(307, { location: "/decisions" }).end(); return; }
      if (req.url === "/get/decisions") { res.writeHead(302, { location: "/decisions" }).end(); return; }
      if (req.url === "/retry/decisions" && !misdirected) { misdirected = true; res.writeHead(421).end(); return; }
      res.end(JSON.stringify({ answers: [{ name: "q", type: "predicate", probability: .8 }] }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  try {
    const { app, openai } = setup(origin + "/post"), samples: Sample[] = [];
    const local: DecisionTransport = (url, init, sent) => {
      if (new URL(url).origin !== origin) throw new Error("fixture allows loopback only");
      return nativeDecisionTransport(url, init, sent);
    };
    setDecisionTransportForTests(compareInTest(local, samples));
    await expect(decide(app, material, q, { only: openai, probe: true })).resolves.toMatchObject({ choice: "yes" });
    app.config.ai.providers[1].baseUrl = origin + "/get";
    await expect(decide(app, material, q, { only: openai, probe: true })).resolves.toMatchObject({ choice: "yes" });
    app.config.ai.providers[1].baseUrl = origin + "/retry";
    await expect(decide(app, material, q, { only: openai, probe: true })).resolves.toMatchObject({ choice: "yes" });
    expect(seen).toEqual(["POST", "POST", "POST", "GET", "POST", "POST"]);
    expect(samples).toMatchObject([
      { redirect: "follow-observed", physicalPostWitnesses: 2, extraPostsInsideTransport: 1, strictCoverage: "not-eligible" },
      { redirect: "follow-observed", physicalPostWitnesses: 1, extraPostsInsideTransport: 0, strictCoverage: "not-eligible" },
      { redirect: "follow-possible", physicalPostWitnesses: 2, extraPostsInsideTransport: 1, strictCoverage: "not-eligible" },
    ]);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
