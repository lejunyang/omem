import type { KeyWait, TokenCounts } from "../types.ts";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ANSWER_PRIORITY } from "./ai-rate-limit.ts";

/**
 * Where backends run on an API key reach their provider through omem (core/ai-relay.ts): this
 * service's own address, set once it listens. Unset (tests, a command that starts no server), the
 * backends go to the provider directly. Kept apart from ai-relay.ts so config.ts can read it
 * without importing the app.
 */
let base: string | null = null;
export function useRelayBase(url: string | null) {
  base = url ? url.replace(/\/+$/, "") : null;
}
export const relayBase = () => base;

/** The address one backend's requests in one API format go to; the provider's own path follows it. */
export function relayUrl(provider: string, backend: string, format: "openai" | "anthropic") {
  return base ? `${base}/api/ai/relay/${encodeURIComponent(provider)}/${encodeURIComponent(backend)}/${format}` : null;
}

/**
 * What a relayed backend gets in place of the key: good for this backend on this service until it
 * restarts (the agents it launched stop with it). The key itself never reaches the agent.
 */
const secret = randomBytes(32);
export const relayToken = (backend: string) => "omem-relay-" + createHmac("sha256", secret).update(backend).digest("base64url").slice(0, 43);
export function relayTokenOk(backend: string, given: string | undefined) {
  const want = Buffer.from(relayToken(backend));
  const got = Buffer.from(given ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}

/** How long an answer's request may wait in an API key's minute queue before the turn moves to another AI. */
export const CONVERSATION_RELAY_WAIT_MS = 90_000;

// Capture the sink at request start: a slow stream finishing after the next prompt
// has begun must never charge that next prompt. Prefer the agent's own prompt report.
export function relayUsage() {
  let total: TokenCounts | undefined;
  let failure: Error | undefined;
  let report: ((counts: TokenCounts) => void) | undefined;
  return {
    current: () => report,
    // A refusal can arrive after the next turn has started on the same process.
    refuse(sink: (counts: TokenCounts) => void, error: Error) { if (sink === report) failure = error; },
    failure: () => failure,
    begin() {
      failure = undefined;
      total = undefined;
      const sink = (c: TokenCounts) => {
        if (report !== sink) return;
        if (!total) { total = { ...c }; return; }
        total.input += c.input;
        total.output += c.output;
        if (total.cached !== undefined && c.cached !== undefined) total.cached += c.cached;
        else delete total.cached;
      };
      report = sink;
    },
    end() {
      report = undefined;
      const counts = total;
      total = undefined;
      return counts;
    },
  };
}

/**
 * How one Agent process's requests wait in an API key's minute queue, asked again for each request: one
 * process serves several turns (a conversation's answers, its wake-ups and 持续跟进 signals alike).
 * `maxWaitMs`: the longest one request may wait there; a longer wait is refused at once as a rate limit, so
 * the turn moves to another AI. `priority`: its place in that queue (ai-rate-limit.ts).
 */
export type RelayOptions = { usage?: ReturnType<typeof relayUsage>; maxWaitMs?: () => number | undefined; priority?: () => number; replay?: boolean };
/** While `answering()` says the process's current turn is someone's answer: the front of the queue and at most `CONVERSATION_RELAY_WAIT_MS` in it. */
export function answerRelay(answering: () => boolean): RelayOptions {
  return { maxWaitMs: () => answering() ? CONVERSATION_RELAY_WAIT_MS : undefined, priority: () => answering() ? ANSWER_PRIORITY : 0 };
}

/** `keyWait`: this line is about time spent in the key's minute queue (types.ts KeyWait). */
export type RelayActivity = (text: string, keyWait?: KeyWait) => void;
type RelayClient = RelayOptions & { backend: string; activity: RelayActivity };
const clients = new Map<string, RelayClient>();
export function forgetRelayClientsForTests() { clients.clear(); }

/** Tie relay events and the wait in the key's queue (`options`) to the Agent process, so concurrent runs on one backend do not see each other's waits. */
export function registerRelayClient(backend: string, activity: RelayActivity, options: RelayOptions = {}) {
  const token = "omem-relay-client-" + randomBytes(32).toString("base64url");
  clients.set(token, { ...options, backend, activity });
  return { token, close: () => { clients.delete(token); } };
}

/** Only called after the host's secret and persisted token hash were verified. */
export function restoreRelayClient(backend: string, token: string, activity: RelayActivity, options: RelayOptions = {}) {
  clients.set(token, { ...options, backend, activity });
  return () => clients.delete(token);
}

export function relayClient(backend: string, token: string | undefined) {
  const client = token && clients.get(token);
  return client && client.backend === backend ? client : undefined;
}
export function relayActivity(backend: string, token: string | undefined) {
  return relayClient(backend, token)?.activity;
}
