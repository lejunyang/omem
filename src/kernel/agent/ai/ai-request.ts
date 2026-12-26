import { dbLater } from "../../../core/db.ts";
import type { TokenCounts } from "../types.ts";
import { classifyError, isMinuteRateLimit, isTokenMinuteLimit } from "./ai-errors.ts";
import { AI_MINUTE, aiPriority, aiRateLimit } from "./ai-rate-limit.ts";
import type { App } from "../../../core/app.ts";
import type { Config } from "../../../core/config.ts";
import { json } from "../../../core/util.ts";
import { inlineImages } from "../../base/media/image-tokens.ts";
import { recordModelSend } from "./model-sends.ts";
import { endedKeyPauses, keyPaused, markKeyPaused } from "../backends/capacity.ts";
import { goFirst } from "./key-resume.ts";
import { SendBudgetHeld, startHttpSend } from "./lane-admission.ts";

type Provider = Config["ai"]["providers"][number];
type Settle = (tokens: number) => void;
type Result = { response: Response; errorText?: string; settle?: Settle; minuteRetriesExhausted?: boolean; oversized?: { tokens: number; tpm: number } };
const MINUTE_RETRIES = 3;
/** After a refusal by a provider that counts a bucket: it refills all the time, so a short wait is often enough. */
const BUCKET_WAITS = [15_000, 30_000, AI_MINUTE];
export const MINUTE_LIMIT_EXHAUSTED = "按 API key 的分钟限额排队重试过，上游仍然拒绝。请核对 RPM / TPM 设置和同一账号的其他流量。";
/** The request estimate exceeds this model’s minute allowance and the provider refused it for TPM. */
export const oversizedText = (model: string, o: { tokens: number; tpm: number }) =>
  `这次请求约 ${Math.ceil(o.tokens / 1000)}K tokens，超过 ${model} 每分钟 ${Math.ceil(o.tpm / 1000)}K tokens 的上限。上游已按 token 限流，停止重发这次请求。有备选时换模型，否则请缩短上下文。`;

/**
 * Admit every upstream attempt, including retries, through the same key/model queue. A minute-limit
 * refusal stops the model's queue for a minute (less with a provider that counts a bucket) and puts the
 * retry at its tail, three times, or for as long as `retryUntil` allows when that is later (background work
 * that may wait). `onRetry`: what the provider said, and how long the queue stands still for it.
 */
export async function requestWithAiLimit<T = never>(
  app: App,
  provider: Provider | string,
  model: string,
  estimate: () => number,
  options: { signal?: AbortSignal; deadline?: number; retryUntil?: number; onWait?: (ms: number) => void; priority?: number },
  send: () => Promise<Response>,
  onRetry?: (errorText: string, waitMs: number) => void,
  checkPause?: () => T | null | Promise<T | null>,
): Promise<Result | T> {
  const { retryUntil, ...rest } = options;
  const paused = await checkPause?.();
  if (paused) return paused;
  if (typeof provider === "string") return { response: await send() };
  const queue = aiRateLimit(app, provider, model);
  if (!queue) return { response: await send() };
  const tokens = estimate();
  const wait = { ...rest, priority: aiPriority(options.priority), signal: options.signal ?? new AbortController().signal };
  for (let retry = 0; ; retry++) {
    const settle = await queue.acquire(tokens, wait);
    try {
      wait.signal.throwIfAborted();
      // Another model on the key may have spent its allowance while this one waited.
      const paused = await checkPause?.();
      if (paused) {
        settle(0);
        return paused;
      }
      const response = await send();
      if (response.ok) {
        queue.gotThrough(settle);
        return { response, settle };
      }
      const errorText = await response.text().catch(() => "");
      wait.signal.throwIfAborted();
      const error = classifyError(provider.kind, response.status, errorText);
      if (!isMinuteRateLimit(error)) {
        queue.gotThrough(settle);
        return { response, errorText };
      }
      const tpm = queue.limits.tpm;
      // An estimate includes reserved output. Give a background call one empty-minute
      // retry for shared traffic, but never spend the full wait on an impossible request.
      // A provider that counts a bucket takes a request of any size once its bucket has refilled.
      const oversized = tpm && tokens > tpm && !queue.bucket && isTokenMinuteLimit(error) ? { tokens, tpm } : undefined;
      const pause = queue.bucket ? BUCKET_WAITS[Math.min(retry, BUCKET_WAITS.length - 1)] : AI_MINUTE;
      // Another wait would pass the caller's deadline, or the retries (and the time allowed for more) are used up.
      const late = wait.deadline !== undefined && Date.now() + pause >= wait.deadline;
      if (late || (oversized && (!retryUntil || retry > 0)) || (retry >= MINUTE_RETRIES && !(retryUntil && Date.now() + pause < retryUntil))) {
        settle(0);
        return { response, errorText, minuteRetriesExhausted: true, oversized };
      }
      // The provider may be counting traffic from other processes or keys on the same account.
      // Stop this model's queue for a while, then put the retry at its tail.
      // Background work refused: it waits, an answer behind it still gets its own try.
      queue.defer(Date.now() + pause, wait.priority, settle);
      onRetry?.(errorText, pause);
    } finally {
      queue.gaveUp(settle);
    }
  }
}

