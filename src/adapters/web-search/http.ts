import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { HttpError } from "../../core/util.ts";
import { privateAddress } from "../../kernel/agent/egress/egress-proxy.ts";

export function siteClause(query: string, domains?: string[]) {
  return domains?.length ? `${query} (${domains.map(d => `site:${d}`).join(" OR ")})` : query;
}

export function dayIso(iso = new Date().toISOString()) {
  return iso.slice(0, 10);
}

export function isPlainHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

let fetcher: typeof fetch = (...args) => fetch(...args);
export function setWebFetchForTests(f: typeof fetch | null) {
  fetcher = f ?? ((...args) => fetch(...args));
}

export class WebError extends HttpError {
  readonly fallback: boolean;
  constructor(status: number, message: string, fallback = false) {
    super(status, message);
    this.fallback = fallback;
  }
}

const networkFailure = () => new WebError(502, "网络连接失败或请求超时", true);

/** Cancelling a failed stream rejects with the transport error. Keep the original HTTP status. */
async function discardBody(body: { cancel(): Promise<void> } | null) {
  try { await body?.cancel(); } catch { /* The stream is already closed or errored. */ }
}

/** Never include remote response bodies or fetch error messages: they can echo credentials. */
export async function webFetch(url: string, init: RequestInit = {}) {
  let r: Response;
  try { r = await fetcher(url, { ...init, signal: init.signal ?? AbortSignal.timeout(30_000) }); }
  catch { throw networkFailure(); }
  if (!r.ok && !(init.redirect === "manual" && r.status >= 300 && r.status < 400)) {
    await discardBody(r.body);
    throw new WebError(502, `提供方返回 HTTP ${r.status}`, r.status === 402 || r.status === 429 || r.status >= 500);
  }
  return r;
}

let resolver = async (host: string) => (await lookup(host, { all: true })).map(a => a.address);
export function setWebResolverForTests(f: ((host: string) => Promise<string[]>) | null) {
  resolver = f ?? (async (host: string) => (await lookup(host, { all: true })).map(a => a.address));
}

/**
 * The host's own reader (web_read without a read provider) fetches for whoever runs the tool, members
 * included: it must not reach this machine (its API trusts local callers), the LAN or cloud metadata.
 * Every hop of a redirect is checked again. Internal pages stay with import_url and the browser tools.
 */
export async function publicFetch(raw: string, init: RequestInit = {}) {
  let url = raw;
  for (let hop = 0; hop <= 5; hop++) {
    if (!isPlainHttpUrl(url)) throw new WebError(400, "地址须为不带账号密码的 HTTP(S) URL");
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    let ips: string[];
    try { ips = isIP(host) ? [host] : await resolver(host); }
    catch { throw new WebError(502, "域名解析失败"); }
    if (!ips.length || ips.some(privateAddress))
      throw new WebError(403, "web_read 只读公网地址；本机、内网和保留地址请改用 import_url 或浏览器工具");
    const r = await webFetch(url, { ...init, redirect: "manual" });
    const next = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
    if (!next) return r;
    await discardBody(r.body);
    url = new URL(next, url).toString();
  }
  throw new WebError(502, "重定向次数过多");
}

export async function webJson<T>(url: string, keyHeaders: Record<string, string>, body?: unknown): Promise<T> {
  const r = await webFetch(url, { headers: { "content-type": "application/json", ...keyHeaders },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
  const { text } = await boundedText(r);
  try { return JSON.parse(text) as T; }
  catch { throw new WebError(502, "提供方返回的不是 JSON", true); }
}

/** Bound both download and returned text, including the host's unauthenticated reader. */
export async function boundedText(r: Response, maxBytes = 2_000_000) {
  const reader = r.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value.subarray(0, maxBytes - size));
      size += next.value.length;
    }
  } catch { throw networkFailure(); }
  finally { await discardBody(reader); }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated: size >= maxBytes };
}
