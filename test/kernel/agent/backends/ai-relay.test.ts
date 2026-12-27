import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { boot } from "../../../../src/main.ts";
import { classifyError } from "../../../../src/kernel/agent/ai/ai-errors.ts";
import { keyEnv, setKey, setModelListFetchForTests, useKeyHome } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { answerRelay, registerRelayClient, relayUsage, relayToken, useRelayBase } from "../../../../src/kernel/agent/ai/ai-relay-addr.ts";
import { aiRateLimitStats, AI_MINUTE } from "../../../../src/kernel/agent/ai/ai-rate-limit.ts";
import { onKeyModels, relayFailure, relayStats, setRelayFetchForTests, setRelayWaitForTests } from "../../../../src/kernel/agent/ai/ai-relay.ts";
import { configSchema, keyedProfiles } from "../../../../src/core/config.ts";
import { downReason, outOfQuotaUntil } from "../../../../src/kernel/agent/backends/capacity.ts";
import { codexErrorReply } from "../../../../src/kernel/agent/acp/acp.ts";
import { isRetryableAgentError } from "../../../../src/kernel/agent/run/runner.ts";
import { decide, decisionOrder, resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp, readyHome, rested, until } from "../../../helpers.ts";
import { all } from "../../../../src/core/db.ts";

const servers: Awaited<ReturnType<typeof boot>>[] = [];
afterAll(() => { useRelayBase(null); });
afterEach(async () => {
  setRelayFetchForTests(null);
  setRelayWaitForTests(null);
  setModelListFetchForTests(null);
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
  vi.useRealTimers();
  for (const { app, server } of servers.splice(0)) {
    stopWorker(); await server.close(); await rested(); app.db.close();
  }
});

const body = (o: unknown) => JSON.stringify(o);