type Payload = Record<string, unknown>;
const object = (value: unknown) => value && typeof value === "object" ? value as Payload : undefined;
const tokenNumber = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/**
 * What a request is reserved for in the key's per-minute queue before it goes out: its text by size
 * (a byte is about a quarter token), its inline images by their pixel size (`image-tokens.ts`; their
 * base64 counted as text was tens of times what providers bill), and the output it may produce. The
 * provider's own usage replaces this once the answer is back.
 */
export function estimatedAiTokens(body: string | Buffer, fields: Payload, defaultOutput = 4096) {
  const output = tokenNumber(fields.max_completion_tokens) ?? tokenNumber(fields.max_output_tokens)
    ?? tokenNumber(fields.max_tokens) ?? defaultOutput;
  const images = inlineImages(fields);
  return Math.ceil(Math.max(0, Buffer.byteLength(body) - images.base64Chars) / 4) + images.tokens
    + output * Math.max(1, tokenNumber(fields.n) ?? 1, tokenNumber(fields.best_of) ?? 1);
}

class TokenUsage {
  private total?: number;
  private input?: number;
  private output?: number;
  private cacheCreation = 0;
  private cacheRead?: number;
  private cached?: number;

  read(payload: unknown) {
    const j = object(payload);
    const usage = object(j?.usage ?? object(j?.response)?.usage ?? object(j?.message)?.usage ?? object(j?.result)?.usage);
    if (!usage || usage.type === "duration") return;
    this.total = tokenNumber(usage.total_tokens) ?? this.total;
    this.input = tokenNumber(usage.prompt_tokens ?? usage.input_tokens) ?? this.input;
    this.output = tokenNumber(usage.completion_tokens ?? usage.output_tokens) ?? this.output;
    // Anthropic puts these outside input_tokens. OpenAI counts cached tokens inside input_tokens.
    this.cacheCreation = tokenNumber(usage.cache_creation_input_tokens) ?? this.cacheCreation;
    this.cacheRead = tokenNumber(usage.cache_read_input_tokens) ?? this.cacheRead;
    const details = object(usage.input_tokens_details ?? usage.prompt_tokens_details);
    this.cached = tokenNumber(details?.cached_tokens ?? usage.cached_input_tokens) ?? this.cached;
  }

  counts(): TokenCounts | undefined {
    if (this.input === undefined || this.output === undefined) return;
    const input = this.input + this.cacheCreation + (this.cacheRead ?? 0);
    const cached = this.cacheRead ?? this.cached;
    if (!Number.isSafeInteger(input) || (cached !== undefined && cached > input)) return;
    return { input, output: this.output, ...(cached !== undefined ? { cached } : {}) };
  }

  // Embeddings can report just the input. A total alone gives no input/output split.
  measured() {
    return { input: (this.input ?? 0) + this.cacheCreation + (this.cacheRead ?? 0), output: this.output };
  }

  apply(settle: Settle) {
    const total = this.total ?? (this.input === undefined ? undefined : this.input + (this.output ?? 0) + this.cacheCreation + (this.cacheRead ?? 0));
    if (total !== undefined) settle(total);
  }
}

export function providerTokens(payload: unknown) {
  const usage = new TokenUsage();
  usage.read(payload);
  return usage.counts();
}

