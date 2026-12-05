import { createHash, randomBytes, randomUUID } from "node:crypto";
import { audit } from "../auth/permissions.ts";
import type { App } from "../core/app.ts";
import { all, one, run } from "../core/db.ts";
import { activeUser, findUser, OWNER, scopeFor } from "../core/users.ts";
import { HttpError } from "../core/util.ts";
import { searchRun } from "../search/trace.ts";
import { addRunEvent, runUser } from "./runs.ts";
import { callTool, toolList, toolSchemas, type ToolContext } from "./tools.ts";
import { cloudToolNames, type AgentProfile } from "../core/config.ts";
import { checkCloudAddress, cloudAccess, cloudFailure, cloudIdentityRenewed, cloudIdentitySources, cloudTurnSucceeded } from "./cloud-probe.ts";
import type { BearerIdentity } from "../auth/authenticators.ts";
import { packageVersion } from "../core/version.ts";
import type { AgentEvent, AgentRequest, AgentResult } from "./types.ts";

type Access = { mode: "header" | "url"; url: string; level?: number; identity?: { authenticator: string } | null; probeId?: string };
export type CloudGitAccess = "none" | "read" | "write";
type Grant = { ctx: ToolContext; runId: string; profile: AgentProfile; access: Access; hash: string; expires: number; limit: number; session?: string; git: CloudGitAccess; probe?: boolean; failure?: string; stop?: () => void };
const grants = new Map<string, Grant>();
const watched = new WeakSet<App>();
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");
const sanitized = (text: string) => text.replace(/oct_[\w-]+/g, "[云端凭据]");
const purposes: Record<(typeof cloudToolNames)[number], string> = {
  search: "检索材料", read_source: "读原件", read_page: "读 Wiki 页", read_item: "读事项",
  read_ledger: "读研究记录", propose_directions: "交研究方向", trial_report: "交试验证据和结果",
  record_finding: "交研究发现", close_direction: "结束方向", stage_report: "交流程阶段证据和结果",
};
const toolSummary = (tools: ReadonlySet<string>) => [...tools].map(name => `${name}（${purposes[name as keyof typeof purposes] ?? toolList(new Set([name]))[0]?.description.split("。")[0] ?? "本轮角色工具"}）`).join("、") || "无";

export function cloudToolGuide(tools: ReadonlySet<string>, mode: Access["mode"], cli = false) {
  if (cli) return "\n\n## 云端工具\n本轮角色工具：" + toolSummary(tools) + "。用本轮连接中的命令调用，omem tool help 查看参数，omem_call 调用间接工具。票和身份必须一起发送；只用本轮连接。";
  return "\n\n## 云端工具\n本轮可用：" + toolSummary(tools) + "。GET 工具地址查看参数。" +
    (["trial_report", "record_finding", "stage_report"].some(name => tools.has(name))
      ? "沙箱文件宿主读不到，用对应工具的 evidence_text 交正文。" :
      tools.has("propose_directions") ? "用对应工具交结果。" : "") +
    (mode === "header" ? "带 Authorization，POST 地址/工具名，正文为 JSON 参数。" :
      "GET 地址/工具名?args=URL编码的JSON参数。每个地址只用一次，下次用响应里的 next。") +
    "只用本轮连接信息。按报错修正；授权结束或次数用完就停止。";
}
function rotate(g: Grant) {
  grants.delete(g.hash);
  const secret = "oct_" + randomBytes(32).toString("base64url");
  g.hash = hash(secret);
  grants.set(g.hash, g);
  return secret;
}
/** Credentials of runs that ended: a cloud sandbox keeps files between sessions, so a later run may find one in an old script. */
const retired = new Map<string, number>();
function revoke(g: Grant, reason: string) {
  if (!grants.delete(g.hash)) return;
  retired.set(g.hash, Date.now());
  if (retired.size > 500) retired.delete(retired.keys().next().value!);
  audit(g.ctx.app, g.ctx.userId ?? OWNER, "cloud-tools.revoke", g.runId, { reason });
}
export function revokeCloud(app: App, session?: string) {
  let count = 0;
  for (const g of grants.values()) if (g.ctx.app === app && (!session || session === g.session)) {
    revoke(g, session ? "清理会话" : "全部作废");
    count++;
  }
  return count;
}
export function cloudUsage(app: App) {
  const live = [...grants.values()].filter(g => g.ctx.app === app).map(g => ({ id: g.runId, limit: g.limit }));
  const active = one<{ n: number }>(app.db, `select count(*) n from json_each(?) j
    join runs r on r.id=json_extract(j.value,'$.id') and r.status='running'
    left join cloud_tool_usage u on u.run_id=r.id where coalesce(u.calls,0)<json_extract(j.value,'$.limit')`, JSON.stringify(live));
  return { activeCredentials: active!.n,
    availableTools: toolList(new Set(cloudToolNames)).map(({ name, description }) => ({ name, description: description.split("。")[0] + "。" })),
    recent: all(app.db, `select u.run_id as runId,r.title,u.calls,u.errors,u.last_error as lastError,u.at
      from cloud_tool_usage u join runs r on r.id=u.run_id order by u.at desc limit 50`) };
}
function remaining(g: Grant) {
  const used = one<{calls: number}>(g.ctx.app.db, "select calls from cloud_tool_usage where run_id=?", g.runId);
  return Math.max(0, g.limit - (used?.calls ?? 0));
}
const signedPath = (g: Grant, secret: string) => `${g.access.url}/api/tools/turn/${secret}`;

