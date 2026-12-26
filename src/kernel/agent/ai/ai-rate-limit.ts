import { dbEvent } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import type { Config } from "../../../core/config.ts";
import { minuteLimits } from "./key-budget.ts";

export const AI_MINUTE = 60_000;
/** A provider refuses over a limit at once: this long without a refusal, the request was let in. */
export const FIRST_TRY_MS = 10_000;
const HOUR_SECONDS = 3600;
type Provider = Config["ai"]["providers"][number];
type Limits = { rpm?: number; tpm?: number };
type Usage = { at: number; tokens: number };
type Settle = (actualTokens: number) => void;
/** `priority`: a request goes ahead of every waiting one of a lower priority (0 when left out, see `setDefaultAiPriority`). */
type WaitOptions = { signal: AbortSignal; deadline?: number; onWait?: (ms: number) => void; priority?: number };
type Request = WaitOptions & {
  started: number;
  tokens: number;
  priority: number;
  queued: boolean;
  resolve: (settle: Settle) => void;
  reject: (error: unknown) => void;
  abort: () => void;
};

/** A request someone is waiting on (a conversation's answer): ahead of background work on the same key and model. */
export const ANSWER_PRIORITY = 1;
/** The priority of a request whose caller gave none: the run queue (agents/runs.ts) says whether the run it is made for is an answer. */
let defaultPriority: () => number = () => 0;
export function setDefaultAiPriority(fn: () => number) {
  defaultPriority = fn;
}
/** A caller's priority, or the run queue's for the run it is made for. */
export const aiPriority = (given?: number) => given ?? defaultPriority();

export class AiRateLimitWaitExpired extends Error {
  constructor() {
    super("API key 限额的等待时间超过本次调用时限");
  }
}

/**
 * Providers that count tokens as a bucket: it holds one minute's allowance, refills at that rate, and a
 * request goes through while anything is left in it, whatever its own size, leaving the bucket in debt.
 * Measured on Volcengine Ark with real traffic (docs/v2/kernel/ai-key-limits.md): three or four large
 * requests in a row, one refusal, and through again within the minute. Cached input counts in full.
 * Everyone else keeps the stricter sliding minute.
 */
const BUCKET_KINDS = new Set<string>(["ark"]);

const refusedLevel = (priority: number) => priority >= ANSWER_PRIORITY ? 1 : 0;

