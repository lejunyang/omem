export class ApiError extends Error {
  status: number;
  /** The browser is on its way to the login page (not a failure to show). */
  login = false;
  /** The response body as it came (a 409 that asks for a confirmation carries its numbers here). */
  data: unknown;
  constructor(status: number, message: string, data?: unknown) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

import { promptDialog } from "./lib/dialog";
import { browserPage, createLive, type LiveSource } from "./lib/live";
import type { Tone, UiField, ViewComponent } from "@omem-ai/plugin-sdk/blocks";
import { aiLine, backendLabel } from "./modules/agent/lib/model-names";
export type { Report as InsightsReport, Metric as InsightMetric, RecordRef as InsightRecord, Breakdown as InsightBreakdown, BreakdownRecord as InsightBreakdownRecord } from "../../src/loops/insights/types";
export type { UiField, ViewComponent };

// Opening the page from another machine needs an API token (`omem user token owner`
// or a pairing token): `http://host:4317/?token=…` saves it, or the page asks on 401.
try {
  const u = new URL(location.href);
  const t = u.searchParams.get("token");
  if (t) {
    localStorage.setItem("omem-token", t);
    u.searchParams.delete("token");
    history.replaceState(null, "", u.toString());
  }
} catch {}

function token() {
  try {
    return localStorage.getItem("omem-token") ?? "";
  } catch {
    return "";
  }
}

/** A URL the browser loads itself (images, downloads): carries the token as a query. */
export function authUrl(path: string) {
  const t = token();
  return t ? `${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(t)}` : path;
}

/** How main.ts goes to a page once the router is up; before that, the address itself. */
let navigate: ((to: string) => void) | null = null;
export function setNavigation(fn: (to: string) => void) {
  navigate = fn;
}
/** To the login page (src/auth), coming back here afterwards. */
export function toLogin() {
  if (location.hash.startsWith("#/login")) return;
  const back = location.hash.slice(1) || "/";
  const to = `/login${back !== "/" ? `?return=${encodeURIComponent(back)}` : ""}`;
  // Through the router: an address set while its first navigation is still settling is written back
  // by it, and the start page stayed with “请先登录” instead.
  if (navigate) navigate(to);
  else location.hash = `#${to}`;
}
/** Forget a pasted token too: signing out means this browser is nobody until it logs in again. */
export async function logout() {
  try {
    localStorage.removeItem("omem-token");
  } catch {}
  await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
  location.hash = "#/login";
  location.reload();
}

let asking: Promise<string | null> | null = null;
async function askToken() {
  asking ??= promptDialog("需要访问令牌", { message: "这台 omem 没有打开多人登录，从其他设备打开要令牌：在运行 omem 的机器上执行 omem user token owner。想用飞书登录，先在这台机器或配对过的设备（omem peer open）上打开 设置 → 成员 → 打开多人登录。", placeholder: "令牌", okText: "保存" }).finally(() => (asking = null));
  const t = (await asking)?.trim();
  if (!t) return false;
  try {
    localStorage.setItem("omem-token", t);
  } catch {}
  return true;
}

/**
 * The button the owner just pressed shows that the change it asked for is under way: a write
 * request (not GET) started within a moment of the press marks it `busy` (a spinner, not pressable
 * again) until the request settles. One place for every button, instead of a flag per handler.
 */
let pressed: { el: HTMLElement; at: number } | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("click", (e) => {
    const b = (e.target as Element | null)?.closest?.("button.btn");
    if (b) pressed = { el: b as HTMLElement, at: performance.now() };
  }, true);
}
const busyCount = new WeakMap<HTMLElement, number>();
function markBusy(method: string | undefined): () => void {
  const p = pressed;
  if (!method || method === "GET" || !p || !p.el.isConnected || performance.now() - p.at > 2000) return () => {};
  const el = p.el;
  busyCount.set(el, (busyCount.get(el) ?? 0) + 1);
  el.classList.add("busy");
  el.setAttribute("aria-busy", "true");
  return () => {
    const n = (busyCount.get(el) ?? 1) - 1;
    busyCount.set(el, n);
    if (n <= 0) {
      el.classList.remove("busy");
      el.removeAttribute("aria-busy");
    }
  };
}

export async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const done = (init as { retried?: boolean }).retried ? () => {} : markBusy(init.method);
  try {
    return await request<T>(path, init);
  } finally {
    done();
  }
}

