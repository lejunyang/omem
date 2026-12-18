import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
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

/** One HTTPS request, unlike fetch (which can replay e.g. HTTP 421 internally).
 * No reusable connection, automatic redirect, retry, or response body buffering here. */
export const singleHopDecisionTransport: DecisionTransport = (url, init) => new Promise((resolve, reject) => {
  const target = new URL(url);
  if (target.protocol !== "https:" || target.username || target.password || init.method !== "POST" ||
    init.redirect !== "error" || typeof init.body !== "string") {
    reject(new Error("invalid single-hop decision request")); return;
  }
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
  headers["content-length"] = String(Buffer.byteLength(init.body));
  const req = httpsRequest(target, { method: "POST", headers, signal: init.signal ?? undefined, agent: false }, incoming => {
    const status = incoming.statusCode ?? 0;
    if (status < 200 || status > 599) {
      incoming.destroy(); reject(new Error("invalid decision response")); return;
    }
    const withoutBody = [204, 205, 304].includes(status);
    if (withoutBody) { incoming.on("error", reject); incoming.resume(); }
    try {
      resolve(new Response(withoutBody ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status }));
    } catch (error) { incoming.destroy(); reject(error); }
  });
  req.once("error", reject);
  req.end(init.body);
});