class MinuteQueue {
  private usage: Usage[] = [];
  private tokens = 0;
  private pending: Request[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  /** The provider refused an answer: everyone waits. */
  private blockedUntil = 0;
  /** The provider refused background work: background waits, answers may still try (ANSWER_PRIORITY and up). */
  private backgroundBlockedUntil = 0;
  /**
   * After a refusal one request goes first and the rest wait for how it went, so a minute that is still
   * full is found out once and not by everyone waiting. `unproven`: which work was refused (1: answers
   * too, 0: background only), until a request got through; `first`: the one trying.
   */
  private unproven: 0 | 1 | null = null;
  private first?: { settle: Settle; timer: ReturnType<typeof setTimeout> };
  limits: Limits;
  /** Tokens are counted as a bucket (BUCKET_KINDS). */
  readonly bucket: boolean;
  /** What is left in the bucket at `levelAt`; below zero while in debt. */
  private level: number;
  private levelAt = Date.now();
  private waited: (ms: number) => void;

  constructor(limits: Limits, bucket: boolean, waited: (ms: number) => void) {
    this.limits = limits;
    this.bucket = bucket;
    this.level = limits.tpm ?? 0;
    this.waited = waited;
  }

  private refill(now: number) {
    const { tpm = 0 } = this.limits;
    this.level = Math.min(tpm, this.level + Math.max(0, now - this.levelAt) * tpm / AI_MINUTE);
    this.levelAt = now;
  }

  /** Nothing to remember: no request in the last minute, none waiting, no refusal to sit out, no debt. */
  idle(now: number) {
    this.expire(now);
    this.refill(now);
    return !this.usage.length && !this.pending.length && Math.max(this.blockedUntil, this.backgroundBlockedUntil) <= now
      && (!this.bucket || this.level >= (this.limits.tpm ?? 0));
  }

  private expire(now: number) {
    let expired = 0;
    for (const sent of this.usage) {
      if (sent.at + AI_MINUTE > now) break;
      this.tokens -= sent.tokens;
      expired++;
    }
    if (expired) this.usage.splice(0, expired);
  }

  private readyAt(tokens: number, now: number, priority: number) {
    const { rpm = Infinity, tpm = Infinity } = this.limits;
    let requests = this.usage.length;
    if (this.bucket) {
      let ready = Math.max(now, this.blockedUntil, priority < ANSWER_PRIORITY ? this.backgroundBlockedUntil : 0);
      if (requests >= rpm) ready = Math.max(ready, this.usage[requests - rpm].at + AI_MINUTE);
      this.refill(now);
      if (tpm !== Infinity && this.level <= 0) ready = Math.max(ready, now + Math.floor(-this.level * AI_MINUTE / tpm) + 1);
      return ready;
    }
    // A request larger than the whole minute counts as the whole minute: it goes once the window is empty.
    // The provider has let such requests through (its own count discounts cached input or allows bursts).
    let total = this.tokens + Math.min(tokens, tpm);
    let ready = Math.max(now, this.blockedUntil, priority < ANSWER_PRIORITY ? this.backgroundBlockedUntil : 0);
    for (const sent of this.usage) {
      if (requests < rpm && total <= tpm) break;
      ready = Math.max(ready, sent.at + AI_MINUTE);
      requests--;
      total -= sent.tokens;
    }
    return ready;
  }

  private pump() {
    clearTimeout(this.timer);
    const now = Date.now();
    this.expire(now);
    while (this.pending.length) {
      const head = this.pending[0];
      const ready = this.readyAt(head.tokens, now, head.priority);
      if (ready > now) {
        if (head.deadline !== undefined && ready >= head.deadline) {
          this.remove(head, now);
          head.reject(new AiRateLimitWaitExpired());
          continue;
        }
        // Even the first place in line could not make these deadlines.
        for (const req of this.pending.slice(1)) {
          if (req.deadline !== undefined && ready >= req.deadline) {
            this.remove(req, now);
            req.reject(new AiRateLimitWaitExpired());
          }
        }
        head.queued = true;
        this.timer = setTimeout(() => dbEvent(() => this.pump()), ready - now);
        return;
      }
      const held = this.unproven !== null && refusedLevel(head.priority) <= this.unproven;
      if (held && this.first) {
        this.waitForFirst(now);
        return;
      }
      this.remove(head, now);
      if (head.deadline !== undefined && now >= head.deadline) {
        head.reject(new AiRateLimitWaitExpired());
        continue;
      }
      const sent = { at: now, tokens: head.tokens };
      this.usage.push(sent);
      this.tokens += sent.tokens;
      this.level -= sent.tokens;
      const settle: Settle = (actual) => {
        const now = Date.now();
        this.refill(now);
        this.level += sent.tokens - actual;
        if (sent.at + AI_MINUTE <= now) {
          // Expire the original reservation before replacing it. Only the bucket still counts it.
          this.expire(now);
          sent.tokens = actual;
          if (this.bucket) this.pump();
          return;
        }
        this.tokens += actual - sent.tokens;
        sent.tokens = actual;
        this.pump();
      };
      if (held) this.first = { settle, timer: setTimeout(() => dbEvent(() => this.gotThrough(settle)), FIRST_TRY_MS) };
      head.resolve(settle);
    }
  }

  private waitForFirst(now: number) {
    let next = Infinity;
    for (const req of [...this.pending]) {
      req.queued = true;
      if (req.deadline === undefined) continue;
      if (req.deadline > now) next = Math.min(next, req.deadline);
      else {
        this.remove(req, now);
        req.reject(new AiRateLimitWaitExpired());
      }
    }
    if (next < Infinity) this.timer = setTimeout(() => dbEvent(() => this.pump()), next - now);
  }

  private endFirst(settle: Settle) {
    if (this.first?.settle !== settle) return false;
    clearTimeout(this.first.timer);
    this.first = undefined;
    return true;
  }

  /** The provider took this request: if the others were waiting on it, they go. */
  gotThrough(settle: Settle) {
    if (!this.endFirst(settle)) return;
    this.unproven = null;
    this.pump();
  }

  /** This request ended without the provider's word on the limit: the next one tries. */
  gaveUp(settle: Settle) {
    if (this.endFirst(settle)) this.pump();
  }

  private remove(req: Request, now: number) {
    this.pending.splice(this.pending.indexOf(req), 1);
    req.signal.removeEventListener("abort", req.abort);
    if (!req.queued || now <= req.started) return;
    const ms = now - req.started;
    this.waited(ms);
    req.onWait?.(ms);
  }

  /**
   * Wait for room in the minute. A request goes ahead of the waiting ones of a lower priority (an answer
   * before background work) and behind those of its own or a higher one: first come, first served within
   * a priority.
   */
  acquire(tokens: number, options: WaitOptions): Promise<Settle> {
    const { signal, deadline } = options;
    const priority = options.priority ?? defaultPriority();
    const started = Date.now();
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const abort = () => {
        this.remove(req, Date.now());
        reject(deadline !== undefined && (Date.now() >= deadline || signal.reason?.name === "TimeoutError")
          ? new AiRateLimitWaitExpired() : signal.reason);
        this.pump();
      };
      const lower = this.pending.findIndex((r) => r.priority < priority);
      const at = lower < 0 ? this.pending.length : lower;
      const req = { ...options, priority, tokens, started, resolve, reject, abort, queued: at > 0 };
      this.pending.splice(at, 0, req);
      signal.addEventListener("abort", abort, { once: true });
      this.pump();
    });
  }

  /**
   * The provider refused a request of this priority: hold that work, and anything below it, until then.
   * `settle`: that request's own, given back here so that nothing slips out between the two.
   */
  defer(until: number, priority = 0, settle?: Settle) {
    if (priority >= ANSWER_PRIORITY) this.blockedUntil = Math.max(this.blockedUntil, until);
    else this.backgroundBlockedUntil = Math.max(this.backgroundBlockedUntil, until);
    if (refusedLevel(priority) || this.unproven === null) this.unproven = refusedLevel(priority);
    if (this.first) this.endFirst(this.first.settle);
    settle?.(0);
    // It refused, so its bucket is empty whatever this one says (other traffic on the same account).
    this.refill(Date.now());
    this.level = Math.min(this.level, 0);
    this.pump();
  }

  snapshot(now: number) {
    this.expire(now);
    return {
      ...this.limits, requests: this.usage.length, tokens: this.tokens, queued: this.pending.length,
      nextReleaseAt: this.usage.length ? this.usage[0].at + AI_MINUTE : null,
      blockedUntil: Math.max(this.blockedUntil, this.backgroundBlockedUntil) > now ? Math.max(this.blockedUntil, this.backgroundBlockedUntil) : null,
    };
  }
}

