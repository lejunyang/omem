import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentProfile } from "../../../core/config.ts";
import { all, one, run, dbAfter, dbBegun } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { modelDisplayName } from "../../../kernel/agent/ai/ai-keys.ts";
import { resolveModelOption } from "../../../kernel/agent/backends/models.ts";
import { isAgentRunError } from "../../../kernel/agent/types.ts";
import { agentRunError, replyFromSegments, sessionPrompt, type AgentEvent, type AgentRequest, type AgentResult } from "../../../kernel/agent/types.ts";
import { abortable, replyReader, sse, terminal, turnEnded, unpackMessage, unrepeated, waitDoubao, type Item, type Message, type MessageData } from "./doubao-stream.ts";
import { doubaoAppSource } from "./app-points.ts";

/**
 * Doubao as a model backend, through the Doubao OpenAPI (Managed Agent: sessions, events,
 * per-reply SSE stream). It runs in Doubao's cloud: no local process, no omem MCP tools —
 * what the model knows is what the prompt carries, so it suits answering and writing, not
 * investigating with omem's tools.
 *
 * Auth is a user access token from a Feishu app that has the doubao:* user scopes (the user
 * authorizes once by device code). Apps differ: lark-cli's app, omem's own bot app, … Each one
 * the owner may use is checked for the scopes (`doubaoApps`), and the token is kept per app in
 * `<home>/secrets/doubao.json` (owner-only), refreshed with the refresh token.
 */

export const DOUBAO_BASE = "https://open.doubao.com/open-apis/agent";
const FEISHU = "https://open.feishu.cn/open-apis";
const ACCOUNTS = "https://accounts.feishu.cn";
import { DOUBAO_REQUIRED, DOUBAO_SCOPES } from "./doubao-scopes.ts";
export { DOUBAO_REQUIRED, DOUBAO_SCOPES };
const REQUIRED = DOUBAO_REQUIRED;

type FetchLike = typeof fetch;
let fetchImpl: FetchLike = (...a) => fetch(...a);
/** Tests: answer HTTP calls without the network. */
export function setDoubaoFetchForTests(f: FetchLike | null) {
  fetchImpl = f ?? ((...a) => fetch(...a));
  modelCache.clear();
  projectPending.clear();
}

// ---- tokens --------------------------------------------------------------------------------

export type DoubaoToken = { appId: string; accessToken: string; refreshToken?: string; expiresAt: string; refreshExpiresAt?: string; scope?: string; savedAt: string };
/** Resolve the actual owner of a user access token, independently of where it was saved. */
export async function doubaoCredentialOwner(app: App, credential: DoubaoCredential, signal?: AbortSignal) {
  const res = await fetchImpl(`${FEISHU}/authen/v1/user_info`, { headers: { Authorization: `Bearer ${credential.token}` }, signal });
  const body = await res.json() as { code: number; data?: { open_id?: string; union_id?: string; email?: string } };
  if (!res.ok || body.code !== 0 || !body.data) throw new Error("无法核对豆包令牌的主人");
  const { resolveIdentity, emailHolder } = await import("../../../core/users.ts");
  const who = body.data;
  return await resolveIdentity(app, "lark", who.open_id) ?? await resolveIdentity(app, "lark", who.union_id) ?? (await emailHolder(app, who.email))?.id ?? null;
}
const tokenFile = (home: string) => join(home, "secrets", "doubao.json");

export function readDoubaoTokens(home: string): Record<string, DoubaoToken> {
  try {
    const v = JSON.parse(readFileSync(tokenFile(home), "utf8"));
    // The first version kept one token at the top level.
    if (v && typeof v.accessToken === "string" && typeof v.appId === "string") return { [v.appId]: v };
    return v ?? {};
  } catch {
    return {};
  }
}

export function saveDoubaoToken(home: string, t: DoubaoToken) {
  const dir = join(home, "secrets");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const all = readDoubaoTokens(home);
  all[t.appId] = t;
  writeFileSync(tokenFile(home), JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(tokenFile(home), 0o600);
  } catch {}
}

function tokenFrom(appId: string, t: { access_token: string; refresh_token?: string; expires_in?: number; refresh_token_expires_in?: number; scope?: string }): DoubaoToken {
  const now = Date.now();
  return {
    appId,
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    expiresAt: new Date(now + (t.expires_in ?? 7200) * 1000).toISOString(),
    refreshExpiresAt: t.refresh_token_expires_in ? new Date(now + t.refresh_token_expires_in * 1000).toISOString() : undefined,
    scope: t.scope,
    savedAt: new Date(now).toISOString(),
  };
}

/** App credentials omem can use for the OAuth calls: its bot (and any app it keeps a secret for). */
export type DoubaoApp = { appId: string; secret: string; name?: string };

