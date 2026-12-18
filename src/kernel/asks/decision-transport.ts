import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe, unsubscribe } from "node:diagnostics_channel";

export type SentDecisionRequest = { headers(status: number): void; failed(): void };
export type DecisionSent = () => SentDecisionRequest | undefined;
export type DecisionTransport = (url: string, init: RequestInit, sent: DecisionSent) => Promise<Response>;

type Collector = DecisionSent;
const current = new AsyncLocalStorage<Collector>();
const requests = new WeakMap<object, { sent: Collector; wire?: SentDecisionRequest; counted?: true }>();
let active = 0;

function requestOf(event: unknown): (object & { method?: unknown }) | undefined {
  const request = (event as { request?: unknown } | undefined)?.request;
  return request && typeof request === "object" ? request : undefined;
}
function created(event: unknown) {
  const collector = current.getStore(), request = requestOf(event);
  if (collector && request?.method === "POST") requests.set(request, { sent: collector });
}
function bodySent(event: unknown) {
  const request = requestOf(event), link = request && requests.get(request);
  if (!link || link.counted) return;
  link.counted = true;
  link.wire = link.sent();
}
function received(event: unknown) {
  const request = requestOf(event), status = (event as { response?: { statusCode?: unknown } })?.response?.statusCode;
  if (request && typeof status === "number") requests.get(request)?.wire?.headers(status);
}
function failed(event: unknown) {
  const request = requestOf(event);
  if (request) requests.get(request)?.wire?.failed();
}
const listeners = [
  ["undici:request:create", created],
  ["undici:request:bodySent", bodySent],
  ["undici:request:headers", received],
  ["undici:request:error", failed],
] as const;

/** Node fetch (Undici) emits bodySent after writing the request body to its socket.
 * Neither constructing a request nor trying to connect proves a model request went out. */
export async function nativeDecisionTransport(url: string, init: RequestInit, sent: DecisionSent): Promise<Response> {
  if (++active === 1) for (const [channel, listener] of listeners) subscribe(channel, listener);
  try { return await current.run(sent, () => fetch(url, init)); }
  finally { if (--active === 0) for (const [channel, listener] of listeners) unsubscribe(channel, listener); }
}
