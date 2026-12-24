import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AI_MINUTE, aiRateLimit, aiRateLimitStats, AiRateLimitWaitExpired, ANSWER_PRIORITY, FIRST_TRY_MS, setDefaultAiPriority } from "../../../../src/kernel/agent/ai/ai-rate-limit.ts";
import type { App } from "../../../../src/core/app.ts";
import { configSchema, type Config } from "../../../../src/core/config.ts";

type Provider = Config["ai"]["providers"][number];
const makeProvider = (limits?: Provider["limits"]) => configSchema.parse({
  ai: { providers: [{ id: "example", kind: "ark", limits }] },
}).ai.providers[0];
const live = () => ({ signal: new AbortController().signal });
const ID = "ep-example";

describe("API key minute limits", () => {
  let app: App;
  beforeEach(() => {
    app = {} as App;
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:40Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("validates positive integers and applies per-model overrides field by field", () => {
    expect(() => makeProvider({ rpm: 0 })).toThrow();
    expect(() => makeProvider({ models: { [ID]: { tpm: 2.1 } } })).toThrow();
    expect(aiRateLimit(app, makeProvider(), ID)).toBeUndefined();
    const provider = makeProvider({ rpm: 5, tpm: 100, models: { [ID]: { rpm: 2 } } });
    expect(aiRateLimit(app, provider, ID)?.limits).toEqual({ rpm: 2, tpm: 100 });
    expect(aiRateLimit(app, provider, "another")?.limits).toEqual({ rpm: 5, tpm: 100 });
    expect(aiRateLimit(app, makeProvider({ models: { [ID]: { rpm: 1 } } }), "another")).toBeUndefined();
  });

  it("shares a counter across callers and admits queued requests in arrival order as capacity expires", async () => {
    const provider = makeProvider({ rpm: 2 });
    const first = aiRateLimit(app, provider, ID)!;
    await first.acquire(1, live());
    await vi.advanceTimersByTimeAsync(1000);
    await aiRateLimit(app, provider, ID)!.acquire(1, live());
    const sent: number[] = [];
    const third = first.acquire(1, live()).then(() => sent.push(3));
    const fourth = first.acquire(1, live()).then(() => sent.push(4));
    await aiRateLimit(app, provider, "another")!.acquire(1, live());
    await vi.advanceTimersByTimeAsync(AI_MINUTE - 1001);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([3]);
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([third, fourth]);
    expect(sent).toEqual([3, 4]);
    expect(aiRateLimitStats(app, provider)).toMatchObject({
      waits: { count: 2, ms: 119_000 },
      windows: [{ model: ID, rpm: 2, requests: 2, tokens: 2, queued: 0 }, { model: "another", requests: 0 }],
    });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(aiRateLimitStats(app, provider)?.waits).toEqual({ count: 0, ms: 0 });
  });

  it("wakes the head immediately when actual usage frees tokens, and sends an oversized request into an empty minute", async () => {
    const queue = aiRateLimit(app, makeProvider({ tpm: 20 }), ID)!;
    const first = await queue.acquire(15, live());
    const admitted = vi.fn();
    const second = queue.acquire(10, live()).then(admitted);
    await vi.advanceTimersByTimeAsync(2000);
    expect(admitted).not.toHaveBeenCalled();
    first(9);
    await second;
    expect(queue.snapshot(Date.now())).toMatchObject({ requests: 2, tokens: 19 });
    // Larger than the whole minute: it counts as the whole minute, so it waits for both to leave the window.
    const big = vi.fn();
    const oversized = queue.acquire(80, live()).then(big);
    await vi.advanceTimersByTimeAsync(AI_MINUTE - 1);
    expect(big).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    await oversized;
    expect(queue.snapshot(Date.now())).toMatchObject({ requests: 1, tokens: 80 });
    await vi.advanceTimersByTimeAsync(AI_MINUTE);
    first(6);
    expect(queue.snapshot(Date.now())).toMatchObject({ requests: 0, tokens: 0 });
  });

  it("holds background work after the provider refused it, while an answer still gets its own try", async () => {
    const queue = aiRateLimit(app, makeProvider({ rpm: 100 }), ID)!;
    queue.defer(Date.now() + AI_MINUTE, 0);
    const sent: string[] = [];
    const background = queue.acquire(1, { ...live(), priority: 0 }).then(() => sent.push("background"));
    const answer = queue.acquire(1, { ...live(), priority: ANSWER_PRIORITY }).then(() => sent.push("answer"));
    await answer;
    expect(sent).toEqual(["answer"]);
    // A refused answer stops everyone.
    queue.defer(Date.now() + AI_MINUTE, ANSWER_PRIORITY);
    const next = queue.acquire(1, { ...live(), priority: ANSWER_PRIORITY }).then(() => sent.push("answer 2"));
    await vi.advanceTimersByTimeAsync(AI_MINUTE - 1);
    expect(sent).toEqual(["answer"]);
    await vi.advanceTimersByTimeAsync(1);
    await next;
    // The first one after a refusal goes alone; no refusal for a while means it was let in.
    expect(sent).toEqual(["answer", "answer 2"]);
    await vi.advanceTimersByTimeAsync(FIRST_TRY_MS);
    await background;
    expect(sent).toEqual(["answer", "answer 2", "background"]);
  });

  describe("after the provider refused over the minute", () => {
    const waiting = (queue: NonNullable<ReturnType<typeof aiRateLimit>>, n: number) => {
      const sent: ((tokens: number) => void)[] = [];
      for (let i = 0; i < n; i++) void queue.acquire(1, live()).then((settle) => sent.push(settle));
      return sent;
    };

    it("sends one request first and the rest once it got through", async () => {
      const queue = aiRateLimit(app, makeProvider({ rpm: 100 }), ID)!;
      queue.defer(Date.now() + AI_MINUTE);
      const sent = waiting(queue, 4);
      await vi.advanceTimersByTimeAsync(AI_MINUTE);
      expect(sent).toHaveLength(1);
      queue.gotThrough(sent[0]!);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(4);
    });

    it("refused again: nobody else is sent, and one more goes first a minute later", async () => {
      const queue = aiRateLimit(app, makeProvider({ rpm: 100 }), ID)!;
      queue.defer(Date.now() + AI_MINUTE);
      const sent = waiting(queue, 4);
      await vi.advanceTimersByTimeAsync(AI_MINUTE);
      queue.defer(Date.now() + AI_MINUTE);
      queue.gaveUp(sent[0]!);
      await vi.advanceTimersByTimeAsync(AI_MINUTE - 1);
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toHaveLength(2);
    });

    it("the first one broke off without a word on the limit: the next one tries", async () => {
      const queue = aiRateLimit(app, makeProvider({ rpm: 100 }), ID)!;
      queue.defer(Date.now() + AI_MINUTE);
      const sent = waiting(queue, 3);
      await vi.advanceTimersByTimeAsync(AI_MINUTE);
      queue.gaveUp(sent[0]!);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(2);
      // What an earlier one hears later does not count for the one trying now.
      queue.gotThrough(sent[0]!);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(2);
    });

    it("waiting for the first one counts against a request's own deadline", async () => {
      const queue = aiRateLimit(app, makeProvider({ rpm: 100 }), ID)!;
      queue.defer(Date.now() + AI_MINUTE);
      waiting(queue, 1);
      const late = queue.acquire(1, { ...live(), deadline: Date.now() + AI_MINUTE + 2000 }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(AI_MINUTE + 2000);
      expect(await late).toBeInstanceOf(AiRateLimitWaitExpired);
    });
  });

  it("puts a request ahead of the waiting ones of a lower priority, first come first served within a priority", async () => {
    const queue = aiRateLimit(app, makeProvider({ rpm: 1 }), ID)!;
    await queue.acquire(1, live());
    const sent: string[] = [];
    const wait = (name: string, priority?: number) => queue.acquire(1, { ...live(), ...(priority === undefined ? {} : { priority }) }).then(() => sent.push(name));
    const waiting = [wait("background 1"), wait("background 2"), wait("answer 1", ANSWER_PRIORITY)];
    // Someone's answer whose caller gave no priority: the run it is made for says (agents/runs.ts).
    setDefaultAiPriority(() => ANSWER_PRIORITY);
    try { waiting.push(wait("answer 2")); } finally { setDefaultAiPriority(() => 0); }
    waiting.push(wait("background 3", 0));
    expect(queue.snapshot(Date.now())).toMatchObject({ queued: 5 });
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(AI_MINUTE);
    await Promise.all(waiting);
    expect(sent).toEqual(["answer 1", "answer 2", "background 1", "background 2", "background 3"]);
  });

  it("lets an answer with a short deadline through ahead of background work it could not wait behind", async () => {
    const queue = aiRateLimit(app, makeProvider({ rpm: 1 }), ID)!;
    await queue.acquire(1, live());
    const background = Array.from({ length: 3 }, () => queue.acquire(1, live()));
    // Behind three background requests it would wait four minutes; ahead of them, one.
    const answer = queue.acquire(1, { ...live(), priority: ANSWER_PRIORITY, deadline: Date.now() + 90_000 });
    // One that cannot make its deadline even at the front is refused at once, whatever its priority.
    await expect(queue.acquire(1, { ...live(), priority: ANSWER_PRIORITY, deadline: Date.now() + 30_000 })).rejects.toBeInstanceOf(AiRateLimitWaitExpired);
    await vi.advanceTimersByTimeAsync(AI_MINUTE);
    await expect(answer).resolves.toBeTypeOf("function");
    expect(queue.snapshot(Date.now())).toMatchObject({ queued: 3 });
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(AI_MINUTE);
    await Promise.all(background);
  });

  it("removes canceled waiters and skips a reserve that cannot make its deadline", async () => {
    const queue = aiRateLimit(app, makeProvider({ rpm: 1 }), ID)!;
    await queue.acquire(1, live());
    const controller = new AbortController();
    const waiting = queue.acquire(1, { signal: controller.signal });
    controller.abort(new Error("disconnected"));
    await expect(waiting).rejects.toThrow("disconnected");
    await expect(queue.acquire(1, { ...live(), deadline: Date.now() + 1000 })).rejects.toBeInstanceOf(AiRateLimitWaitExpired);
    expect(queue.snapshot(Date.now())).toMatchObject({ requests: 1, queued: 0 });
  });
});