function deadline(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function oauthToken(app: DoubaoApp, body: Record<string, string>, signal?: AbortSignal) {
  const r = await fetchImpl(`${FEISHU}/authen/v2/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: app.appId, client_secret: app.secret, ...body }),
    signal: deadline(20_000, signal),
  });
  return (await r.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; refresh_token_expires_in?: number; scope?: string; error?: string; error_description?: string; code?: number; msg?: string };
}

/** A usable access token for this app, refreshed when it is about to expire; null when the owner must authorize again. */
export async function doubaoAccessToken(home: string, app: DoubaoApp, signal?: AbortSignal): Promise<string | null> {
  const t = readDoubaoTokens(home)[app.appId];
  if (!t) return null;
  if (Date.parse(t.expiresAt) - Date.now() > 5 * 60_000) return t.accessToken;
  if (!t.refreshToken || (t.refreshExpiresAt && Date.parse(t.refreshExpiresAt) < Date.now())) return null;
  const r = await oauthToken(app, { grant_type: "refresh_token", refresh_token: t.refreshToken }, signal);
  if (!r.access_token) return null;
  const next = tokenFrom(app.appId, r as { access_token: string });
  // Feishu may not return a new refresh token on every refresh.
  if (!next.refreshToken) Object.assign(next, { refreshToken: t.refreshToken, refreshExpiresAt: t.refreshExpiresAt });
  next.scope ??= t.scope;
  saveDoubaoToken(home, next);
  return next.accessToken;
}

/**
 * Device-code authorization (RFC 8628) as the owner, for the doubao scopes on one app.
 * `onCode` gets the link to open in Feishu; resolves once the owner confirms (or rejects on expiry).
 */
export async function authorizeDoubao(home: string, app: DoubaoApp, onCode: (url: string, userCode: string, expiresIn: number) => void, signal?: AbortSignal): Promise<DoubaoToken> {
  const basic = "Basic " + Buffer.from(`${app.appId}:${app.secret}`).toString("base64");
  // Feishu refuses the whole authorization over one scope the app lacks: ask for what it has when a turn runs with that.
  const { granted } = await checkDoubaoApp(home, app);
  const asked = REQUIRED.every((s) => granted.includes(s)) ? DOUBAO_SCOPES.filter((s) => granted.includes(s)) : DOUBAO_SCOPES;
  const r = await fetchImpl(`${ACCOUNTS}/oauth/v1/device_authorization`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: basic },
    body: new URLSearchParams({ client_id: app.appId, scope: [...asked, "offline_access"].join(" ") }),
    signal: AbortSignal.timeout(20_000),
  });
  const d = (await r.json()) as { device_code?: string; user_code?: string; verification_uri_complete?: string; verification_uri?: string; expires_in?: number; interval?: number; error?: string; error_description?: string };
  if (!d.device_code) throw new Error(`飞书没有发起授权：${d.error_description ?? d.error ?? r.status}`);
  onCode(d.verification_uri_complete ?? d.verification_uri ?? "", d.user_code ?? "", d.expires_in ?? 600);
  let interval = (d.interval ?? 5) * 1000;
  const until = Date.now() + (d.expires_in ?? 600) * 1000;
  while (Date.now() < until) {
    await new Promise((res) => setTimeout(res, interval));
    if (signal?.aborted) throw new Error("CANCELLED");
    const t = await oauthToken(app, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: d.device_code });
    if (t.access_token) {
      const tok = tokenFrom(app.appId, t as { access_token: string });
      saveDoubaoToken(home, tok);
      return tok;
    }
    if (t.error === "slow_down") interval += 5000;
    else if (t.error && t.error !== "authorization_pending") throw new Error(`授权没有完成：${t.error_description ?? t.error}`);
  }
  throw new Error("授权链接已过期，请重新发起");
}

// ---- which app may use it --------------------------------------------------------------------

export type DoubaoAppStatus = {
  appId: string;
  name?: string;
  /** Doubao user scopes the app has been granted in the developer console. */
  granted: string[];
  missing: string[];
  /** Scopes the app lacks that only some features use (models, projects, attachments, session list). */
  optional: string[];
  /** The developer console page that applies for every missing doubao scope (user identity) at once. */
  applyLink?: string;
  /** Whether this omem holds a user token for it, and whether that token still works. */
  authorized: boolean;
  tokenScope?: string;
  error?: string;
};

/** Check one app: its granted doubao scopes (tenant token → application info) and the saved user token. */
export async function checkDoubaoApp(home: string, app: DoubaoApp): Promise<DoubaoAppStatus> {
  const out: DoubaoAppStatus = { appId: app.appId, name: app.name, granted: [], missing: [...REQUIRED], optional: [], authorized: false };
  try {
    const t = (await (await fetchImpl(`${FEISHU}/auth/v3/tenant_access_token/internal`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ app_id: app.appId, app_secret: app.secret }), signal: AbortSignal.timeout(15_000) })).json()) as { tenant_access_token?: string; code?: number; msg?: string };
    if (!t.tenant_access_token) return { ...out, error: `应用凭据不可用（${t.code}：${t.msg ?? ""}）` };
    const info = (await (await fetchImpl(`${FEISHU}/application/v6/applications/${app.appId}?lang=zh_cn`, { headers: { authorization: `Bearer ${t.tenant_access_token}` }, signal: AbortSignal.timeout(15_000) })).json()) as { code?: number; data?: { app?: { app_name?: string; scopes?: { scope: string; token_types?: string[] }[] } } };
    const scopes = info.data?.app?.scopes ?? [];
    out.name ??= info.data?.app?.app_name;
    out.granted = scopes.filter((s) => s.scope.startsWith("doubao:") && (!s.token_types || s.token_types.includes("user"))).map((s) => s.scope);
    out.missing = REQUIRED.filter((s) => !out.granted.includes(s));
    out.optional = DOUBAO_SCOPES.filter((s) => !REQUIRED.includes(s) && !out.granted.includes(s));
    if (out.missing.length || out.optional.length) {
      const { larkScopeLink } = await import("../../channels/lark/lark-setup.ts");
      out.applyLink = larkScopeLink(app.appId, [...out.missing, ...out.optional], undefined, "user");
    }
  } catch (e) {
    out.error = `连不上飞书开放平台：${(e as Error).message}`;
  }
  const saved = readDoubaoTokens(home)[app.appId];
  if (saved) {
    out.tokenScope = saved.scope;
    try {
      const token = await doubaoAccessToken(home, app);
      if (token) {
        if (!saved.scope?.split(/\s+/).includes("doubao:session:list")) {
          out.authorized = true;
          if (out.granted.includes("doubao:session:list")) out.error = "重新授权豆包可读取会话列表、模型和项目；现有授权仍可运行";
          return out;
        }
        const r = await fetchImpl(`${DOUBAO_BASE}/v1/sessions?page_size=1`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
        const v = (await r.json().catch(() => ({}))) as { code?: number; msg?: string };
        out.authorized = r.ok && v.code === 0;
        if (r.status === 403 || v.code === 99991668) {
          out.authorized = true;
          out.error = "重新授权豆包可读取会话列表；现有授权仍可运行";
          return out;
        }
        if (!out.authorized) out.error = `豆包接口拒绝了授权（${v.code ?? r.status}：${v.msg ?? ""}）`;
      }
    } catch (e) {
      out.error = `豆包接口不可用：${(e as Error).message}`;
    }
  }
  return out;
}

// ---- API -----------------------------------------------------------------------------------

type Envelope<T> = { code: number; msg: string; data: T };
async function api<T>(token: string, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const requestSignal = deadline(30_000, signal);
  const r = await fetchImpl(`${DOUBAO_BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body && !(body instanceof FormData) ? { "content-type": "application/json" } : {}) },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    signal: requestSignal,
  });
  const v = (await r.json().catch(() => {
    requestSignal.throwIfAborted();
    return null;
  })) as Envelope<T> | null;
  if (!r.ok || !v || v.code !== 0) {
    const code = v?.code ?? r.status;
    const msg = `豆包接口 ${method} ${path.replace(/\/\d{6,}/g, "/…")}：${code} ${v?.msg ?? r.statusText}`;
    if (code === 429001 || r.status === 429) throw agentRunError(msg, "rate-limit");
    if (code === 401001 || r.status === 401 || code === 99991663 || code === 99991668) throw Object.assign(new Error(`${msg}（重新授权豆包：账号页或 omem doubao auth）`), { code, status: r.status });
    throw Object.assign(new Error(msg), { code, status: r.status });
  }
  return v.data;
}