async function request<T>(path: string, init: RequestInit & { json?: unknown }): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  const t = token();
  if (t) headers.authorization = `Bearer ${t}`;
  let body = init.body;
  if (init.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.json);
  }
  const res = await fetch(path, { ...init, headers, body });
  const text = await res.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  // Logging in is on (another machine's browser): the login page instead of asking for a token.
  // Waiting for approval, or only allowed to bind the primary provider: the login page says so.
  const said = (data ?? {}) as { login?: boolean; code?: string };
  if ((res.status === 401 && said.login) || (res.status === 403 && (said.code === "pending" || said.code === "restricted"))) {
    // A pasted token that no longer works is dropped, or it would hide the session cookie.
    if (res.status === 401 && t)
      try {
        localStorage.removeItem("omem-token");
      } catch {}
    toLogin();
    const err = new ApiError(res.status, (data as { error?: string })?.error ?? "请先登录");
    err.login = true;
    throw err;
  }
  if (res.status === 401 && !(init as { retried?: boolean }).retried && (await askToken())) return api<T>(path, { ...init, retried: true } as typeof init);
  if (!res.ok) throw new ApiError(res.status, (data && (data as { error?: string }).error) || res.statusText, data);
  return data as T;
}

export const get = <T = any>(path: string) => api<T>(path);
export const post = <T = any>(path: string, json?: unknown) => api<T>(path, { method: "POST", json: json ?? {} });
export const put = <T = any>(path: string, json?: unknown) => api<T>(path, { method: "PUT", json });
export const patch = <T = any>(path: string, json?: unknown) => api<T>(path, { method: "PATCH", json });
export const del = <T = any>(path: string, json?: unknown) => api<T>(path, { method: "DELETE", ...(json === undefined ? {} : { json }) });

export type ServerEvent =
  | { type: "run"; runId: string; status: string }
  | { type: "run-event"; runId: string; seq: number; event: { type: string; data: any; at: string } }
  | { type: "notification"; id: string; title: string; body: string; link?: string | null }
  | { type: "changed"; entity: string; id: string; spaceId?: string }
  | { type: "ask"; id: string; status: string; conversationId: string | null }
  | { type: "conversation"; conversationId: string }
  | { type: "ui"; id: string; conversationId: string }
  | { type: "plugin"; plugin: string; conversationId: string; blockId?: string; settings?: boolean }
  /** A work board's tasks changed (src/context/work/work-board.ts). */
  | { type: "work"; workId: string }
  /** A remote session handed to this person stopped being theirs (src/adapters/remote/grants.ts): only they hear it. */
  | { type: "remote-grant-ended"; sessionId: string; grantId: string; userId: string; ended: "revoked" | "expired" | "closed" };

/** A question, suggested next steps or an approval from an agent (server: agents/asks.ts). */
export type Ask = {
  id: string;
  runId: string | null;
  conversationId: string | null;
  kind: "question" | "suggestion" | "approval";
  question: string;
  options: { label: string; message?: string }[];
  allowText: boolean;
  tool: string | null;
  status: "pending" | "answered" | "cancelled";
  answer: string | null;
  /** Which option was picked (an answered question). */
  choice?: number | null;
  approved: boolean | null;
  result: string | null;
  shownAt: string | null;
  createdAt: string;
  /** A form and what to look at (docs/v2/kernel/interactive-ui.md). */
  ui?: {
    fields?: UiField[];
    view?: ViewComponent[];
    submitLabel?: string;
    /** The host's own cards (a flow stage, a design): title, what it belongs to, state as a tag. */
    head?: { title?: string; subtitle?: string; tag?: { text: string; tone: Tone } };
    /** Shown in place of the question when set (the question stays the text version). */
    body?: string;
    /** Pages to open, as buttons under the content. */
    links?: { text: string; url: string }[];
  } | null;
  value?: Record<string, unknown> | null;
  /** Asked for someone else by their assistant (`ask_user` with `to`). */
  askedBy?: string | null;
  askedByName?: string;
  /** The host's decision card this is (a flow's gate, a delegation's review), answered where its work is. */
  handler?: string | null;
};

/** What an agent showed under a reply (`show`). */
export type UiViewItem = { id: string; runId: string | null; conversationId?: string | null; title: string; components: ViewComponent[]; createdAt: string };