describe("provider errors by kind", () => {
  it("reads Volcengine Ark's codes", () => {
    const ark = (status: number, code: string) => classifyError("ark", status, body({ error: { code, message: "x. Request id: 1", type: "T" } })).kind;
    expect(ark(429, "RateLimitExceeded.EndpointRPMExceeded")).toBe("rate");
    expect(ark(429, "ModelAccountTpmRateLimitExceeded")).toBe("rate");
    expect(ark(429, "ServerOverloaded")).toBe("rate");
    expect(ark(429, "RequestBurstTooFast")).toBe("rate");
    expect(ark(429, "ModelAccountTpdRateLimitExceeded")).toBe("daily");
    expect(ark(429, "SetLimitExceeded")).toBe("quota");
    expect(ark(429, "AccountQuotaExceeded")).toBe("quota");
    expect(ark(429, "QuotaExceeded.AgentPlanQuotaExceeded")).toBe("quota");
    expect(ark(403, "AccountOverdueError")).toBe("quota");
    expect(ark(401, "AuthenticationError")).toBe("auth");
    expect(ark(404, "InvalidEndpointOrModel.ModelIDAccessDisabled")).toBe("config");
    expect(ark(404, "ModelNotOpen")).toBe("config");
    expect(ark(500, "InternalServiceError")).toBe("server");
    expect(ark(400, "InputTextSensitiveContentDetected")).toBe("input");
    expect(classifyError("ark", 429, body({ error: { code: "SetLimitExceeded", message: "reached. Request id: 0217x" } }))).toEqual({ kind: "quota", code: "SetLimitExceeded", message: "reached." });
  });

  it("reads OpenAI's, Anthropic's and Cloudflare's, and the usual words for anyone else", () => {
    expect(classifyError("openai", 429, body({ error: { code: "insufficient_quota", type: "insufficient_quota", message: "You exceeded your current quota" } })).kind).toBe("quota");
    expect(classifyError("openai", 429, body({ error: { code: "rate_limit_exceeded", message: "Rate limit reached for gpt-6 on tokens per min (TPM)" } })).kind).toBe("rate");
    expect(classifyError("openai", 429, body({ error: { code: "rate_limit_exceeded", message: "Rate limit reached on requests per day (RPD)" } })).kind).toBe("daily");
    expect(classifyError("openai", 401, body({ error: { code: "invalid_api_key", message: "Incorrect API key" } })).kind).toBe("auth");
    expect(classifyError("anthropic", 400, body({ type: "error", error: { type: "billing_error", message: "Your credit balance is too low" } })).kind).toBe("quota");
    expect(classifyError("anthropic", 529, body({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })).kind).toBe("rate");
    expect(classifyError("cloudflare", 429, body({ success: false, errors: [{ code: 3036, message: "Account limited: you have used up your daily free allocation of 10,000 neurons" }] })).kind).toBe("daily");
    expect(classifyError("cloudflare", 429, body({ success: false, errors: [{ code: 3040, message: "Capacity temporarily exceeded" }] })).kind).toBe("rate");
    expect(classifyError("openai-compatible", 429, body({ error: { message: "too many requests" } })).kind).toBe("rate");
    expect(classifyError("openai-compatible", 402, "Payment Required").kind).toBe("quota");
    expect(classifyError("openai-compatible", 502, "<html>bad gateway</html>").kind).toBe("server");
  });

  it("sends an agent's side calls for its vendor's model to the key's model", () => {
    const p = { keyModels: ["ep-1", "ep-2"], model: "ep-2" };
    const out = (b: unknown) => JSON.parse(onKeyModels(p, Buffer.from(JSON.stringify(b)))!.toString());
    expect(out({ model: "gpt-5.6-luna", input: "title" })).toEqual({ model: "ep-2", input: "title" });
    expect(out({ model: "ep-1" })).toEqual({ model: "ep-1" });
    expect(onKeyModels({ model: "x" }, Buffer.from('{"model":"gpt"}'))!.toString()).toBe('{"model":"gpt"}');
  });

  it("turns Codex's error replies into failures", () => {
    const busy = codexErrorReply("exceeded retry limit, last status: 429 Too Many Requests\n");
    expect(busy && isRetryableAgentError(busy)).toBe(true);
    expect(codexErrorReply("We’re currently experiencing high demand, which may cause temporary errors.")).toMatchObject({ kind: "rate-limit" });
    expect(codexErrorReply("unexpected status 403 Forbidden: The account is overdue.")).toMatchObject({ kind: "other" });
    expect(codexErrorReply("我查了一下，状态码 429 表示限流。")).toBeNull();
    // The logged-in account cannot use the model: a failed turn that another model or backend can take.
    const refused = codexErrorReply("The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.\n\n");
    expect(refused).toMatchObject({ kind: "unavailable", model: "gpt-6.2-sol" });
    expect(refused && isRetryableAgentError(refused)).toBe(true);
  });
});