export type DoubaoCredential = { token: string; appId: string; userId: string; scope?: string };
export type DoubaoModel = { id: string; name: string; description?: string; reasoning_efforts: string[]; default_reasoning_effort?: string };
const modelCache = new Map<string, { until: number; value: Promise<DoubaoModel[]> }>();
const projectPending = new Map<string, Promise<string | undefined>>();
const credentialKey = (home: string, c: DoubaoCredential) => JSON.stringify([home, c.userId, c.appId]);
const reauthorize = (emit: (e: AgentEvent) => void) => emit({ type: "status", text: "重新授权豆包可启用模型列表和项目：在账号页打开豆包云端 AI，或运行 omem doubao auth" });
const hasScopes = (c: DoubaoCredential, scopes: string[]) => scopes.every(s => c.scope?.split(/\s+/).includes(s));
const permissionError = (e: unknown) => (e as { status?: number }).status === 403 || [99991663, 99991668, 99991679].includes((e as { code?: number }).code ?? 0);

/** The models the Doubao CLI on this machine lists, with ids (doubao-cli.ts `doubaoCliModels`). */
export type DoubaoCliModelSource = () => Promise<{ id?: string; name: string; efforts: string[]; defaultEffort?: string }[] | null>;

/** The Doubao CLI of this omem's machine, as a model source for the OpenAPI backend. */
export const doubaoCliModelSource = (app: Pick<App, "config">): DoubaoCliModelSource => async () => {
  const [{ allProfiles }, { doubaoCliModels }] = await Promise.all([import("../../../core/config.ts"), import("./doubao-cli.ts")]);
  return doubaoCliModels(allProfiles(app.config));
};

/**
 * Model IDs and names belong to one token owner and application, including concurrent probes.
 * Without `doubao:model:read` (the app cannot get it, or the person has not granted it) the list comes from
 * the Doubao CLI on this machine: its model ids are what the OpenAPI takes as `model_config.model` and it
 * checks each one's effort against the same lists. Not every CLI id is accepted (its "Auto" and some older
 * short ids are not), so each is tried with an empty session (no message, no turn; deleted at once) and only
 * the accepted ones are kept. That costs a create and a delete per model: kept for six hours.
 */
export async function doubaoModels(home: string, c: DoubaoCredential, emit: (e: AgentEvent) => void = () => {}, signal?: AbortSignal, cli?: DoubaoCliModelSource): Promise<DoubaoModel[]> {
  const key = credentialKey(home, c);
  const cached = modelCache.get(key);
  if (cached && cached.until > Date.now()) return cached.value;
  const fallback = async () => {
    const none = () => { modelCache.delete(key); reauthorize(emit); return []; };
    const listed = await cli?.().catch(() => null);
    if (!listed?.length) return none();
    const checked = await Promise.all(listed.filter(m => m.id).map(async (m): Promise<DoubaoModel | null> => {
      try {
        const d = await api<{ id: string }>(c.token, "POST", "/v1/sessions", { uuid: randomUUID(), name: "omem 检查模型", agent_config: { model_config: { model: m.id } } }, signal);
        await api(c.token, "DELETE", `/v1/sessions/${d.id}`).catch(() => {});
      } catch (e) {
        if ((e as { code?: number }).code === INVALID_PARAM) return null;
        throw e;
      }
      return { id: m.id!, name: m.name, reasoning_efforts: m.efforts, ...(m.defaultEffort ? { default_reasoning_effort: m.defaultEffort } : {}), description: "列表取自本机的豆包命令行" };
    }));
    const models = checked.filter((m): m is DoubaoModel => !!m);
    if (!models.length) return none();
    modelCache.set(key, { until: Date.now() + 6 * 3600_000, value: Promise.resolve(models) });
    emit({ type: "status", text: `这个飞书应用读不了豆包的模型列表（doubao:model:read），用本机豆包命令行列出的 ${models.length} 个模型` });
    return models;
  };
  const value = (hasScopes(c, ["doubao:model:read"]) ? api<{ models: DoubaoModel[] }>(c.token, "GET", "/v1/models", undefined, signal).then(d => d.models).catch(e => dbAfter(() => {
    if (!permissionError(e)) throw e;
    return fallback();
  })) : fallback()).catch(e => {
    modelCache.delete(key);
    throw e;
  });
  modelCache.set(key, { until: Date.now() + 10 * 60_000, value });
  return value;
}
/** `param is invalid`: what the OpenAPI says to a model id (or effort) it does not take. */
const INVALID_PARAM = 3440001;

