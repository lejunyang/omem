import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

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

/** How long a conversation's request may wait in an API key's minute queue before the turn moves to another AI. */
export const CONVERSATION_RELAY_WAIT_MS = 90_000;

type RelayActivity = (text: string) => void;
type RelayClient = { backend: string; activity: RelayActivity; maxWaitMs?: number };
const clients = new Map<string, RelayClient>();
export function forgetRelayClientsForTests() { clients.clear(); }

/**
 * Tie relay events to the Agent process, so concurrent runs on one backend do not see each other's waits.
 * `maxWaitMs`: the longest one request of this process may wait in the key's minute queue (a conversation
 * someone is waiting on); a longer wait is refused at once as a rate limit, so the turn moves to another AI.
 */
export function registerRelayClient(backend: string, activity: RelayActivity, maxWaitMs?: number) {
  const token = "omem-relay-client-" + randomBytes(32).toString("base64url");
  clients.set(token, { backend, activity, ...(maxWaitMs ? { maxWaitMs } : {}) });
  return { token, close: () => { clients.delete(token); } };
}

/** Only called after the host's secret and persisted token hash were verified. */
export function restoreRelayClient(backend: string, token: string, activity: RelayActivity) {
  clients.set(token, { backend, activity });
  return () => clients.delete(token);
}

export function relayClient(backend: string, token: string | undefined) {
  const client = token && clients.get(token);
  return client && client.backend === backend ? client : undefined;
}
export function relayActivity(backend: string, token: string | undefined) {
  return relayClient(backend, token)?.activity;
}