type ProviderState = { models: Map<string, MinuteQueue>; waits: Map<number, { count: number; ms: number }> };
const states = new WeakMap<App, Map<string, ProviderState>>();

function pruneWaits(state: ProviderState, second: number) {
  for (const at of state.waits.keys()) {
    if (at > second - HOUR_SECONDS) break;
    state.waits.delete(at);
  }
}

/** One queue per configured key and the model ID actually sent on the wire. */
export function aiRateLimit(app: App, provider: Provider, model: string) {
  const limits = minuteLimits(provider.limits, model);
  if (!limits) return;
  let providers = states.get(app);
  if (!providers) states.set(app, providers = new Map());
  let state = providers.get(provider.id);
  if (!state) providers.set(provider.id, state = { models: new Map(), waits: new Map() });
  const entry = state;
  let queue = entry.models.get(model);
  if (!queue) {
    // Forget inactive model IDs when a new one is used. Queued and recently used IDs keep their state.
    const now = Date.now();
    for (const [id, existing] of entry.models) {
      if (existing.idle(now)) entry.models.delete(id);
    }
    queue = new MinuteQueue(limits, BUCKET_KINDS.has(provider.kind), (ms) => {
      const second = Math.floor(Date.now() / 1000);
      pruneWaits(entry, second);
      const bucket = entry.waits.get(second) ?? { count: 0, ms: 0 };
      bucket.count++;
      bucket.ms += ms;
      entry.waits.set(second, bucket);
    });
    entry.models.set(model, queue);
  }
  queue.limits = limits;
  return queue;
}

export function aiRateLimitStats(app: App, provider: Provider, now = Date.now()) {
  if (!provider.limits) return null;
  const state = states.get(app)?.get(provider.id);
  const waits = { count: 0, ms: 0 };
  const windows = [];
  if (state) {
    pruneWaits(state, Math.floor(now / 1000));
    for (const bucket of state.waits.values()) {
      waits.count += bucket.count;
      waits.ms += bucket.ms;
    }
    for (const [model, queue] of state.models) {
      const limits = minuteLimits(provider.limits, model);
      if (limits) windows.push({ model, ...queue.snapshot(now), ...limits });
    }
  }
  return { waits, windows };
}