/** Local account/app project IDs are configuration-independent and are never pulled to another device. */
async function doubaoProject(home: string, c: DoubaoCredential, name: string, emit: (e: AgentEvent) => void, signal?: AbortSignal): Promise<string | undefined> {
  if (!name) return undefined;
  if (!hasScopes(c, ["doubao:project:read", "doubao:project:write"])) { reauthorize(emit); return undefined; }
  const key = credentialKey(home, c) + name;
  const pending = projectPending.get(key);
  if (pending) return pending;
  const resolve = async () => {
    const path = join(home, "doubao-projects.json");
    const hash = createHash("sha256").update(key).digest("hex");
    const read = (): Record<string, string> => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return {}; } };
    const kept = read()[hash];
    if (kept) return kept;
    try {
      let pageToken: string | undefined;
      let id: string | undefined;
      for (let page = 0; page < 20; page++) {
        const d: { projects: { id: string; name: string }[]; has_more?: boolean; page_token?: string } = await api(c.token, "GET", `/v1/projects?page_size=100${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ""}`, undefined, signal);
        id = d.projects.find(p => p.name === name)?.id;
        if (id || !d.has_more) break;
        pageToken = d.page_token;
        if (page === 19) throw new Error("豆包项目列表超过查询上限");
      }
      if (!id) {
        const uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
        id = (await api<{ id: string }>(c.token, "POST", "/v1/projects", { uuid, name }, signal)).id;
      }
      writeFileSync(path, JSON.stringify({ ...read(), [hash]: id }) + "\n", { mode: 0o600 });
      return id;
    } catch (e) {
      if (!permissionError(e)) throw e;
      reauthorize(emit);
      return undefined;
    }
  };
  const work = resolve().finally(() => projectPending.delete(key));
  projectPending.set(key, work);
  return work;
}

const INLINE_MAX = 60_000;

/**
 * The turn's text, with the standing instructions in front on a new session. Past what a message takes,
 * the instructions go in an attached file and the turn's own task stays in the message — a prompt that
 * was all attachment read as a dossier to report on, and the model asked what to do next instead of
 * doing it. Only a task too long by itself goes into the file whole.
 */
async function messageContents(token: string, system: string | undefined, text: string, signal?: AbortSignal) {
  const whole = system ? `${system}\n\n---\n\n${text}` : text;
  if ([...whole].length <= INLINE_MAX) return [{ type: "text", text: whole }];
  const upload = async (filename: string, body: string) => {
    const form = new FormData();
    form.append("file", new Blob([body], { type: "text/markdown" }), filename);
    form.append("uuid", randomUUID());
    form.append("filename", filename);
    return { type: "file", uri: (await api<{ uri: string }>(token, "POST", "/v1/files", form, signal)).uri, name: filename };
  };
  const lead = `你的工作说明在附件 ${INSTRUCTIONS_FILE} 里，先读完它。附件是说明，不是要你汇报的材料：读完直接做下面这一轮要做的事，不要复述附件，也不要问先做哪件。`;
  if (system && [...lead, ...text].length + 8 <= INLINE_MAX) return [await upload(INSTRUCTIONS_FILE, system), { type: "text", text: `${lead}\n\n---\n\n${text}` }];
  return [await upload(WHOLE_FILE, whole), { type: "text", text: `这一轮的完整提示在附件 ${WHOLE_FILE} 里：前面是工作说明，最后是这一轮要做的事。读完直接照最后的要求做，不要复述附件，也不要问先做哪件。` }];
}
const INSTRUCTIONS_FILE = "工作说明.md";
const WHOLE_FILE = "完整提示.md";

function artifactLine(it: Item) {
  const url = it.document?.url ?? it.link?.url ?? it.file?.url ?? it.image?.url;
  return url ? `\n\n[${it.name ?? it.artifact_type ?? "产物"}](${url})` : "";
}

/** Run detail reads artifact metadata through the action/target index, never the response body. */
export async function doubaoArtifacts(app: App, runId: string) {
  return (await all<{ id: number; at: string; detail: string }>(app.db,
    "select id,at,detail from audit_events where action='doubao.artifact' and target=? order by id limit 200", runId))
    .map(row => ({ id: row.id, at: row.at, ...JSON.parse(row.detail) as { runId: string; artifactId: string; type?: string; name?: string; url?: string } }));
}

/**
 * One prompt turn. A new Doubao session is created per turn unless `resumeSessionId` names one
 * (threads keep it, so the conversation continues there). The reply streams from MessageStream;
 * reasoning becomes thoughts, artifacts are appended as links.
 */