/** Backend-owned issuance; Git remains none unless an integration explicitly requests it. */
export function issueCloudCredential(app: App, profile: AgentProfile, ctx: ToolContext, options: { git?: CloudGitAccess; session?: string } = {}) {
  if (ctx.runId && runUser(app, ctx.runId) !== (ctx.userId ?? OWNER)) throw new HttpError(403, "凭据与运行身份不匹配");
  const access = cloudAccess(app, profile, undefined, ctx.userId ?? OWNER);
  if (!ctx.runId || !access.mode) throw new HttpError(403, access.reason ?? "缺少对应的云端运行");
  if (!one(app.db, "select 1 from runs where id=? and status='running'", ctx.runId)) throw new HttpError(403, "运行已结束");
  return issue(app, profile, ctx, access, options);
}

/** A short-lived Git-only grant after the probe has verified the token owner and independent identity. */
export function issueCloudProbeCredential(app: App, profile: AgentProfile, ctx: ToolContext, access: Access) {
  return issue(app, profile, { ...ctx, tools: new Set() }, access, { git: "write" }, true);
}

function issue(app: App, profile: AgentProfile, ctx: ToolContext, access: Access, options: { git?: CloudGitAccess; session?: string }, probe = false) {
  const git = options.git ?? "none";
  const cfg = app.config.agents.cloudTools;
  const g: Grant = { ctx: { ...ctx, itemDiscoverySpaces: undefined, tools: (access.level ?? 0) >= 2 ? new Set(ctx.tools) : new Set(cfg.tools.filter(t => ctx.tools?.has(t))) },
    runId: ctx.runId!, profile, access, hash: "", expires: Date.now() + (probe ? 120000 : cfg.ttlMinutes * 60000), limit: cfg.maxCalls,
    session: options.session, git, probe };
  if (!watched.has(app)) {
    watched.add(app);
    app.events.on("event", event => {
      if (event.type === "run" && ["done", "failed", "cancelled"].includes(event.status))
        for (const grant of grants.values()) if (grant.ctx.app === app && grant.runId === event.runId) revoke(grant, "运行结束");
    });
  }
  const secret = rotate(g);
  audit(app, ctx.userId ?? OWNER, "cloud-tools.issue", g.runId, { backend: profile.id, tools: [...g.ctx.tools!], spaces: ctx.spaces, expires: g.expires, git: g.git });
  return { secret, grant: g, release: () => revoke(g, "本轮结束") };
}

