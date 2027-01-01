
import type { Connection } from "./connection";

/** The omem HTTP API, as the web page uses it, at the omem the connection points to. */
export class Api {
  /** Whether the last request reached omem with access (false: no answer, or a token is missing). */
  reachable = false;

  constructor(readonly conn: Connection) {}

  /** JSON, multipart, event streams and image previews use exactly the same authenticated route. */
  async response(path: string, options: { signal?: AbortSignal; method?: string; body?: unknown } = {}) {
    const { signal, method = "GET", body } = options;
    try {
      const { base, token } = await this.conn.target();
      const multipart = body instanceof FormData;
      return await fetch(base + path, {
        method, signal,
        headers: { ...(body === undefined || multipart ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: multipart ? body : body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      this.reachable = false;
      throw new Error(`连不上 omem（${this.conn.describe()}）：${(e as Error).message}。运行“omem：连接 omem…”检查连接方式`);
    }
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.response(path, { method, body });
    this.reachable = res.status !== 401;
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const msg = (data as { error?: string } | null)?.error ?? (typeof data === "string" ? data : res.statusText);
      throw Object.assign(new Error(res.status === 401 ? `${this.conn.describe()} 要访问令牌：运行“omem：连接 omem…”` : msg), { status: res.status });
    }
    return data as T;
  }

  get<T>(path: string) {
    return this.request<T>("GET", path);
  }
  post<T>(path: string, body: unknown = {}) {
    return this.request<T>("POST", path, body);
  }
  put<T>(path: string, body: unknown) {
    return this.request<T>("PUT", path, body);
  }
}

/** What omem sends as it happens, one JSON object at a time, until the stream ends or is stopped; nothing on a connection that carries no streams. */
export async function followEvents<T>(api: Pick<Api, "response">, path: string, signal: AbortSignal, on: (event: T) => void) {
  const res = await api.response(path, { signal });
  if (!res.ok || !res.body || !res.headers.get("content-type")?.startsWith("text/event-stream")) return void await res.body?.cancel();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) return;
      const lines = (rest + decoder.decode(value, { stream: true })).split("\n");
      rest = lines.pop()!;
      if (rest.length > 4_000_000) return;
      for (const line of lines) if (line.startsWith("data:")) on(JSON.parse(line.slice(5)) as T);
    }
  } finally {
    await reader.cancel();
  }
}

// ---- shapes the extension reads -----------------------------------------------------------------

export type Run = { id: string; kind: string; title: string; status: string; spaceId: string | null; createdAt: string; finishedAt?: string | null; input: Record<string, unknown>; output: Record<string, unknown> };
export type RunAt = { id: string; rounds: string[]; title: string; status: string; space: string | null; folder: "work" | "applied" };
export type Folder = { space: string; path: string; kind: "work" | "applied"; branch: string | null };
export type Severity = "blocker" | "major" | "minor" | "nit";
export type Decision = "fix" | "later" | "wontfix";
export type Finding = {
  id: number; review_id: string; severity: Severity; file_path: string | null; line: number | null; title: string; detail: string;
  suggestion: string; state: string; merged_into: number | null; triage_note: string; decision?: Decision | null; decision_note?: string; owner_suggestion?: string | null; fixed_by?: string | null;
};
export type Review = { id: string; code_run_id: string; round: number; check_name: string; verdict: string; summary: string; findings: Finding[] };
export type Reviews = { rounds: { runId: string; round: number; status: string; verdict: string | null }[]; reviews: Review[]; labels: Record<string, string> };
export type RunEvent = { seq: number; at: string; type: string; data: Record<string, unknown> };
export type Message = { id: string; role: "user" | "assistant"; text: string };
export type Space = { id: string; name: string; kind: string; rootPath: string | null };

export const SEVERITY: Record<Severity, string> = { blocker: "阻断", major: "严重", minor: "一般", nit: "提示" };
export const DECISION: Record<Decision, string> = { fix: "改", later: "暂不改", wontfix: "不改" };
export const STATUS: Record<string, string> = { queued: "排队中", running: "进行中", done: "完成", failed: "失败", cancelled: "已取消" };