describe("the API-key relay", () => {
  it("points the backends at omem and gives them a token instead of the key", () => {
    const home = mkdtempSync(join(tmpdir(), "omem-relay-"));
    useKeyHome(home);
    setKey(home, "ark", "real-ark-key");
    useRelayBase("http://127.0.0.1:4999/");
    try {
      const keyed = keyedProfiles(configSchema.parse({ ai: { providers: [{ id: "ark", kind: "ark", baseUrl: "https://ark.example.com/api/v3", model: "ep-1", backends: ["codex", "claude", "opencode"] }] } }));
      const by = Object.fromEntries(keyed.map((p) => [p.id, p]));
      expect(JSON.parse(by["codex@ark"].env.CODEX_CONFIG).model_providers["omem-key"].base_url).toBe("http://127.0.0.1:4999/api/ai/relay/ark/codex%40ark/openai");
      // Ark's Anthropic-shaped address is known: Claude Code is made without a check.
      expect(by["claude@ark"].env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:4999/api/ai/relay/ark/claude%40ark/anthropic");
      expect(JSON.parse(by["opencode@ark"].env.OPENCODE_CONFIG_CONTENT).provider["omem-key"].options.baseURL).toBe("http://127.0.0.1:4999/api/ai/relay/ark/opencode%40ark/openai");
      expect(keyEnv(by["codex@ark"])).toMatchObject({ OMEM_AI_KEY: relayToken("codex@ark") });
      expect(JSON.stringify(keyEnv(by["claude@ark"]))).not.toContain("real-ark-key");
      expect(by["codex@ark"].env.OMEM_AI_BASE_URL).toBeUndefined();
    } finally {
      useRelayBase(null);
    }
  });

  it("passes requests on with the key, waits out short limits, stops runs on spent quota", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-relay-"));
    const b = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    servers.push(b);
    const app = b.app;
    app.config.ai.providers = [{ id: "ark", name: "方舟", kind: "ark", baseUrl: "https://ark.example.com/api/v3", model: "ep-1", backends: ["codex", "claude"] }] as never;
    setKey(app.home, "ark", "real-ark-key");
    setModelListFetchForTests(async () => new Response(body({ data: [] })));
    const codex = keyedProfiles(app.config).find((p) => p.id === "codex@ark")!;
    const relay = `${app.baseUrl}/api/ai/relay/ark/${encodeURIComponent("codex@ark")}/openai`;
    const call = (token = relayToken("codex@ark"), path = "/responses") =>
      fetch(relay + path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body({ model: "ep-1", input: "hi" }) });

    expect((await call("wrong")).status).toBe(401);

    // Streamed through, with the real key and the body as sent.
    const seen: { url: string; auth: string | null; body: string }[] = [];
    let answer: () => Response = () => new Response("data: hello\n\n", { headers: { "content-type": "text/event-stream" } });
    setRelayFetchForTests((async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: Buffer.from(init.body as Uint8Array).toString() });
      return answer();
    }) as unknown as typeof fetch);
    const ok = await call();
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("text/event-stream");
    expect(await ok.text()).toBe("data: hello\n\n");
    expect(seen[0]).toEqual({ url: "https://ark.example.com/api/v3/responses", auth: "Bearer real-ark-key", body: body({ model: "ep-1", input: "hi" }) });

    // A per-minute limit: tried again here, then handed on as 429; the key set aside for a minute.
    seen.length = 0;
    const waits: number[] = [];
    setRelayWaitForTests(async (ms) => { waits.push(ms); });
    answer = () => new Response(body({ error: { code: "RateLimitExceeded.EndpointRPMExceeded", message: "rpm" } }), { status: 429 });
    const started = Date.now();
    const limited = await call();
    expect(limited.status).toBe(429);
    expect(seen.length).toBe(4);
    expect(waits).toEqual([2000, 5000, 10000]);
    expect(await downReason(app, codex)).toMatch(/限流/);
    expect(relayFailure(app, codex, started)).toMatchObject({ kind: "rate-limit" });

    // Spent quota: once, passed on as 400 (no agent retries it), the key out until checked, the owner told.
    seen.length = 0;
    answer = () => new Response(body({ error: { code: "SetLimitExceeded", message: "limit reached" } }), { status: 429 });
    const spent = await call();
    expect(spent.status).toBe(400);
    expect(spent.headers.get("x-omem-relay-status")).toBe("429");
    expect(seen.length).toBe(1);
    expect(await outOfQuotaUntil(app, codex)).toBeTruthy();
    const failure = relayFailure(app, codex, started)!;
    expect(failure).toMatchObject({ kind: "quota" });
    expect(failure.resetAt!.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect(await all(app.db, "select title from notifications")).toEqual([{ title: "API key「方舟」额度用完或欠费" }]);

    // The API key page says so; a passing check brings it back.
    const view = await (await fetch(`${app.baseUrl}/api/ai`)).json();
    expect(view.providers[0].paused.message).toMatch(/SetLimitExceeded/);
    expect(view.providers[0].relay.counts).toEqual({ rate: 1, quota: 1 });
    expect(view.providers[0].rateLimit).toBeNull();
    setRelayFetchForTests(null);
  });

  async function setupLimited(limits: { rpm?: number; tpm?: number; backgroundWaitMinutes?: number }, kind = "ark") {
    const b = await boot(await readyHome(mkdtempSync(join(tmpdir(), "omem-relay-limits-"))), { port: 0, quiet: true, background: false });
    servers.push(b);
    const providers = configSchema.parse({
      ai: { providers: [{ id: "ark", kind, baseUrl: "https://ark.example.com/api/v3", models: ["ep-example"], backends: ["codex", "claude"], limits }] },
    }).ai.providers;
    b.app.config.ai.providers = providers;
    setKey(b.app.home, "ark", "example-key");
    setModelListFetchForTests(async () => new Response(body({ data: [] })));
    const stats = () => aiRateLimitStats(b.app, providers[0])!;
    const call = (path: string, fields: Record<string, unknown> = {}, backend = "codex", token = relayToken(`${backend}@ark`)) =>
      b.server.inject({ method: "POST", url: `/api/ai/relay/ark/${backend}%40ark/${backend === "claude" ? "anthropic" : "openai"}/${path}`,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        payload: body({ model: "ep-example", input: "hi", max_tokens: 1, ...fields }) });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    return { ...b, stats, call };
  }

  it("keeps split usage for one prompt without a minute limit, once per stream and isolated by client", async () => {
    const { call, app } = await setupLimited({});
    delete app.config.ai.providers[0].limits;
    const usage = relayUsage();
    const client = registerRelayClient("codex@ark", vi.fn(), { usage });
    try {
      usage.begin();
      const late = usage.current()!;
      setRelayFetchForTests(async () => new Response('data: {"usage":{"prompt_tokens":10,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":8}}}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } }));
      await call("chat/completions", { stream: true }, "codex", client.token);
      await call("chat/completions", { stream: true });
      setRelayFetchForTests(async () => Response.json({ usage: { input_tokens: 2, cache_read_input_tokens: 4, cache_creation_input_tokens: 6, output_tokens: 1 } }));
      await call("responses", {}, "codex", client.token);
      expect(usage.end()).toEqual({ input: 22, output: 4, cached: 12 });
      usage.begin();
      late({ input: 7, output: 2 });
      setRelayFetchForTests(async () => Response.json({ usage: { total_tokens: 33 } }));
      await call("responses", {}, "codex", client.token);
      expect(usage.end()).toBeUndefined();
    } finally { client.close(); }
  });

  it("waits out an upstream RPM error without pausing the key or returning 429, and says how long", async () => {
    const { app, server, call, stats } = await setupLimited({ rpm: 10 });
    const profile = keyedProfiles(app.config).find((p) => p.id === "codex@ark")!;
    const running = vi.fn(), unrelated = vi.fn();
    const client = registerRelayClient(profile.id, running);
    const otherClient = registerRelayClient(profile.id, unrelated);
    try {
      let attempts = 0;
      const oldWait = vi.fn(async () => {});
      setRelayWaitForTests(oldWait);
      setRelayFetchForTests(async () => ++attempts === 1
        ? new Response(body({ error: { code: "ModelAccountRpmRateLimitExceeded" } }), { status: 429 })
        : Response.json({ usage: { input_tokens: 3, output_tokens: 1 } }));
      const start = Date.now();
      const pending = call("responses", {}, "codex", client.token);
      // vi.waitFor 会推进假时钟，连等数据库的时间也算进限流。
      await until(() => stats().windows[0]?.queued === 1 && stats().windows[0]?.blockedUntil);
      expect(stats().windows[0]).toMatchObject({ queued: 1, blockedUntil: expect.any(Number) });
      expect(attempts).toBe(1);
      expect(await downReason(app, profile)).toBeNull();
      expect(relayFailure(app, profile, start)).toBeNull();
      // Ark refills all the time: the first pause is a quarter of a minute.
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await pending).statusCode).toBe(200);
      expect(attempts).toBe(2);
      expect(oldWait).not.toHaveBeenCalled();
      expect(running.mock.calls).toEqual([
        ["提供方按每分钟限额拒绝了这次请求（ModelAccountRpmRateLimitExceeded），15 秒后再发"],
        ["按 API key 的限额等了 15 秒", { ms: 15_000 }],
      ]);
      expect(unrelated).not.toHaveBeenCalled();
      expect(await downReason(app, profile)).toBeNull();
      const view = (await server.inject({ method: "GET", url: "/api/ai" })).json();
      expect(view.providers[0]).toMatchObject({ limits: { rpm: 10 }, relay: null, rateLimit: {
        waits: { count: 1, ms: 15_000 }, windows: [{ model: "ep-example", requests: 2, tokens: 4, queued: 0 }],
      } });
    } finally {
      client.close();
      otherClient.close();
    }
  });

  it("a conversation's request does not wait minutes in the key's queue: it is refused at once as a rate limit", async () => {
    const { app, call, stats } = await setupLimited({ rpm: 1 });
    const profile = keyedProfiles(app.config).find((p) => p.id === "codex@ark")!;
    const chat = vi.fn(), background = vi.fn();
    const talking = registerRelayClient(profile.id, chat, { maxWaitMs: () => 30_000 });
    const working = registerRelayClient(profile.id, background);
    try {
      setRelayFetchForTests(async () => Response.json({ usage: { input_tokens: 3, output_tokens: 1 } }));
      const start = Date.now();
      expect((await call("responses", {}, "codex", working.token)).statusCode).toBe(200);
      // The minute's one request is spent: the next one would wait about a minute.
      const refused = await call("responses", {}, "codex", talking.token);
      expect(refused.statusCode).toBe(429);
      expect(refused.json().error).toMatchObject({ code: "omem_relay_wait" });
      expect(chat).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("对话不等"));
      expect(stats().windows[0]).toMatchObject({ queued: 0 });
      expect(relayFailure(app, profile, start)).toMatchObject({ kind: "rate-limit" });
      // A background run on the same key still waits its turn.
      const queued = call("responses", {}, "codex", working.token);
      await vi.waitFor(() => expect(stats().windows[0]).toMatchObject({ queued: 1 }));
      await vi.advanceTimersByTimeAsync(AI_MINUTE);
      expect((await queued).statusCode).toBe(200);
      expect(background).toHaveBeenCalledExactlyOnceWith("按 API key 的限额等了 60 秒", { ms: expect.any(Number) });
    } finally {
      talking.close();
      working.close();
    }
  });

  it("puts an answer ahead of background work in the key's queue; the same process's background turn neither goes ahead nor is refused", async () => {
    const { app, call, stats } = await setupLimited({ rpm: 1 });
    const profile = keyedProfiles(app.config).find((p) => p.id === "codex@ark")!;
    // One conversation process: a wake-up turn first, then the owner's answer.
    let answering = false;
    const conversation = registerRelayClient(profile.id, vi.fn(), answerRelay(() => answering));
    const working = registerRelayClient(profile.id, vi.fn());
    const sent: string[] = [];
    try {
      setRelayFetchForTests(async (_url, init) => {
        sent.push(JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)).input);
        return Response.json({ usage: { input_tokens: 3, output_tokens: 1 } });
      });
      expect((await call("responses", { input: "first" }, "codex", working.token)).statusCode).toBe(200);
      const background = call("responses", { input: "background" }, "codex", working.token);
      await vi.waitFor(() => expect(stats().windows[0]).toMatchObject({ queued: 1 }));
      const wake = call("responses", { input: "wake" }, "codex", conversation.token);
      await vi.waitFor(() => expect(stats().windows[0]).toMatchObject({ queued: 2 }));
      answering = true;
      const answer = call("responses", { input: "answer" }, "codex", conversation.token);
      await vi.waitFor(() => expect(stats().windows[0]).toMatchObject({ queued: 3 }));
      for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(AI_MINUTE);
      expect((await Promise.all([answer, background, wake])).map((r) => r.statusCode)).toEqual([200, 200, 200]);
      expect(sent).toEqual(["first", "answer", "background", "wake"]);
    } finally {
      conversation.close();
      working.close();
    }
  });

  it("shares TPM across relay formats and reconciles Chat and Anthropic streaming usage", async () => {
    const { call, stats } = await setupLimited({ tpm: 150 });
    const frames = [
      'event: message_start\r\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3,"cache_read_input_tokens":4,"output_tokens":1}}}\r\n\r\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    let endMessage!: () => void;
    const upstream = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/messages")) {
        return new Response(new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();
            controller.enqueue(encoder.encode(frames[0]));
            endMessage = () => {
              controller.enqueue(encoder.encode(frames[1] + frames[2]));
              controller.close();
            };
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }
      if (String(url).endsWith("/responses")) {
        return new Response('event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":4,"output_tokens":2}}}\n\n',
          { headers: { "content-type": "text/event-stream" } });
      }
      const request = JSON.parse(Buffer.from(init!.body as Uint8Array).toString());
      expect(request.stream_options.include_usage).toBe(true);
      return new Response('data: {"choices":[],"usage":{"total_tokens":8}}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
    });
    setRelayFetchForTests(upstream);
    const first = call("v1/messages", { model: "another-model", max_tokens: 200 }, "claude");
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(1));
    const second = call("chat/completions", { max_tokens: 89, stream: true });
    await vi.waitFor(() => expect(stats().windows[0].queued).toBe(1));
    expect(upstream).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    endMessage();
    expect((await first).body).toBe(frames.join(""));
    expect((await second).statusCode).toBe(200);
    expect((await call("responses", { max_output_tokens: 10, stream: true })).statusCode).toBe(200);
    expect(stats().windows[0]).toMatchObject({ requests: 3, tokens: 26, queued: 0 });
    expect(stats().waits.count).toBe(1);
  });

  it("gives a large background request one empty-minute retry, then switches without waiting out the key", async () => {
    const { app, call } = await setupLimited({ tpm: 1000, backgroundWaitMinutes: 30 }, "openai-compatible");
    let refuse = true;
    const fetchUpstream = vi.fn(async () => refuse
      ? Response.json({ error: { code: "RateLimitExceeded.EndpointTPMExceeded" } }, { status: 429 })
      : Response.json({ usage: { input_tokens: 900, output_tokens: 10 } }));
    setRelayFetchForTests(fetchUpstream);
    // The provider let one through once: it goes out again after a minute.
    const first = call("responses", { input: "长".repeat(6000), max_tokens: 10 });
    await vi.waitFor(() => expect(fetchUpstream).toHaveBeenCalledTimes(1));
    refuse = false;
    await vi.advanceTimersByTimeAsync(AI_MINUTE);
    expect((await first).statusCode).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
    // The estimate alone is not a refusal. Two explicit TPM refusals suffice.
    refuse = true;
    const second = call("responses", { input: "长".repeat(6000), max_tokens: 10 });
    await vi.advanceTimersByTimeAsync(AI_MINUTE);
    await vi.waitFor(() => expect(fetchUpstream).toHaveBeenCalledTimes(3));
    await vi.advanceTimersByTimeAsync(AI_MINUTE);
    const response = await second;
    expect(response.statusCode).toBe(400);
    expect(response.headers["x-omem-relay-status"]).toBe("429");
    expect(fetchUpstream).toHaveBeenCalledTimes(4);
    expect(relayStats(app, "ark")?.last.message).toContain("超过 ep-example 每分钟 1K tokens");
  });

  it("isolates an oversized answer from other prompts and does not treat RPM as TPM", async () => {
    const { app, call } = await setupLimited({ tpm: 1000 }, "openai-compatible");
    const usage = relayUsage();
    const client = registerRelayClient("codex@ark", vi.fn(), { usage, ...answerRelay(() => true) });
    const profile = keyedProfiles(app.config).find(p => p.id === "codex@ark")!;
    const started = Date.now();
    let code = "RateLimitExceeded.EndpointTPMExceeded";
    const upstream = vi.fn(async () => Response.json({ error: { code } }, { status: 429 }));
    setRelayFetchForTests(upstream);
    const send = () => call("responses", { input: "长".repeat(6000) }, "codex", client.token);
    try {
      usage.begin();
      expect((await send()).statusCode).toBe(400);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(usage.failure()).toMatchObject({ kind: "rate-limit" });
      expect(relayFailure(app, profile, started)).toBeNull();
      usage.end();
      usage.begin();
      code = "RateLimitExceeded.EndpointRPMExceeded";
      const rpm = send();
      await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(2));
      await vi.advanceTimersByTimeAsync(AI_MINUTE);
      expect((await rpm).statusCode).toBe(429);
      expect(usage.failure()).toBeUndefined();
    } finally { client.close(); }
  });

  it("keeps retrying background work past three refusals within the key's wait, then passes it on; never waits on a daily error", async () => {
    const { app, call, stats } = await setupLimited({ rpm: 10, backgroundWaitMinutes: 5 });
    const profile = keyedProfiles(app.config).find((p) => p.id === "codex@ark")!;
    let code = "RateLimitExceeded.EndpointTPMExceeded";
    const fetchUpstream = vi.fn(async () => Response.json({ error: { code } }, { status: 429 }));
    setRelayFetchForTests(fetchUpstream);
    const pending = call("responses");
    for (const [i, pause] of [15_000, 30_000, AI_MINUTE, AI_MINUTE, AI_MINUTE, AI_MINUTE].entries()) {
      await vi.waitFor(() => expect(stats().windows[0]).toMatchObject({ queued: 1, blockedUntil: expect.any(Number) }));
      expect(fetchUpstream).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(pause);
    }
    expect((await pending).statusCode).toBe(429);
    expect(fetchUpstream).toHaveBeenCalledTimes(7);
    expect(relayStats(app, "ark")?.last.message).toContain("排队重试过");
    expect(await downReason(app, profile)).toMatch(/限流/);
    code = "ModelAccountTpdRateLimitExceeded";
    expect((await call("responses")).statusCode).toBe(400);
    expect(fetchUpstream).toHaveBeenCalledTimes(8);
  });
});

