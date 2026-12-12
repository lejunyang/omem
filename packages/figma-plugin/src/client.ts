/**
 * The window's side of the channel to omem (src/loops/uidesign/figma-plugin/http.ts on the host), apart from
 * the page so it can be tested with a fake fetch: pair, say hello, long-poll, post results and
 * presence. Every call carries the plugin's own token and nothing else (no cookies: `credentials:
 * "omit"`), which is all the host accepts on these routes.
 */
import type { FileContext, Task, TaskResult } from "./protocol.ts";

export const API = "/api/uidesign/figma-plugin";
export class OmemError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * An omem address the plugin may talk to: https, or http on localhost while developing. Returns the
 * origin, or throws with what is wrong.
 */
export function checkBase(raw: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error("omem 的地址不对：写成 https://omem.example.com"); }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("omem 的地址要用 https（本机调试可以用 http://localhost:端口）");
  return url.origin;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class OmemClient {
  base: string;
  token: string | null;
  session: string;
  private fetcher: Fetch;
  constructor(base: string, token: string | null, session: string, fetcher: Fetch = (u, i) => fetch(u, i)) {
    this.base = checkBase(base);
    this.token = token;
    this.session = session;
    this.fetcher = fetcher;
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 20_000): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await this.fetcher(this.base + API + path, {
        method, credentials: "omit", signal: controller.signal,
        headers: { ...(this.token ? { authorization: `Bearer ${this.token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new OmemError(0, controller.signal.aborted ? "omem 没有回应（超时）" : `连不上 omem：${(e as Error).message}`);
    } finally { clearTimeout(timer); }
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new OmemError(res.status, data.error ?? `omem 回了 ${res.status}`);
    return data;
  }

  /** Trade a code from the account page for this plugin's token. */
  async pair(code: string): Promise<{ token: string; user: string }> {
    const r = await this.call<{ token: string; user: string }>("POST", "/pair", { code: code.trim() });
    this.token = r.token;
    return r;
  }
  hello(ctx: FileContext, version: string) {
    return this.call<{ ok: true; user: string }>("POST", "/hello", { session: this.session, fileKey: ctx.fileKey, fileName: ctx.fileName, page: ctx.page, selection: ctx.selection, version, editor: ctx.editor });
  }
  poll() {
    return this.call<{ tasks: (Task | { kind: "cancel"; taskId: string })[] }>("GET", `/poll?session=${encodeURIComponent(this.session)}`, undefined, 45_000);
  }
  result(taskId: string, r: TaskResult) {
    return this.call<{ ok: true }>("POST", "/result", { taskId, ok: r.ok, ...(r.error ? { error: r.error.slice(0, 20_000) } : {}), ...(r.result ? { result: r.result } : {}) }, 60_000);
  }
  presence(ctx: Partial<FileContext>, confirming?: boolean) {
    return this.call<{ ok: true }>("POST", "/presence", { session: this.session, ...(ctx.page ? { page: ctx.page } : {}), ...(ctx.selection ? { selection: ctx.selection } : {}), ...(confirming === undefined ? {} : { confirming }) });
  }
}

/** How long to wait before trying again after the n-th failure in a row: 2, 4, 8, 16, then 30 seconds. */
export const backoff = (n: number) => Math.min(30, 2 ** Math.max(1, n)) * 1000;