function credential(app: App, secret: string) {
  const key = hash(secret);
  const g = grants.get(key);
  if (!g && retired.has(key)) throw new HttpError(401, "这是之前一次运行的凭据，已作废：只用本轮提供的连接信息重新请求");
  if (!g || g.ctx.app !== app) throw new HttpError(401, "凭据无效、已使用或已作废，请停止重试");
  return g;
}

/** L1 uses its run ticket; L2 adds independent identity to the shared live run binding. */
export function validateCloudGitIdentity(app: App, g: Grant, space?: string, identity?: BearerIdentity) {
  if ((g.access.level ?? 0) >= 2 && (!identity || identity.userId !== (g.ctx.userId ?? OWNER) ||
    identity.expiresAt !== null && identity.expiresAt <= Date.now() || identity.provider !== g.access.identity?.authenticator)) throw new HttpError(403, "运行票与独立身份不匹配：需要本轮用户的有效身份凭据");
  const userId = g.ctx.userId ?? OWNER;
  if (!activeUser(findUser(app, userId)) || runUser(app, g.runId) !== userId) throw new HttpError(403, "凭据与运行身份不匹配或成员已停用");
  const spaces = scopeFor(app, userId, g.ctx.spaces);
  if (space !== undefined && spaces && !spaces.includes(space)) throw new HttpError(403, "仓库不在本轮可访问空间内");
}

export function authorizeCloudGit(app: App, secret: string, runId: string, write: boolean, space?: string, identity?: BearerIdentity) {
  const g = credential(app, secret);
  if (g.runId !== runId) throw new HttpError(403, "凭据与本次运行不匹配");
  if (!one(app.db, "select 1 from runs where id=? and status='running'", runId)) {
    revoke(g, "运行结束");
    throw new HttpError(401, "这是之前一次运行的凭据，运行已结束");
  }
  try {
    current(g);
    validateCloudGitIdentity(app, g, space, identity);
    if (g.git === "none" || (write && g.git !== "write")) throw new HttpError(403, write ? "本轮凭据不允许 push" : "本轮凭据不允许 clone / fetch");
  } catch (error) {
    addRunEvent(app, runId, "tool", { id: randomUUID(), kind: "git", via: "git-http", title: write ? "云端 push" : "云端 clone / fetch",
      status: "failed", output: sanitized((error as Error).message).slice(0, 500) });
    throw error;
  }
  return g;
}