/** Non-streaming requests. Only the send callback starts an attempt, after any queue wait. */
export async function requestModelText(
  app: App, provider: Provider | string, model: string, estimate: () => number,
  options: { site: "decision" | "oneoff"; task: string; signal?: AbortSignal; deadline?: number; trial?: boolean },
  send: () => Promise<Response>, readText: (r: Response) => Promise<string> = r => r.text(),
) {
  const { site, task, trial, ...wait } = options;
  const target = { site, task, provider: typeof provider === "string" ? provider : provider.id, model };
  let at: number | undefined;
  let first: Awaited<ReturnType<typeof goFirst>>;
  const attempt = () => {
    first?.sent();
    // fetch rejects an already aborted request without sending it.
    if (!wait.signal?.aborted) return startHttpSend(app, target, start => { at = start; return send(); });
    return send();
  };
  const retry = async (text: string) => {
    const sent = at!;
    at = undefined;
    const usage = new TokenUsage();
    usage.read(json(text, undefined));
    await recordModelSend(app, { ...target, at: sent }, "refused", usage.measured());
  };
  let outcome: "ok" | "refused" | "failed" = "failed";
  const usage = new TokenUsage();
  try {
    if (!trial && (await endedKeyPauses(app, target.provider, model)).length) first = await goFirst(app, target.provider, model, wait);
    const result = await requestWithAiLimit(app, provider, model, estimate, wait, attempt, (a) => dbLater(() => retry(a)), trial ? undefined : async () => {
      const paused = await keyPaused(app, target.provider, model);
      return paused && { paused };
    });
    if ("paused" in result) {
      const { reason, until } = result.paused;
      const payload = { error: { code: reason, message: `API key 已暂停到 ${until}` } };
      const response = Response.json(payload, { status: reason === "auth" ? 401 : 429 });
      const refused = { response, text: await response.text(), payload, parseError: undefined, minuteRetriesExhausted: undefined };
      if (site === "decision") return { ...refused, pausedUntil: until };
      await recordModelSend(app, { ...target, at: Date.now() }, "refused");
      return refused;
    }
    const { response, errorText, settle, minuteRetriesExhausted } = result;
    const text = errorText ?? await readText(response);
    let payload, parseError;
    try { payload = JSON.parse(text); } catch (e) { parseError = e; }
    usage.read(payload);
    if (response.ok) {
      if (settle) usage.apply(settle);
      outcome = "ok";
      await first?.done(true);
    } else {
      const kind = classifyError(typeof provider === "string" ? provider : provider.kind, response.status, text).kind;
      if (kind === "daily" || kind === "quota" || kind === "auth") {
        // A decision marks its own (decision.ts pauseAfter), but those waiting on this one look right after it.
        if (site === "oneoff" || first) await markKeyPaused(app, target.provider, model, kind);
      } else if (response.status < 500) await first?.done(true);
      if (kind === "rate" || kind === "daily" || kind === "quota") outcome = "refused";
    }
    return { response, text, payload, parseError, minuteRetriesExhausted };
  } catch (e) {
    // The lane's daily cap (lane-admission.ts): nothing was sent, and the hold is already counted there.
    if (!(e instanceof SendBudgetHeld)) throw e;
    const response = new Response(e.message, { status: 429 });
    return { response, text: e.message, payload: undefined, parseError: undefined, minuteRetriesExhausted: undefined };
  } finally {
    await first?.done(false);
    if (at !== undefined) await recordModelSend(app, { ...target, at }, outcome, usage.measured());
  }
}

const MAX_USAGE_FRAME = 8 * 1024 * 1024;

/** Observe usage while passing the original bytes on with the same backpressure. */
export function streamWithAiUsage(body: ReadableStream<Uint8Array>, contentType: string, settle?: Settle, report?: (counts: TokenCounts) => void) {
  const sse = contentType.includes("text/event-stream");
  if (!sse && !contentType.includes("json")) return body;
  const decoder = new TextDecoder();
  const usage = new TokenUsage();
  let pending = "";
  let data: string[] = [];
  let dataSize = 0;
  let tooLarge = false;
  let applied = false;
  const apply = () => {
    if (applied) return;
    applied = true;
    if (settle) usage.apply(settle);
    const counts = usage.counts();
    if (counts) report?.(counts);
  };
  const read = (text: string) => {
    if (text === "[DONE]") return apply();
    let j: Payload;
    try { j = JSON.parse(text); } catch { return; }
    usage.read(j);
    if (j?.type === "message_stop" || j?.type === "response.completed" || j?.type === "response.incomplete") apply();
  };
  const line = (text: string) => {
    if (!text && data.length) {
      if (!tooLarge) read(data.join("\n"));
      data = [];
      dataSize = 0;
      tooLarge = false;
    } else if (text.startsWith("data:") && !tooLarge) {
      const value = text.slice(5).replace(/^ /, "");
      dataSize += value.length + 1;
      if (dataSize <= MAX_USAGE_FRAME) data.push(value);
      else tooLarge = true;
    } else if (!text) {
      tooLarge = false;
    }
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      if (!sse && tooLarge) return;
      pending += decoder.decode(chunk, { stream: true });
      if (sse) {
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const value of lines) line(value.replace(/\r$/, ""));
      }
      if (pending.length > MAX_USAGE_FRAME) {
        tooLarge = true;
        pending = "";
      }
    },
    flush() {
      pending += decoder.decode();
      if (sse) {
        line(pending.replace(/\r$/, ""));
        line("");
      } else if (!tooLarge) {
        read(pending);
      }
      apply();
    },
  }));
}
