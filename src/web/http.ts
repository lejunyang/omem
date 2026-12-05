import { HttpError } from "../core/util.ts";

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

/** Never include remote response bodies or fetch error messages: they can echo credentials. */
export async function webFetch(url: string, init: RequestInit = {}) {
  let r: Response;
  try { r = await fetcher(url, { ...init, signal: init.signal ?? AbortSignal.timeout(30_000) }); }
  catch { throw new WebError(502, "网络连接失败或请求超时", true); }
  if (!r.ok) {
    await r.body?.cancel();
    throw new WebError(502, `提供方返回 HTTP ${r.status}`, r.status === 402 || r.status === 429 || r.status >= 500);
  }
  return r;
}

export async function webJson<T>(url: string, keyHeaders: Record<string, string>, body?: unknown): Promise<T> {
  const r = await webFetch(url, { headers: { "content-type": "application/json", ...keyHeaders },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
  try { return JSON.parse((await boundedText(r)).text) as T; }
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
  } finally { await reader.cancel(); }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated: size >= maxBytes };
}