export async function cloudTurn(app: App, profile: AgentProfile, ctx: ToolContext, req: AgentRequest,
  emit: (e: AgentEvent) => void, execute: (req: AgentRequest, emit: (e: AgentEvent) => void) => Promise<AgentResult>) {
  const access = cloudAccess(app, profile, undefined, ctx.userId ?? OWNER);
  if (!ctx.runId || req.runId !== ctx.runId || !access.mode) throw new Error(access.reason ?? "缺少对应的云端运行");
  try { await checkCloudAddress(app, access.url); }
  catch {
    cloudFailure(app, profile, ctx.userId ?? OWNER, ctx.runId, "回调地址不可用");
    emit({ type: "status", text: "回调地址不可用，本轮只使用已有材料" });
    return execute({ ...req, system: req.system?.replace(/\n\n## 云端工具[\s\S]*?(?=\n\n---|$)/, ""),
      capabilities: { ...req.capabilities!, cloudHttp: false, omemAccess: "none" }, mcp: undefined, extraMcp: undefined }, emit);
  }
  req.signal?.throwIfAborted();
  if (cloudAccess(app, profile, undefined, ctx.userId ?? OWNER).mode !== access.mode) throw new HttpError(403, "云端权限已变化");
  const cfg = app.config.agents.cloudTools;
  const { grant: g, secret } = issueCloudCredential(app, profile, ctx, { session: req.resumeSessionId });
  const fallback = () => {
    revoke(g, "身份或运行绑定失败");
    emit({ type: "status", text: "身份或运行绑定失败，本轮只使用已有材料" });
    return execute({ ...req, system: req.system?.replace(/\n\n## 云端工具[\s\S]*?(?=\n\n---|$)/, ""),
      capabilities: { ...req.capabilities!, cloudHttp: false, omemAccess: "none" }, mcp: undefined, extraMcp: undefined }, emit);
  };
  const stop = () => revoke(g, "取消运行");
  req.signal?.addEventListener("abort", stop, { once: true });
  try {
    const controller = new AbortController();
    g.stop = () => controller.abort();
    const channel = access.mode === "url" ? { url: signedPath(g, secret) } : {
      url: access.url + "/api/tools", headers: { Authorization: "Bearer " + secret },
    };
    const turn = { ...req, signal: req.signal ? AbortSignal.any([req.signal, controller.signal]) : controller.signal, mcp: undefined, extraMcp: undefined };
    if ((access.level ?? 0) >= 2) {
      const source = cloudIdentitySources().find(s => s.authenticator === access.identity?.authenticator)!;
      const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
      const connection = `\n\n## 本轮连接（仅用于请求，不要复述）\nOMEM_URL=${quote(access.url)} OMEM_RUN_TICKET=${quote(secret)} OMEM_AUTH_CMD=${quote(source.command)} npx -y @omem-ai/cli@${packageVersion()} tool <工具> '<参数>'`;
      turn.prompt += connection;
      if (turn.freshPrompt) turn.freshPrompt += connection;
    } else if (cfg.credentialIn === "channel") turn.cloudChannel = channel;
    else {
      const connection = "\n\n本轮工具连接（仅用于请求，不要复述）\n" + JSON.stringify(channel);
      turn.prompt += connection;
      if (turn.freshPrompt) turn.freshPrompt += connection;
    }
    const result = await execute(turn, event => {
      if (event.type === "session") g.session = event.sessionId;
      // A streamed echo can split the token across frames. Emit the redacted, assembled reply once.
      if (event.type !== "text" && event.type !== "thought") emit(JSON.parse(sanitized(JSON.stringify(event))));
    });
    if (g.failure) return fallback();
    cloudTurnSucceeded(app, profile, ctx.userId ?? OWNER);
    const clean: AgentResult = JSON.parse(sanitized(JSON.stringify(result)));
    if (clean.text) emit({ type: "text", text: clean.text });
    return clean;
  } catch (error) {
    if (g.failure && !req.signal?.aborted) return fallback();
    if (!(error instanceof Error)) throw new Error(sanitized(String(error)));
    if (error.stack) error.stack = sanitized(error.stack);
    if (sanitized(error.message) !== error.message)
      Object.defineProperty(error, "message", { value: sanitized(error.message), configurable: true });
    // Nested provider errors can contain the original request.
    delete error.cause;
    throw error;
  } finally {
    req.signal?.removeEventListener("abort", stop);
    revoke(g, "本轮结束");
  }
}

function current(g: Grant) {
  const { app } = g.ctx;
  const access = g.probe ? g.access : cloudAccess(app, g.profile, undefined, g.ctx.userId ?? OWNER);
  if (g.probe && Date.now() >= g.expires) throw new HttpError(403, "探测凭据已过期");
  if (g.failure || !grants.has(g.hash) || access.url !== g.access.url || access.mode !== g.access.mode || access.level !== g.access.level || access.probeId !== g.access.probeId ||
    !one(app.db, "select 1 from runs where id=? and status='running'", g.runId))
    throw new HttpError(403, "本轮授权已结束，请停止重试");
  // Renew on demand after checking the live turn. A quiet period in the sandbox does not end the run.
  const at = Date.now();
  if (at >= g.expires) g.expires = at + app.config.agents.cloudTools.ttlMinutes * 60_000;
}

function logFailure(g: Grant, error: string) {
  const reason = sanitized(error).slice(0, 500);
  run(g.ctx.app.db, `insert into cloud_tool_usage(run_id,calls,errors,last_error,at) values(?,0,1,?,?)
    on conflict(run_id) do update set errors=errors+1,last_error=excluded.last_error,at=excluded.at`,
  g.runId, reason.slice(0, 200), new Date().toISOString());
  return reason;
}

export async function cloudRequest(app: App, secret: string, mode: Access["mode"], name?: string, args?: unknown, identity?: BearerIdentity) {
  const g = credential(app, secret);
  try {
    if (g.access.mode !== mode) throw new HttpError(403, "凭据与本轮请求不符，请停止重试");
    try { validateCloudGitIdentity(app, g, undefined, identity); current(g); }
    catch (error) {
      if (!g.failure) {
        g.failure = (error as Error).message;
        cloudFailure(app, g.profile, g.ctx.userId ?? OWNER, g.runId, g.failure);
      }
      g.stop?.();
      throw error;
    }
    if (identity && (g.access.level ?? 0) >= 2) cloudIdentityRenewed(app, g.profile, identity);
    if (!remaining(g)) throw new HttpError(429, "本次运行的调用次数已用完，请停止重试");
  } catch (e) {
    const reason = logFailure(g, (e as Error).message);
    addRunEvent(app, g.runId, "tool", { id: randomUUID(), title: "云端工具请求", kind: "omem", via: "cloud-http", status: "failed", output: reason });
    throw e;
  }
  // Reserve before any await, including rotating the URL so a concurrent replay cannot reuse it.
  const next = mode === "url" ? signedPath(g, rotate(g)) : undefined;
  run(app.db, `insert into cloud_tool_usage(run_id,calls,at) values(?,1,?) on conflict(run_id)
    do update set calls=calls+1,at=excluded.at`, g.runId, new Date().toISOString());
  const user = g.ctx.userId ?? OWNER;
  const tools = (g.access.level ?? 0) >= 2 ? new Set(g.ctx.tools) : new Set(app.config.agents.cloudTools.tools.filter(t => g.ctx.tools?.has(t)));
  const id = randomUUID();
  const input = JSON.stringify(args ?? {});
  const title = sanitized(name ?? "/api/tools").slice(0, 80);
  const event = (status: string, details = {}) => addRunEvent(app, g.runId, "tool", { id, title, kind: "omem", via: "cloud-http", status, ...details });
  event("in_progress", { input: sanitized(input).slice(0, 2000) });
  try {
    if (!activeUser(findUser(app, user))) throw new HttpError(403, "成员已停用，请停止重试");
    if (input.includes("oct_")) throw new HttpError(400, "工具参数不能包含凭据");
    if (name !== undefined && name !== "omem_call" && name !== "omem_help" && !tools.has(name)) {
      const reason = `工具不在本轮名单内。本轮可用：${toolSummary(tools)}。请按括号里的用途选择工具，GET 本轮工具地址可查看参数。`;
      event("failed", { output: logFailure(g, reason) });
      return { text: reason, isError: true, next, remaining: remaining(g) };
    }
    const ctx: ToolContext = { ...g.ctx, via: "cloud-http", tools, spaces: scopeFor(app, user, g.ctx.spaces) };
    const result = name === undefined ? { tools: toolSchemas(tools) } : await searchRun.run(g.runId, () => callTool(ctx, name, args));
    current(g);
    if ("text" in result) result.text = sanitized(result.text);
    if ("isError" in result && result.isError) event("failed", { output: logFailure(g, result.text) });
    else event("completed");
    if ("text" in result && Buffer.byteLength(JSON.stringify(result)) > 32000)
      result.text = result.text.slice(0, 4900) + "\n结果超过 32 KB，已截断；请缩小范围，不要重复原请求。";
    return { ...result, next, remaining: remaining(g) };
  } catch (e) {
    const reason = logFailure(g, (e as Error).message);
    event("failed", { output: reason });
    if (e instanceof HttpError) throw new HttpError(e.status, reason);
    throw new Error(reason);
  }
}
