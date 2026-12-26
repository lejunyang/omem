import { closeRunGit, openRunGit, runGitExchange, importRunGit } from "../git/run-git.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { audit } from "../../identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, dbTurnAtFirstQuery, dbTurn, dbLater } from "../../../core/db.ts";
import { activeUser, findUser, scopeFor } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { searchRun } from "../../../context/search/trace.ts";
import { addRunEvent, runUser, getRun, setRunOutput, isStopping } from "../run/runs.ts";
import { callTool, toolList, toolSchemas } from "../../../agents/tools.ts";
import type { ToolContext } from "../../tools/context.ts";
import { allProfiles, cloudToolNames, type AgentProfile } from "../../../core/config.ts";
import { checkCloudAddress, cloudAccess, cloudFailure, cloudIdentityRenewed, cloudIdentitySources, cloudTurnSucceeded } from "./cloud-probe.ts";
import type { BearerIdentity } from "../../identity/login/authenticators.ts";
import { cloudCliCommand } from "../../../core/version.ts";
import type { AgentEvent, AgentRequest, AgentResult } from "../types.ts";

type Access = { mode: "header" | "url"; url: string; level?: number; identity?: { authenticator: string } | null; probeId?: string };
export type CloudGitAccess = "none" | "read" | "write";
type Grant = { ctx: ToolContext; runId: string; profile: AgentProfile; access: Access; hash: string; expires: number; limit: number; session?: string; git: CloudGitAccess; probe?: boolean; slot?: string; failure?: string; stop?: () => void };
const grants = new Map<string, Grant>();
const watched = new WeakMap<App, Set<string>>();
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");
const sanitized = (text: string) => text.replace(/oct_[\w-]+/g, "[云端凭据]");
const purposes: Record<(typeof cloudToolNames)[number], string> = {
  search: "检索材料", read_source: "读材料", read_page: "读 Wiki 页", read_item: "读事项",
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
async function revoke(g: Grant, reason: string) {
  const live = grants.delete(g.hash);
  const removed = (await run(g.ctx.app.db, "delete from kv where key=?", "cloud-tools:grant:" + g.hash)).changes;
  if (!live && !removed) return;
  retired.set(g.hash, Date.now());
  if (retired.size > 500) retired.delete(retired.keys().next().value!);
  await audit(g.ctx.app, g.ctx.userId, "cloud-tools.revoke", g.runId, { reason });
}
export async function revokeCloud(app: App, session?: string) {
  let count = 0;
  for (const g of grants.values()) if (g.ctx.app === app && (!session || session === g.session)) {
    await revoke(g, session ? "清理会话" : "全部作废");
    count++;
  }
  const saved = await all<{ key: string; value: string }>(app.db,
    "select key,value from kv where key>=? and key<? order by key limit 500", "cloud-tools:grant:", "cloud-tools:grant;");
  for (const row of saved) {
    const value: SavedGrant = JSON.parse(row.value);
    if (session && value.session !== session) continue;
    const key = row.key.slice("cloud-tools:grant:".length);
    await run(app.db, "delete from kv where key=?", row.key);
    retired.set(key, Date.now());
    await audit(app, value.ctx.userId, "cloud-tools.revoke", value.runId, { reason: session ? "清理会话" : "全部作废" });
    count++;
  }
  while (retired.size > 500) retired.delete(retired.keys().next().value!);
  return count;
}
export async function cloudUsage(app: App) {
  const live = [...grants.values()].filter(g => g.ctx.app === app).map(g => ({ id: g.runId, limit: g.limit }));
  const active = await one<{ n: number }>(app.db, `select count(*) n from json_each(?) j
    join runs r on r.id=json_extract(j.value,'$.id') and r.status='running'
    left join cloud_tool_usage u on u.run_id=r.id where coalesce(u.calls,0)<json_extract(j.value,'$.limit')`, JSON.stringify(live));
  return { activeCredentials: active!.n,
    availableTools: toolList(new Set(cloudToolNames)).map(({ name, description }) => ({ name, description: description.split("。")[0] + "。" })),
    recent: await all(app.db, `select u.run_id as runId,r.title,u.calls,u.errors,u.last_error as lastError,u.at
      from cloud_tool_usage u join runs r on r.id=u.run_id order by u.at desc limit 50`) };
}
async function remaining(g: Grant) {
  const used = await one<{calls: number}>(g.ctx.app.db, "select calls from cloud_tool_usage where run_id=?", g.runId);
  return Math.max(0, g.limit - (used?.calls ?? 0));
}
const signedPath = (g: Grant, secret: string) => `${g.access.url}/api/tools/turn/${secret}`;

/** Backend-owned issuance; Git remains none unless an integration explicitly requests it. */
export async function issueCloudCredential(app: App, profile: AgentProfile, ctx: ToolContext, options: { git?: CloudGitAccess; session?: string } = {}) {
  if (ctx.runId && await runUser(app, ctx.runId) !== ctx.userId) throw new HttpError(403, "凭据与运行身份不匹配");
  const access = await cloudAccess(app, profile, undefined, ctx.userId);
  if (!ctx.runId || !access.mode) throw new HttpError(403, access.reason ?? "缺少对应的云端运行");
  if (!await one(app.db, "select 1 from runs where id=? and status='running'", ctx.runId)) throw new HttpError(403, "运行已结束");
  return issue(app, profile, ctx, access, options);
}

export async function registerCloudLifecycle(app: App) {
  if (watched.has(app)) return;
  const ids = new Set<string>();
  // This indexed range contains only device-local cloud grants, never the runs table.
  const saved = await all<{ value: string }>(app.db, "select value from kv where key>=? and key<? order by key limit 500", "cloud-tools:grant:", "cloud-tools:grant;");
  for (const row of saved) ids.add((JSON.parse(row.value) as SavedGrant).runId);
  watched.set(app, ids);
  app.events.on("event", event => dbTurnAtFirstQuery(async () => {
    if (event.type !== "run" || !["done", "failed", "cancelled"].includes(event.status) || !ids.delete(event.runId)) return;
    for (const grant of grants.values()) if (grant.ctx.app === app && grant.runId === event.runId) await revoke(grant, "运行结束");
    const stored = (await getRun(app, event.runId)).output.cloudGrants as Record<string, string> | undefined;
    for (const key of Object.values(stored ?? {})) await run(app.db, "delete from kv where key=?", "cloud-tools:grant:" + key);
  }));
}

/** A short-lived Git-only grant after the probe has verified the token owner and independent identity. */
export async function issueCloudProbeCredential(app: App, profile: AgentProfile, ctx: ToolContext, access: Access) {
  return issue(app, profile, { ...ctx, tools: new Set() }, access, { git: "write" }, true);
}

async function issue(app: App, profile: AgentProfile, ctx: ToolContext, access: Access, options: { git?: CloudGitAccess; session?: string }, probe = false) {
  const git = options.git ?? "none";
  const cfg = app.config.agents.cloudTools;
  const g: Grant = { ctx: { ...ctx, itemDiscoverySpaces: undefined, tools: (access.level ?? 0) >= 2 ? new Set(ctx.tools) : new Set(cfg.tools.filter(t => ctx.tools?.has(t))) },
    runId: ctx.runId!, profile, access, hash: "", expires: Date.now() + (probe ? 120000 : cfg.ttlMinutes * 60000), limit: cfg.maxCalls,
    session: options.session, git, probe };
  await registerCloudLifecycle(app);
  watched.get(app)!.add(g.runId);
  const secret = rotate(g);
  await audit(app, ctx.userId, "cloud-tools.issue", g.runId, { backend: profile.id, tools: [...g.ctx.tools!], spaces: ctx.spaces, expires: g.expires, git: g.git });
  return { secret, grant: g, release: () => revoke(g, "本轮结束") };
}

type SavedGrant = { runId: string; profileId: string; access: Access; expires: number; limit: number; session?: string;
  git: CloudGitAccess; slot: string; ctx: Omit<ToolContext, "app" | "tools"> & { tools: string[] } };
async function saveGrant(g: Grant) {
  if (!g.slot) return;
  const { app, tools, commandSandbox, commandHomeUser, commandTurn, browserProfilesRoot, incomingWork, token: _token, ...ctx } = g.ctx;
  const value: SavedGrant = { runId: g.runId, profileId: g.profile.id, access: g.access, expires: g.expires, limit: g.limit,
    session: g.session, git: g.git, slot: g.slot, ctx: { ...ctx, tools: [...tools!] } };
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value=excluded.value", "cloud-tools:grant:" + g.hash, JSON.stringify(value));
  const previous = (await getRun(app, g.runId)).output.cloudGrants as Record<string, string> | undefined;
  if (previous?.[g.slot] !== g.hash) await setRunOutput(app, g.runId, { cloudGrants: { ...previous, [g.slot]: g.hash } });
}
async function restoreGrant(app: App, key: string) {
  const row = await one<{ value: string }>(app.db, "select value from kv where key=?", "cloud-tools:grant:" + key);
  if (!row) return undefined;
  const saved: SavedGrant = JSON.parse(row.value);
  const profile = allProfiles(app.config).find(p => p.id === saved.profileId);
  if (!profile) { await run(app.db, "delete from kv where key=?", "cloud-tools:grant:" + key); return undefined; }
  const { profileId, ...value } = saved;
  const g: Grant = { ...value, profile, hash: key, ctx: { ...saved.ctx, app, tools: new Set(saved.ctx.tools) } };
  if (!await one(app.db, "select 1 from runs where id=? and status in ('running','queued')", g.runId)) {
    await run(app.db, "delete from kv where key=?", "cloud-tools:grant:" + key);
    return undefined;
  }
  grants.set(key, g);
  await registerCloudLifecycle(app);
  watched.get(app)!.add(g.runId);
  return g;
}
/** Drop process handles for shutdown while keeping hashes and scopes of unfinished L3 turns. */
export async function holdCloudGrants(app: App) {
  for (const [key, g] of grants) if (g.ctx.app === app && g.slot) { await saveGrant(g); grants.delete(key); }
}

async function credential(app: App, secret: string) {
  const key = hash(secret);
  const g = grants.get(key) ?? await restoreGrant(app, key);
  if (!g && retired.has(key)) throw new HttpError(401, "这是之前一次运行的凭据，已作废：只用本轮提供的连接信息重新请求");
  if (!g || g.ctx.app !== app) throw new HttpError(401, "凭据无效、已使用或已作废，请停止重试");
  return g;
}

/** L1 uses its run ticket; L2 adds independent identity to the shared live run binding. */
export async function validateCloudGitIdentity(app: App, g: Grant, space?: string, identity?: BearerIdentity) {
  if ((g.access.level ?? 0) >= 2 && (!identity || identity.userId !== g.ctx.userId ||
    identity.expiresAt !== null && identity.expiresAt <= Date.now() || identity.provider !== g.access.identity?.authenticator)) throw new HttpError(403, "运行票与独立身份不匹配：需要本轮用户的有效身份凭据");
  const userId = g.ctx.userId;
  if (!activeUser(await findUser(app, userId)) || await runUser(app, g.runId) !== userId) throw new HttpError(403, "凭据与运行身份不匹配或成员已停用");
  const spaces = await scopeFor(app, userId, g.ctx.spaces);
  if (space !== undefined && spaces && !spaces.includes(space)) throw new HttpError(403, "仓库不在本轮可访问空间内");
}

export async function authorizeCloudGit(app: App, secret: string, runId: string, write: boolean, space?: string, identity?: BearerIdentity) {
  const g = await credential(app, secret);
  if (g.runId !== runId) throw new HttpError(403, "凭据与本次运行不匹配");
  const state = await one<{ status: string }>(app.db, "select status from runs where id=?", runId);
  if (state?.status === "queued") throw new HttpError(503, "运行正在接回，请稍后重试");
  if (state?.status !== "running") {
    await revoke(g, "运行结束");
    throw new HttpError(401, "这是之前一次运行的凭据，运行已结束");
  }
  try {
    await current(g);
    try { await validateCloudGitIdentity(app, g, space, identity); }
    catch (error) {
      if (!g.probe && !g.failure) {
        g.failure = (error as Error).message;
        await cloudFailure(app, g.profile, g.ctx.userId, g.runId, g.failure);
        g.stop?.();
      }
      throw error;
    }
    if (!g.probe && identity && (g.access.level ?? 0) >= 2) await cloudIdentityRenewed(app, g.profile, identity);
    if (g.git === "none" || (write && g.git !== "write")) throw new HttpError(403, write ? "本轮凭据不允许 push" : "本轮凭据不允许 clone / fetch");
  } catch (error) {
    await addRunEvent(app, runId, "tool", { id: randomUUID(), kind: "git", via: "git-http", title: write ? "云端 push" : "云端 clone / fetch",
      status: "failed", output: sanitized((error as Error).message).slice(0, 500) });
    throw error;
  }
  return g;
}

export async function cloudTurn(app: App, profile: AgentProfile, ctx: ToolContext, req: AgentRequest,
  emit: (e: AgentEvent) => void, execute: (req: AgentRequest, emit: (e: AgentEvent) => void) => Promise<AgentResult>) {
  const access = await cloudAccess(app, profile, undefined, ctx.userId);
  if (!ctx.runId || req.runId !== ctx.runId || !access.mode) throw new Error(access.reason ?? "缺少对应的云端运行");
  try { await checkCloudAddress(app, access.url); }
  catch {
    await cloudFailure(app, profile, ctx.userId, ctx.runId, "回调地址不可用");
    if (req.cloudGit || req.codeReview || ctx.role === "coder") throw new HttpError(403, "云端编码或评审的回调地址不可用");
    emit({ type: "status", text: "回调地址不可用，本轮只使用已有材料" });
    return execute({ ...req, system: req.system?.replace(/\n\n## 云端工具[\s\S]*?(?=\n\n---|$)/, ""),
      capabilities: { ...req.capabilities!, cloudHttp: false, omemAccess: "none" }, mcp: undefined, extraMcp: undefined }, emit);
  }
  req.signal?.throwIfAborted();
  if ((await cloudAccess(app, profile, undefined, ctx.userId)).mode !== access.mode) throw new HttpError(403, "云端权限已变化");
  const cfg = app.config.agents.cloudTools;
  const slot = req.hostSlot ?? "conversation";
  const previous = (await getRun(app, ctx.runId)).output;
  const pending = (previous.doubaoTurns as Record<string, { done?: boolean }> | undefined)?.[slot];
  const previousHash = pending && !pending.done ? (previous.cloudGrants as Record<string, string> | undefined)?.[slot] : undefined;
  const restored = previousHash ? grants.get(previousHash) ?? await restoreGrant(app, previousHash) : undefined;
  if (previousHash && !restored) throw new HttpError(403, "重启前的运行票已撤销，云端轮次停止");
  const git = restored?.git ?? req.cloudGit ?? "none";
  if (git !== "none" && access.level !== 3) throw new HttpError(403, "云端编码和评审需要已确认的 L3");
  const exchange = git !== "none" ? await openRunGit(app, ctx.runId, { deferred: git === "write", readOnly: git === "read" }) : undefined;
  let issued;
  try { issued = restored ? { grant: restored, secret: "" } : await issueCloudCredential(app, profile, ctx, { session: req.resumeSessionId, git }); }
  catch (error) { if (exchange) await closeRunGit(app, ctx.runId); throw error; }
  const { grant: g, secret } = issued;
  if (restored) {
    if (g.profile.id !== profile.id || g.ctx.userId !== ctx.userId) throw new HttpError(403, "恢复的云端票与本轮身份不匹配");
    g.ctx.tools = new Set([...g.ctx.tools!].filter(t => ctx.tools?.has(t)));
    await current(g);
  }
  if ((access.level ?? 0) >= 2 && req.hostSlot) { g.slot = slot; await saveGrant(g); }
  if (exchange) { exchange.users++; g.slot = slot; await saveGrant(g); }
  const fallback = async () => {
    await revoke(g, "身份或运行绑定失败");
    if (git !== "none") throw new HttpError(403, "云端编码或评审的身份绑定失败");
    emit({ type: "status", text: "身份或运行绑定失败，本轮只使用已有材料" });
    return execute({ ...req, system: req.system?.replace(/\n\n## 云端工具[\s\S]*?(?=\n\n---|$)/, ""),
      capabilities: { ...req.capabilities!, cloudHttp: false, omemAccess: "none" }, mcp: undefined, extraMcp: undefined }, emit);
  };
  const stop = () => dbTurn(() => revoke(g, "取消运行"));
  // db-async: 取消的那一方当场调用它，是那一轮的一部分
  req.signal?.addEventListener("abort", stop, { once: true });
  try {
    const controller = new AbortController();
    g.stop = () => controller.abort();
    const channel = access.mode === "url" ? { url: signedPath(g, secret) } : {
      url: access.url + "/api/tools", headers: { Authorization: "Bearer " + secret },
    };
    const turn = { ...req, signal: req.signal ? AbortSignal.any([req.signal, controller.signal]) : controller.signal, mcp: undefined, extraMcp: undefined };
    if ((access.level ?? 0) >= 2 && !restored) {
      const source = cloudIdentitySources().find(s => s.authenticator === access.identity?.authenticator)!;
      const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
      let connection = `\n\n## 本轮连接（仅用于请求，不要复述）\nOMEM_URL=${quote(access.url)} OMEM_RUN_TICKET=${quote(secret)} OMEM_AUTH_CMD=${quote(source.command)} ${cloudCliCommand()} tool <工具> '<参数>'`;
      if (exchange) connection += `\n先设置环境：export OMEM_URL=${quote(access.url)} OMEM_RUN_TICKET=${quote(secret)} OMEM_AUTH_CMD=${quote(source.command)}\n` +
        `独立身份：OMEM_IDENTITY=$(sh -c "$OMEM_AUTH_CMD")；Git 每次请求都带它：git -c http.extraHeader="X-Omem-Identity: $OMEM_IDENTITY" -c credential.helper='!${cloudCliCommand()} git-credential' clone ${quote(access.url + `/api/runs/${ctx.runId}/git`)}\n` +
        `提示中的宿主工作区路径用于宿主检查，请在 clone 的仓库目录完成本轮任务。本轮交办分支：${exchange.branch}。${git === "write" ? "只推交办分支；提交信息不要带 Co-authored-by，不要提交 .review-tmp/。调用 finish_task 或结束前先把提交推回本轮 Git 地址；宿主随后在工作区跑检查、交评审，沙箱自报测试仅作参考。" : "只读票允许 clone/fetch，禁止 push。用本轮角色的工具提交结果。"}\n` +
        "云端沙箱里的 origin 是本轮交换仓库；项目原 origin 由宿主按本人确认推送，不给沙箱原 origin 凭据。后续 fetch/push 同样使用凭据助手和独立身份头；身份过期时重新执行身份命令。";
      turn.prompt += connection;
      if (turn.freshPrompt) turn.freshPrompt += connection;
    } else if (!restored && cfg.credentialIn === "channel") turn.cloudChannel = channel;
    else if (!restored) {
      const connection = "\n\n本轮工具连接（仅用于请求，不要复述）\n" + JSON.stringify(channel);
      turn.prompt += connection;
      if (turn.freshPrompt) turn.freshPrompt += connection;
    }
    const result = await execute(turn, event => dbLater(async () => {
      if (event.type === "session") { g.session = event.sessionId; await saveGrant(g); }
      // A streamed echo can split the token across frames. Emit the redacted, assembled reply once.
      if (event.type !== "text" && event.type !== "thought") emit(JSON.parse(sanitized(JSON.stringify(event))));
    }));
    if (g.failure) return fallback();
    await cloudTurnSucceeded(app, profile, ctx.userId);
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
    if (isStopping() && !req.signal?.aborted) await saveGrant(g);
    else {
      await revoke(g, "本轮结束");
      if (exchange && --exchange.users === 0) {
        await closeRunGit(app, ctx.runId);
        const result = (await getRun(app, ctx.runId)).output.gitExchange as { import?: { status: string; reason?: string; ref?: string } };
        if (git === "write" && result.import?.status === "retained") throw new HttpError(409, `云端提交保留，工作区尚未导回：${result.import.reason}；${result.import.ref ?? "交换仓库"}`);
      }
    }
  }
}

async function current(g: Grant) {
  const { app } = g.ctx;
  if ((await one<{ status: string }>(app.db, "select status from runs where id=?", g.runId))?.status === "queued") throw new HttpError(503, "运行正在接回，请稍后重试");
  const profile = allProfiles(app.config).find(p => p.id === g.profile.id);
  if (!g.probe && !profile) throw new HttpError(403, "后端已移除，本轮授权结束");
  const access = g.probe ? g.access : await cloudAccess(app, profile!, undefined, g.ctx.userId);
  if (g.probe && Date.now() >= g.expires) throw new HttpError(403, "探测凭据已过期");
  if (g.failure || !grants.has(g.hash) || access.url !== g.access.url || access.mode !== g.access.mode || access.level !== g.access.level || access.probeId !== g.access.probeId ||
    !await one(app.db, "select 1 from runs where id=? and status='running'", g.runId))
    throw new HttpError(403, "本轮授权已结束，请停止重试");
  // Renew on demand after checking the live turn. A quiet period in the sandbox does not end the run.
  const at = Date.now();
  if (at >= g.expires) { g.expires = at + app.config.agents.cloudTools.ttlMinutes * 60_000; await saveGrant(g); }
}

async function logFailure(g: Grant, error: string) {
  const reason = sanitized(error).slice(0, 500);
  await run(g.ctx.app.db, `insert into cloud_tool_usage(run_id,calls,errors,last_error,at) values(?,0,1,?,?)
    on conflict(run_id) do update set errors=errors+1,last_error=excluded.last_error,at=excluded.at`,
  g.runId, reason.slice(0, 200), new Date().toISOString());
  return reason;
}

export async function cloudRequest(app: App, secret: string, mode: Access["mode"], name?: string, args?: unknown, identity?: BearerIdentity) {
  const g = await credential(app, secret);
  try {
    if (g.access.mode !== mode) throw new HttpError(403, "凭据与本轮请求不符，请停止重试");
    try { await validateCloudGitIdentity(app, g, undefined, identity); await current(g); }
    catch (error) {
      if (error instanceof HttpError && error.status === 503) throw error;
      if (!g.failure) {
        g.failure = (error as Error).message;
        await cloudFailure(app, g.profile, g.ctx.userId, g.runId, g.failure);
      }
      g.stop?.();
      throw error;
    }
    if (identity && (g.access.level ?? 0) >= 2) await cloudIdentityRenewed(app, g.profile, identity);
    if (!(await run(app.db, `insert into cloud_tool_usage(run_id,calls,at) values(?,1,?) on conflict(run_id)
      do update set calls=calls+1,at=excluded.at where cloud_tool_usage.calls<?`, g.runId, new Date().toISOString(), g.limit)).changes)
      throw new HttpError(429, "本次运行的调用次数已用完，请停止重试");
    // The same URL twice at once: the one that got here first has rotated it.
    if (mode === "url" && grants.get(hash(secret)) !== g) throw new HttpError(401, "凭据无效、已使用或已作废，请停止重试");
  } catch (e) {
    const reason = await logFailure(g, (e as Error).message);
    await addRunEvent(app, g.runId, "tool", { id: randomUUID(), title: "云端工具请求", kind: "omem", via: "cloud-http", status: "failed", output: reason });
    throw e;
  }
  const next = mode === "url" ? signedPath(g, rotate(g)) : undefined;
  const user = g.ctx.userId;
  const tools = (g.access.level ?? 0) >= 2 ? new Set(g.ctx.tools) : new Set(app.config.agents.cloudTools.tools.filter(t => g.ctx.tools?.has(t)));
  const id = randomUUID();
  const input = JSON.stringify(args ?? {});
  const title = sanitized(name ?? "/api/tools").slice(0, 80);
  const event = (status: string, details = {}) => addRunEvent(app, g.runId, "tool", { id, title, kind: "omem", via: "cloud-http", status, ...details });
  await event("in_progress", { input: sanitized(input).slice(0, 2000) });
  try {
    if (!activeUser(await findUser(app, user))) throw new HttpError(403, "成员已停用，请停止重试");
    if (input.includes("oct_")) throw new HttpError(400, "工具参数不能包含凭据");
    if (name !== undefined && name !== "omem_call" && name !== "omem_help" && !tools.has(name)) {
      const reason = `工具不在本轮名单内。本轮可用：${toolSummary(tools)}。请按括号里的用途选择工具，GET 本轮工具地址可查看参数。`;
      await event("failed", { output: await logFailure(g, reason) });
      return { text: reason, isError: true, next, remaining: await remaining(g) };
    }
    const ctx: ToolContext = { ...g.ctx, via: "cloud-http", tools, spaces: await scopeFor(app, user, g.ctx.spaces) };
    const target = name === "omem_call" ? (args as { tool?: unknown } | null)?.tool : name;
    if (g.git === "write" && target === "finish_task" && tools.has("finish_task")) {
      const exchange = await runGitExchange(app, g.runId);
      await importRunGit(app, exchange);
      const state = (await getRun(app, g.runId)).output.gitExchange as { import?: { status: string; reason?: string } };
      if (state.import?.status === "retained") throw new HttpError(409, "云端提交尚未导回：" + state.import.reason);
    }
    const result = name === undefined ? { tools: toolSchemas(tools) } : await searchRun.run(g.runId, () => callTool(ctx, name, args));
    await current(g);
    if ("text" in result) result.text = sanitized(result.text);
    if ("isError" in result && result.isError) await event("failed", { output: await logFailure(g, result.text) });
    else await event("completed");
    if ("text" in result && Buffer.byteLength(JSON.stringify(result)) > 32000)
      result.text = result.text.slice(0, 4900) + "\n结果超过 32 KB，已截断；请缩小范围，不要重复原请求。";
    return { ...result, next, remaining: await remaining(g) };
  } catch (e) {
    const reason = await logFailure(g, (e as Error).message);
    await event("failed", { output: reason });
    if (e instanceof HttpError) throw new HttpError(e.status, reason);
    throw new Error(reason);
  }
}