it("keeps a decision model away as long as its error says", async () => {
  const app = await testApp();
  try {
    app.config.ai.providers = [{ id: "cf", name: "", kind: "cloudflare", accountId: "0".repeat(32), backends: [] }, { id: "j", name: "", kind: "typesafe", backends: [] }] as never;
    app.config.ai.decision = { provider: "cf", model: "clef-flash", others: [{ provider: "j", model: "jev-latest" }], fallback: "general", gatekeeper: true } as never;
    setKey(app.home, "cf", "k1");
    setKey(app.home, "j", "k2");
    setDecisionFetchForTests((async (url: string) => String(url).includes("cloudflare")
      ? new Response(body({ success: false, errors: [{ code: 3036, message: "daily free allocation used up" }] }), { status: 429 })
      : new Response(body({ answers: { q: { type: "noul", noul: 0.9 } } }))) as unknown as typeof fetch);
    expect((await decide(app, "材料", { type: "yesno", instructions: "要不要看" }, { task: "watch" }))?.by).toMatch(/jev-latest/);
    // Out until the owner's midnight, not the usual five minutes.
    expect((await decisionOrder(app)).map((s) => s.provider)).toEqual(["j", "cf"]);
    const { relayStats } = await import("../../../../src/kernel/agent/ai/ai-relay.ts");
    expect(relayStats(app, "cf")?.last).toMatchObject({ kind: "daily", code: "3036" });
  } finally {
    app.db.close();
  }
});