export async function runDoubao(profile: AgentProfile, req: AgentRequest, emit: (e: AgentEvent) => unknown, ctx: { home: string; app: DoubaoApp; credential?: DoubaoCredential; project?: string; title?: string }): Promise<AgentResult> {
  const until = req.doubaoTurn?.deadline ?? Date.now() + (profile.runTimeoutMs ?? 2 * 3600_000);
  const signal = req.signal;
  if (signal?.aborted) throw new Error("CANCELLED");
  const accessToken = ctx.credential?.token ?? await doubaoAccessToken(ctx.home, ctx.app, signal);
  if (!accessToken) throw new Error("豆包还没有授权：在运行 omem 的电脑上执行 omem doubao auth（或网页 Agent 页的豆包授权）");
  let token = accessToken;
  const credential = ctx.credential ?? { token, appId: ctx.app.appId, userId: "owner", scope: readDoubaoTokens(ctx.home)[ctx.app.appId]?.scope };
  const refreshToken = async () => {
    if (!req.app) return;
    const { doubaoRunCredential } = await import("./doubao-auth.ts");
    const fresh = await doubaoRunCredential(req.app, credential.userId, { env: { DOUBAO_APP_ID: credential.appId } }, totalSignal());
    if (!fresh) throw agentRunError("豆包授权已失效，请重新授权豆包云端 AI", "unavailable");
    token = fresh.token;
  };
  const models = (profile.model && !req.doubaoTurn) || req.probe ? await doubaoModels(ctx.home, credential, emit, signal, req.app && doubaoCliModelSource(req.app)) : [];
  if (req.probe) return { text: "", stopReason: "probe", agent: "豆包", probe: {
    agent: "豆包 OpenAPI", modes: [], options: [{ id: "model", category: "model", current: profile.model ?? null, values: models.map(m => m.id) }],
    effortsByModel: Object.fromEntries(models.map(m => [m.id, m.reasoning_efforts])), modelNames: Object.fromEntries(models.map(m => [m.id, m.name])),
    modelNotes: Object.fromEntries(models.filter(m => m.description).map(m => [m.id, m.description!])),
  } };
  // The ID, else the name: a role's model can come from the Doubao CLI, which keeps names (models.ts SHARED_MODELS).
  const named = profile.model && !models.some(m => m.id === profile.model) ? resolveModelOption(profile.model, models.map(m => m.name)) : null;
  const model = models.find(m => named?.matched ? m.name === named.value : m.id === profile.model);
  let modelId = model?.id ?? profile.model;
  if (!req.doubaoTurn && req.strictSelection?.model && profile.model && !model)
    throw new Error(`指定模型 ${profile.model} 不可用，可选：${models.map(m => m.id).join(", ") || "无"}`);
  if (!req.doubaoTurn && req.strictSelection?.effort && profile.effort && !model?.reasoning_efforts.includes(profile.effort)) {
    if (req.strictSelection.effort === true) throw new Error(`模型 ${profile.model ?? "默认模型"} 不支持指定思考强度 ${profile.effort}，可选：${model?.reasoning_efforts.join(", ") || "无"}`);
    emit({ type: "status", text: `${model?.name ?? profile.model ?? "默认模型"} 没有思考强度 ${profile.effort}，按它的默认` });
  }
  let agent_config = modelId ? { model_config: { model: modelId, ...(profile.effort && model?.reasoning_efforts.includes(profile.effort) ? { reasoning_effort: profile.effort } : {}) } } : undefined;
  // The standing instructions open a new session; a resumed one already has them. What went is
  // reported once the session is known (a resume that fails becomes a new session).
  const streamOnly = !!credential.scope && !hasScopes(credential, ["doubao:session.message:read"]);
  const prompt = (resumed: boolean) => (streamOnly ? "这一轮只能接收一条回复。不要启动子 Agent 或后台任务。请自己完成后一次性回复结果，不要先发进度。\n\n" : "")
    + (resumed ? req.prompt : req.freshPrompt ?? req.prompt);
  const userMessage = async (resumed: boolean) => ({ type: "user.message", contents: await messageContents(token, resumed ? undefined : req.system, prompt(resumed), signal) });
  let bounded: AbortSignal | undefined;
  const totalSignal = () => bounded ??= deadline(Math.max(1, until - Date.now()), signal);
  let sessionId = req.doubaoTurn?.sessionId ?? req.resumeSessionId;
  let queryId: string;
  if (req.doubaoTurn) {
    queryId = req.doubaoTurn.queryId;
    emit({ type: "status", text: "接着读取重启前的豆包回复" });
    emit({ type: "session", sessionId: req.doubaoTurn.sessionId, resumed: true });
  } else if (sessionId) {
    try {
      const body = { uuid: randomUUID(), events: [{ ...await userMessage(true), ...(agent_config ? { agent_config } : {}) }] };
      const send = () => api<{ messages: Message[] }>(token, "POST", `/v1/sessions/${sessionId}/events`, body, totalSignal());
      const d = await send().catch(async e => {
        if ((e as { status?: number }).status !== 409) throw e;
        const previous = req.app && req.runId && await one<{ reply_id: string | null; reply_run_id: string | null }>(req.app.db,
          "select reply_id,reply_run_id from session_cleanup where session_id=? and app_id=? and user_id=? limit 1", sessionId!, credential.appId, credential.userId);
        if (!previous || !previous.reply_id || previous.reply_run_id !== req.runId) throw agentRunError("豆包会话正有其他回复在生成，稍后重试", "queue");
        emit({ type: "status", text: "正在等待本次运行上一轮的豆包回复结束" });
        const waitUntil = Math.min(until, Date.now() + 10 * 60_000);
        while (Date.now() < waitUntil) {
          await refreshToken();
          const read = (id: string) => api<MessageData>(token, "GET", `/v1/sessions/${sessionId}/messages/${id}`, undefined, totalSignal());
          const message = unpackMessage(await read(previous.reply_id));
          if (terminal(message.status) && (!message.reply_id || turnEnded((await read(message.reply_id)).turn_status))) return send();
          await waitDoubao(Math.min(15_000, waitUntil - Date.now()), totalSignal());
        }
        totalSignal().throwIfAborted();
        if (Date.now() >= until) throw agentRunError("豆包超过运行总时限，已停止", "idle");
        await api(token, "POST", `/v1/sessions/${sessionId}/events`, { uuid: randomUUID(), events: [{ type: "user.interrupt", message_id: previous.reply_id }] }, totalSignal());
        return send();
      });
      queryId = d.messages[0].id;
      emit({ type: "session", sessionId, resumed: true });
      sessionPrompt({ resumed: true }, req, prompt(true), emit);
    } catch (e) {
      if (signal?.aborted) throw new Error("CANCELLED");
      if (bounded?.aborted) throw agentRunError("豆包超过运行总时限，已停止", "idle");
      if (isAgentRunError(e)) throw e;
      if (req.callerRebuildsOnResumeFailure || (e as Error).message === "CANCELLED") throw e;
      emit({ type: "status", text: `无法继续之前的豆包会话，改为新会话：${(e as Error).message.slice(0, 120)}` });
      sessionId = undefined;
    }
  }
  if (!sessionId) {
    if (signal?.aborted) throw new Error("CANCELLED");
    const project_id = await doubaoProject(ctx.home, credential, ctx.project ?? "omem", emit, signal);
    const initial_events = [await userMessage(false)];
    const uuid = randomUUID();
    emit({ type: "status", text: `正在创建豆包会话（请求 ${uuid}）` });
    // Written down before it is sent: a stop in between leaves the request to be found.
    await dbBegun();
    if (signal?.aborted) throw new Error("CANCELLED");
    // Once sent, keep reading the receipt up to api's 30s deadline: the server may
    // have created the session already. The run signal still stops the reply stream.
    const create = (uuid: string) => api<{ id: string; messages: Message[] }>(token, "POST", "/v1/sessions", { uuid, name: [...(ctx.title ?? req.prompt)].slice(0, 60).join(""), initial_events, ...(project_id ? { project_id } : {}), ...(agent_config ? { agent_config } : {}) });
    const cancelled = (uuid: string) => (error: unknown): never => {
      if (!signal?.aborted) throw error;
      emit({ type: "status", text: `取消时未取得豆包会话 ID（创建请求 ${uuid}）：${(error as Error).message}` });
      throw new Error("CANCELLED");
    };
    const d = await create(uuid).catch(async error => {
      // A model or effort this account does not take (3440001): the turn still runs, on the default.
      if (signal?.aborted || (error as { code?: number }).code !== INVALID_PARAM || !agent_config || req.strictSelection?.model || req.strictSelection?.effort) return cancelled(uuid)(error);
      emit({ type: "status", text: `豆包不接受模型 ${model?.name ?? modelId}${agent_config.model_config.reasoning_effort ? ` · ${agent_config.model_config.reasoning_effort}` : ""}，这一轮用默认模型` });
      agent_config = undefined;
      modelId = undefined;
      const again = randomUUID();
      return create(again).catch(cancelled(again));
    });
    sessionId = d.id;
    // 等会话登记完再读回复，立即取消或失败时才能找到要清理的会话。
    await emit({ type: "session", sessionId, resumed: false });
    queryId = d.messages[0].id;
    sessionPrompt({ resumed: false }, req, prompt(false), emit);
  }
  await req.onDoubaoTurn?.({ sessionId: sessionId!, queryId: queryId!, replyId: req.doubaoTurn?.replyId, deadline: until });
  emit({ type: "status", text: `已连接 豆包 · ${modelId ? model?.name ?? await modelDisplayName(modelId) : "默认模型"}` });

  const runSignal = totalSignal();
  const texts = new Map<string, string>();
  const order = new Map<string, { id: string; seq: number; kind: "text" | "artifact"; value: string }>();
  const artifacts = new Set(req.app && req.runId ? (await doubaoArtifacts(req.app, req.runId)).map(a => a.artifactId) : []);
  let replyId = req.doubaoTurn?.replyId;
  let status = "in_progress";
  const reader = replyReader(queryId!, path => api(token, "GET", `/v1/sessions/${sessionId}/messages${path}`, undefined, runSignal));
  let lastId: string | undefined;
  const rememberReply = async (id: string | undefined) => {
    if (!id) return;
    replyId = id;
    await req.onDoubaoTurn?.({ sessionId: sessionId!, queryId: queryId!, replyId, deadline: until });
    if (req.app && req.runId) await run(req.app.db, "update session_cleanup set reply_id=?,reply_run_id=? where session_id=? and app_id=? and user_id=?", id, req.runId, sessionId!, credential.appId, credential.userId);
  };
  let repeated = false;
  const once = (s: string) => {
    const kept = unrepeated(s);
    if (kept !== s) repeated = true;
    return kept;
  };
  const addItem = async (it: Item) => {
    if (it.type === "text") {
      const full = once(it.text ?? "");
      const seen = texts.get(it.id) ?? "";
      if (full.startsWith(seen) && full.length > seen.length) emit({ type: "text", text: full.slice(seen.length) });
      texts.set(it.id, full);
      order.set(it.id, { id: it.id, seq: it.seq ?? order.get(it.id)?.seq ?? order.size, kind: "text", value: full });
    } else if (it.type === "artifact") {
      order.set(it.id, { id: it.id, seq: it.seq ?? order.size, kind: "artifact", value: artifactLine(it) });
      if (artifacts.has(it.id)) return;
      artifacts.add(it.id);
      emit({ type: "tool", id: it.id, title: `产物：${it.name ?? it.artifact_type ?? ""}`, kind: "other", status: "completed" });
      const url = it.document?.url ?? it.link?.url ?? it.file?.url ?? it.image?.url;
      if (req.app && req.runId) await audit(req.app, credential.userId, "doubao.artifact", req.runId, { runId: req.runId, artifactId: it.id, type: it.artifact_type, name: it.name, url });
    }
  };
  const message = async (m: Message) => {
    await rememberReply(m.id);
    reader.observe(m.id, m);
    status = m.status;
    // A stored message is authoritative, including removed/rewritten blocks.
    order.clear();
    for (const it of m.items ?? []) await addItem(it);
  };
  const sessionStatus = async () => (await api<{ session: { status: string } }>(token, "GET", `/v1/sessions/${sessionId}`, undefined, runSignal)).session.status;
  const interrupt = () => api(token, "POST", `/v1/sessions/${sessionId}/events`, { uuid: randomUUID(), events: [{ type: "user.interrupt", ...(replyId ? { message_id: replyId } : {}) }] }).catch(() => {});
  let reconnects = 0, stalled = false;
  try {
    while (!terminal(status) && !req.doubaoTurn?.replyId) {
      await refreshToken();
      const ctrl = new AbortController();
      const streamSignal = AbortSignal.any([runSignal, ctrl.signal]);
      let idle: ReturnType<typeof setTimeout> | undefined;
      const touch = () => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => ctrl.abort(new Error("idle")), profile.idleTimeoutMs);
      };
      try {
        streamSignal.throwIfAborted();
        touch();
        const r = await fetchImpl(`${DOUBAO_BASE}/v1/sessions/${sessionId}/events/${queryId!}`, {
          headers: { authorization: `Bearer ${token}`, accept: "text/event-stream", ...(lastId ? { "Last-Event-ID": lastId } : {}) }, signal: streamSignal,
        });
        if (!r.ok || !r.body) throw new Error(`豆包消息流打不开：HTTP ${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}`);
        for await (const f of sse(r.body, streamSignal)) {
          touch();
          if (f.id && f.id === lastId) continue;
          if (f.id) lastId = f.id;
          let d: Record<string, any>;
          try { d = JSON.parse(f.data); } catch { continue; }
          switch (f.event) {
            case "text.delta": {
              const delta = String(d.delta ?? "");
              const before = texts.get(d.id) ?? "";
              // One frame carrying the whole block again: a resend, not more text.
              if (delta.length >= 16 && delta === before) { repeated = true; break; }
              const full = before + delta;
              texts.set(d.id, full);
              order.set(d.id, { id: d.id, seq: Number(d.seq ?? order.get(d.id)?.seq ?? order.size), kind: "text", value: full });
              emit({ type: "text", text: delta });
              break;
            }
            case "text": await addItem({ ...d, id: d.id, type: "text" }); break;
            case "reasoning.delta": emit({ type: "thought", text: String(d.delta ?? "") }); break;
            case "artifact": await addItem({ ...d, id: d.id, type: "artifact" }); break;
            case "message.in_progress": await rememberReply(d.message?.id ?? d.message_id); break;
            case "message.completed":
            case "message.failed":
            case "message.cancelled":
              status = f.event.slice("message.".length);
              await rememberReply(d.message?.id ?? d.message_id);
              reader.observe(replyId, d);
              if (d.message?.reply_id === queryId!) reader.tracking = true;
              if (d.message?.items) for (const it of d.message.items) await addItem(it);
              break;
            case "error": throw new Error(`豆包返回错误：${JSON.stringify(d.error ?? d).slice(0, 300)}`);
          }
          if (terminal(status)) break;
        }
      } catch (e) {
        runSignal.throwIfAborted();
      } finally {
        if (idle) clearTimeout(idle);
        ctrl.abort();
      }
      if (terminal(status)) break;
      if ((ctrl.signal.reason as Error)?.message === "idle") {
        let state: string | undefined;
        try { state = await sessionStatus(); }
        catch { runSignal.throwIfAborted(); emit({ type: "status", text: "豆包会话状态暂时读取失败，重新连接回复流" }); }
        if (state && state !== "in_progress") {
          if (replyId) {
            const m = await reader.read(replyId);
            if (m && terminal(m.status)) { await message(m); break; }
            if (reader.tracking) break;
          }
          throw agentRunError("豆包会话已停止，回复还没有完成，已停止等待", "idle");
        }
        if (state === "in_progress") {
          emit({ type: "status", text: "豆包仍在运行，重新连接回复流" });
          continue;
        }
      }
      if (reconnects >= 5) break;
      reconnects++;
      emit({ type: "status", text: `豆包回复流中断，正在第 ${reconnects} 次重连` });
      await waitDoubao(reconnects * 1000, runSignal);
    }
    // A completed message may only announce the work. Keep the run and its tool grant alive
    // until the user message reports that the turn itself ended.
    if (status === "completed" && replyId && !streamOnly) {
      try {
        const stored = await reader.read(replyId);
        if (stored && (stored.status !== "completed" || stored.items?.some(it => it.type === "text" || it.type === "artifact"))) await message(stored);
        else if (reader.tracking) status = "in_progress";
      } catch {
        runSignal.throwIfAborted();
        if (reader.tracking) status = "in_progress";
      }
    }
    if (!terminal(status)) emit({ type: "status", text: reader.tracking ? "豆包已发来一条消息，继续等这一轮的最终答复" :
      req.doubaoTurn?.replyId ? "按已保存的回复 ID 接着读取豆包结果" : "豆包回复流重连失败，改为每 15 秒读取回复" });
    // Polling has no stream to go idle: progress is the reply changing or the run logging something
    // (its omem tool calls arrive over HTTP). A reply that stops changing is checked against the
    // session; one that never ends after the model's work is done (seen after a hand-in tool call)
    // is interrupted, and the turn ends with what it has instead of waiting for the run's time limit.
    const stallMs = Math.max(profile.idleTimeoutMs ?? 600_000, 120_000);
    const lastEvent = async () => req.app && req.runId ? (await one<{ n: number | null }>(req.app.db, "select max(seq) n from run_events where run_id=?", req.runId))?.n ?? 0 : 0;
    const snapshot = async () => `${status}|${[...order.values()].map(o => `${o.id}:${o.value.length}`).join(",")}|${await lastEvent()}`;
    let seen = await snapshot(), progressAt = Date.now(), checkedAt = 0;
    while (!terminal(status)) {
      runSignal.throwIfAborted();
      await refreshToken();
      try {
        const stored = await reader.read(replyId);
        if (stored) await message(stored);
        else if (!reader.tracking && !replyId && await sessionStatus() !== "in_progress") throw agentRunError("豆包会话已停止，没查到回复，已停止等待", "idle");
      } catch (e) {
        runSignal.throwIfAborted();
        if (isAgentRunError(e) && e.kind === "idle" || [401, 403].includes((e as { status?: number }).status ?? 0)) throw e;
        emit({ type: "status", text: `豆包回复暂时读取失败，稍后继续：${String((e as Error)?.message ?? e).slice(0, 160)}` });
      }
      if (terminal(status)) break;
      const now = await snapshot();
      if (now !== seen) { seen = now; progressAt = Date.now(); }
      const quiet = Date.now() - progressAt;
      if (quiet >= stallMs && Date.now() - checkedAt >= stallMs) {
        checkedAt = Date.now();
        let state: string | undefined;
        try { state = await sessionStatus(); } catch (e) { runSignal.throwIfAborted(); }
        const minutes = Math.round(quiet / 60_000);
        if (reader.tracking && state && state !== "in_progress") throw agentRunError("豆包会话已停止，未能确认这一轮的最终答复", "idle");
        if (state && state !== "in_progress") {
          emit({ type: "status", text: `豆包会话已是 ${state}，这条回复 ${minutes} 分钟没有变化，按已有内容结束` });
          stalled = true;
          break;
        }
        if (quiet >= 2 * stallMs) {
          await interrupt();
          if (reader.tracking) throw agentRunError("豆包这一轮一直没有完成，已停止等待", "idle");
          emit({ type: "status", text: `豆包这条回复 ${minutes} 分钟没有任何进展，已打断，按已有内容结束` });
          stalled = true;
          break;
        }
        emit({ type: "status", text: `豆包回复 ${minutes} 分钟没有变化，会话仍在运行，继续等待` });
      }
      await waitDoubao(15_000, runSignal);
    }
  } catch (e) {
    if (signal?.aborted) { void interrupt(); throw new Error("CANCELLED"); }
    if (runSignal.aborted) { void interrupt(); throw agentRunError("豆包超过运行总时限，已停止", "idle"); }
    throw e;
  } finally {
    const counts = reader.tokens(replyId);
    if (counts) emit({ type: "tokens", ...counts });
  }
  if (status === "failed") throw new Error("豆包没有完成这次回答（failed）");
  const sorted = [...order.values()].sort((a, b) => a.seq - b.seq);
  const segments = sorted.filter(o => o.kind === "text").map(o => once(o.value));
  if (repeated) emit({ type: "status", text: "豆包把一段正文整段重复发了一遍，只留一份" });
  const links = sorted.filter(o => o.kind === "artifact").map(o => o.value).join("");
  const text = segments.join("\n\n") + links;
  if (stalled && !text.trim()) throw agentRunError("豆包回复一直没有完成，也没有写出内容，已停止等待", "idle");
  const reply = replyFromSegments(segments);
  return { text, reply: reply ? reply + links : undefined, model: modelId, stopReason: status === "cancelled" ? "cancelled" : "end_turn", sessionId, agent: "豆包" };
}