// The live events (lib/live.ts): one connection per page, only while the app frame is shown
// (App.vue enables it; a share link and the login page do not), closed while the page is hidden.
const live = createLive<ServerEvent>({
  open: () => {
    const t = token();
    return new EventSource(`/api/events${t ? `?token=${encodeURIComponent(t)}` : ""}`) as unknown as LiveSource;
  },
  page: browserPage(),
});
export const onServerEvent = (fn: (e: ServerEvent) => void) => live.subscribe(fn);
/** After the live connection was away (a hidden tab, a dropped connection): reload what may have changed. */
export const onServerResync = (fn: () => void) => live.onResync(fn);
export const setLiveEvents = (on: boolean) => live.enable(on);

// ---- shared types (mirrors server) ----
/** `via`: the repository's business space (`parent`) or one of its repositories (`child`), not a relation of its own. */
export type SpaceRelation = { space: string; name: string; kind: string; note: string; origin: "owner" | "agent"; evidence: string; updatedAt: string; via?: "parent" | "child" | "ancestor" | "descendant" };
export type Space = { id: string; name: string; kind: string; description: string; rootPath: string | null; parentId?: string | null; businessParentId?: string | null; hiddenInNavigation?: boolean; settings: Record<string, any>; sources?: number; pages?: number; related?: SpaceRelation[] };
/** How a hit is shown (src/context/search/present.ts): clean text around the match and the matched ranges. */
export type HitDisplay = { title: string; titleMarks: [number, number][]; text: string; marks: [number, number][]; place: string; link: string; label?: string };
export type Hit = { type: "chunk" | "page" | "memory" | "symbol" | "requirement" | "item" | "profile"; kind?: string; id: string; spaceId: string; title: string; path: string; sourceId?: string; uri?: string; sourceKind?: string; lineStart?: number; lineEnd?: number; snippet: string; score: number; via: string[]; status?: string; notes?: string[]; display?: HitDisplay; sameAs?: { sourceId: string; uri: string; title: string; spaceId: string }[]; elsewhere?: { sourceId: string; title: string; spaceId: string }[]; /** The page's or memory's 问法 that matched the query. */ matchedAsk?: string };
/** What an id names (`GET /api/lookup`). */
export type IdHit = { type: "run" | "memory" | "source" | "item" | "message" | "conversation" | "rule" | "page" | "notification"; id: string; title: string; snippet: string; spaceId: string | null; slug?: string; conversationId?: string; at?: string };
export type Memory = {
  id: string;
  spaceId: string;
  kind: string;
  subject: string;
  content: string;
  status: string;
  validFrom: string | null;
  validTo: string | null;
  supersededBy: string | null;
  supersedes: string | null;
  sourceRefs: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  agentProfile?: string | null;
  model?: string | null;
  effort?: string | null;
  runId?: string | null;
  agent?: string | null;
  tags?: string[];
  /** 问法: how someone would ask what this memory answers (docs/v2/context/asks.md), at most 5. */
  asks?: string[];
  reviewedAt?: string | null;
  reviewVerdict?: string | null;
  reviewNote?: string | null;
  /** Folder path inside the space; "" = not filed. */
  folder: string;
  /** Set while it is 仅私下 (ui/RangeChoice.vue). */
  visibility?: "private";
};
export type MemoryFolder = { spaceId: string; path: string; description: string; count: number; total: number };
export type ModelQuality = { model: string; stored: number; shadow: number; rejected: number; rejectedBy: Record<string, number>; reviewed: number; kept: number; rewritten: number; retracted: number; avgChars: number };
export type MemoryQuality = {
  stats: ModelQuality[];
  rejections: { id: string; space_id: string; tool: string; kind: string; content: string; codes: string[]; run_id: string | null; agent_profile: string | null; model: string | null; effort: string | null; shadow: boolean; at: string }[];
  pending: number;
  review: { enabled: boolean; profile?: string; model?: string; effort?: string; batch: number };
  compare: { profile: string; model?: string; effort?: string }[];
  runs: {
    run: { id: string; title: string; space_id: string; created_at: string; profile_id: string | null };
    live: { id: string; kind: string; content: string; status: string; review_verdict: string | null; model: string | null; agent_profile: string | null }[];
    rejected: { content: string; codes: string[] }[];
    shadows: { id: string; title: string; status: string; profile_id: string | null; writes: { id: string; tool: string; args: any; verdict: string | null; verdict_note: string | null; model: string | null }[]; rejected: { content: string; codes: string[] }[] }[];
  }[];
};
export type Item = { id: string; userId?: string; spaceId: string; /** The line or work item it hangs under (src/items/tree.ts). */ parentId?: string | null; kind: string; title: string; detail: string; status: string; priority: number; dueAt: string | null; remindAt: string | null; waitingOn: string | null; /** The person's name when `waitingOn` is an account (`user:<id>`). */ waitingName?: string; watch: any; sourceRefs: string[]; createdAt: string; updatedAt: string; closedAt: string | null; flow?: { stage: string; name: string; waiting: boolean } | null; /** When it closes by itself, and why then (open items). */ expiresAt?: string; expiryText?: string; /** Made by the assistant on its own (a candidate): why, and by which run kind. */ auto?: { why: string; by: string; follow?: string } };
export type ItemEvent = { id: number; itemId: string; at: string; kind: string; text: string; sourceRefs: string[]; actor: string; /** holder of its citations: `item-event:<syncKey>` */ syncKey?: string };
export type Run = { id: string; kind: string; spaceId: string | null; status: string; title: string; input: any; output: any; profileId: string | null; ai?: { profile: string; model?: string; modelName?: string; modelLabel?: string; backendLabel?: string; effort?: string; account?: RunAccount } | null; waiting?: string | null; parentId: string | null; error: string | null; createdAt: string; startedAt: string | null; finishedAt: string | null; quiet?: boolean; trigger?: RunTrigger | null };
/** How a run came about and who was behind it (src/kernel/runs/run-trigger.ts). */
export type RunTrigger = { via: "chat" | "guest" | "mention" | "rule" | "schedule" | "peer" | "member" | "flow"; by?: { key: string; name: string }; where?: string; source?: { kind: string; id: string; name: string }; followUp?: "wake" | "child" };
const VIA: Record<RunTrigger["via"], string> = { chat: "对话", guest: "访客提问", mention: "有人找你", rule: "规则", schedule: "定时", peer: "同伴设备", member: "成员操作", flow: "流程" };
/** "小王 · 访客提问": the person first, then how; a rule or schedule by its name. `full` adds where it happened. */
export function triggerLabel(t: RunTrigger | null | undefined, full = false) {
  if (!t) return "";
  const way = t.source && t.via !== "peer" ? `${VIA[t.via]}「${t.source.name}」` : VIA[t.via];
  // Carried over from the run that started it (a wake it set, a run it started): not that person again.
  const how = t.followUp ? `接着「${way}」的${t.followUp === "wake" ? "唤醒" : "后续"}` : way;
  return [t.by?.name, how, full || t.via === "peer" ? t.where : ""].filter(Boolean).join(" · ");
}
/** "codex · gpt-6.1-sol · low": what a run ran on, or its backend alone for runs recorded before models were. */
/** Whose AI account a run used (src/kernel/agent/accounts/run-account.ts). */
export type RunAccount = { holder: string; name?: string; login?: string; borrowed?: boolean; reason?: string; key?: true };
/** The account a run used, as the viewer reads it: "" for the owner's own run on a login no check named. */
export function accountLabel(r: Pick<Run, "ai">, me: { id: string; ownerName?: string } | null | undefined) {
  const a = r.ai?.account;
  if (!a) return "";
  if (a.key) return "共享密钥";
  const whose = a.holder === me?.id ? (me?.id === "owner" ? "" : "自己的账号") : a.holder === "owner" ? `${me?.ownerName ?? "本人"}的账号` : `${a.name ?? a.holder}的账号`;
  return [a.borrowed && whose ? `借用${whose}` : whose, a.login].filter(Boolean).join(" · ");
}
/** “后端 · 模型 · 强度”: the backend and the model by the names the server sent (`ai.backendLabel`, `ai.modelLabel`), else model-names.ts. */
export const aiLabel = (r: Pick<Run, "ai" | "profileId">) => (r.ai ? aiLine(r.ai) : backendLabel(r.profileId) ?? "");
export type RunEvent = { seq: number; at: string; type: string; data: any };
export type Source = { id: string; spaceId: string; kind: string; uri: string; title: string; visibility?: string; mime: string | null; meta: any; capturedAt: string; updatedAt: string; deletedAt: string | null; lines?: number; attention?: "focus" | "reference" | "ignore" | null; attentionBy?: "owner" | "agent" | "rule" | null; level?: { level: string; by: string | null; inherited: boolean } };
export type Card = { id: string; spaceId: string; front: string; back: string; sourceRefs: string[]; dueAt: string; reps: number; lapses: number; state: number; suspended: boolean };