/** Continue a saved cloud turn through the same token refresh, polling and artifact handling. */
export function resumeDoubaoReply(profile: AgentProfile, req: AgentRequest, emit: (e: AgentEvent) => void, ctx: Parameters<typeof runDoubao>[3]): Promise<AgentResult> {
  return runDoubao(profile, req, emit, ctx);
}

/**
 * Delete a session omem made (`DELETE /v1/sessions/:id`), so finished one-off conversations do not
 * pile up in the owner's Doubao history. Also takes the Doubao CLI's conversation ids: same account.
 */
export async function deleteDoubaoSession(home: string, app: DoubaoApp, sessionId: string, accessToken?: string) {
  if (!/^[\w-]+$/.test(sessionId)) throw new Error("无效的豆包会话 id");
  const token = accessToken ?? await doubaoAccessToken(home, app);
  if (!token) throw new Error("豆包 OpenAPI 未授权");
  try {
    await api(token, "DELETE", `/v1/sessions/${sessionId}`);
  } catch (e) {
    if ((e as { code?: number }).code !== 3440008) throw e;
  }
}

/** Recovery must wait for a detached CLI task to finish before removing its session. */
export async function doubaoSessionStatus(home: string, app: DoubaoApp, sessionId: string, accessToken?: string): Promise<string | null> {
  if (!/^[\w-]+$/.test(sessionId)) throw new Error("无效的豆包会话 id");
  const token = accessToken ?? await doubaoAccessToken(home, app);
  if (!token) throw new Error("豆包 OpenAPI 未授权");
  try {
    const data = await api<{ session: { status: string } }>(token, "GET", `/v1/sessions/${sessionId}`);
    if (!data?.session?.status) throw new Error("豆包接口没有返回会话状态");
    return data.session.status;
  } catch (e) {
    if ((e as { code?: number }).code === 3440008) return null;
    throw e;
  }
}

/** The app whose token a doubao profile uses: `env.DOUBAO_APP_ID` on the profile, else the bot. */
export function doubaoAppFor(home: string, profile: Pick<AgentProfile, "env">, apps: DoubaoApp[]): DoubaoApp | null {
  const wanted = profile.env?.DOUBAO_APP_ID;
  if (wanted) return apps.find((a) => a.appId === wanted) ?? null;
  const tokens = readDoubaoTokens(home);
  return apps.find((a) => tokens[a.appId]) ?? apps[0] ?? null;
}

export function doubaoTokenExists(home: string) {
  return existsSync(tokenFile(home)) && Object.keys(readDoubaoTokens(home)).length > 0;
}

// ---- wiring --------------------------------------------------------------------------------

/**
 * Apps omem can authorize Doubao with: every Feishu app it holds a secret for (the bot first), as the
 * channel module lists them (app-points.ts); none while it is off.
 * lark-cli's app is listed by `doubaoStatus` for its scopes, but its secret stays in lark-cli.
 */
export async function doubaoApps(app: App): Promise<DoubaoApp[]> {
  return (await doubaoAppSource()?.apps(app)) ?? [];
}

/** Every app the owner might use, with what it lacks: the ones omem can authorize and lark-cli's own. */
export async function doubaoStatus(app: App) {
  const apps = await doubaoApps(app);
  const checked = await Promise.all(apps.map((a) => checkDoubaoApp(app.home, a)));
  let larkCliApp: { appId: string; granted: string[]; missing: string[]; usable: false; note: string } | null = null;
  try {
    const { larkCli } = await import("../../channels/lark/lark-cli.ts");
    const v = (await larkCli(["auth", "scopes"], 30_000)) as { appId?: string; userScopes?: string[] };
    if (v.appId && !apps.some((a) => a.appId === v.appId)) {
      const granted = (v.userScopes ?? []).filter((s) => s.startsWith("doubao:"));
      const missing = REQUIRED.filter((s) => !granted.includes(s));
      larkCliApp = { appId: v.appId, granted, missing, usable: false, note: missing.length ? "lark-cli 的应用没有开通豆包权限" : "lark-cli 的应用有豆包权限，但它的 App Secret 不在 omem 里：用 omem 机器人授权，或在 omem setup 里绑定这个应用" };
    }
  } catch {}
  return { apps: checked, larkCliApp, ready: checked.find((a) => a.authorized)?.appId ?? null };
}
