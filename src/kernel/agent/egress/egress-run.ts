import type { OwnSandbox } from "../sandbox/own-sandbox.ts";
import { OWNER } from "../../../core/users.ts";
import { commandExists } from "../host/spawn.ts";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { all, one, run, withinTx, dbLater } from "../../../core/db.ts";
import { accountOf, egressRequested, egressSupport, type SandboxAccount, type SandboxNetwork } from "../sandbox/sandbox.ts";
import { addRunEvent } from "../run/runs.ts";
import { modelOnlyContext, onToolTokenRevoked, toolContextForToken } from "../../tools/tokens.ts";
import type { ToolContext } from "../../tools/context.ts";
import type { McpAccess } from "../types.ts";
import { networkEnvironment } from "./network-policy.ts";
import { backendHosts, egressPolicy } from "./egress-policy.ts";
import { operationWho } from "../commands/operation-policy.ts";
import { startProxy, type HostUsage, type Refusal } from "./egress-proxy.ts";
import { verifySandboxLaunch, type AgentLaunchScope } from "../sandbox/sandbox-recovery.ts";

/** A host a run's proxy refused (`host` with its port, `name` without): the latest refusal (`at`), whose run it was (`member`) and which proxy. */
export type Denial = Refusal & { host: string; name: string; at: number; member: string; source: "agent" | "executor" };
const nameOf = (host: string) => { try { return new URL("http://" + host).hostname.replace(/^\[|\]$/g, ""); } catch { return host; } };
type Live = { runId: string | null; source: "agent" | "executor"; hosts: () => HostUsage[]; denials: Map<string, Denial> };
const active = new Map<App, Set<Live>>();
/** Marks the status event a run gets the first time its proxy refuses a host (`runDenials` reads them back). */
const DENIED = "egressDenied";

/**
 * Hosts this run's proxies refused, latest first: from the proxies still open and from the run's status
 * events. `since`: only refusals at or after this time by a proxy still open (an `aad` call's own).
 */
export async function runDenials(app: App, runId: string, opts: { source?: "agent" | "executor"; since?: number } = {}) {
  const live = [...(active.get(app) ?? [])].filter(l => l.runId === runId && (!opts.source || l.source === opts.source));
  const rows = live.flatMap(l => [...l.denials.values()]);
  if (opts.since === undefined)
    for (const r of await all<{ data: string }>(app.db, "select data from run_events where run_id=? and type='status' and data like ? order by seq desc limit 32", runId, `%"${DENIED}":%`)) {
      const d = (JSON.parse(r.data) as { [DENIED]?: Denial })[DENIED];
      if (d && (!opts.source || d.source === opts.source)) rows.push(d);
    }
  const latest = new Map<string, Denial>();
  for (const d of rows) if (!latest.has(d.host) || latest.get(d.host)!.at < d.at) latest.set(d.host, d);
  return [...latest.values()].filter(d => opts.since === undefined || d.at >= opts.since).sort((a, b) => b.at - a.at);
}

function mergedHosts(groups: HostUsage[][]) {
  const rows = new Map<string, HostUsage>();
  for (const host of groups.flat()) {
    const current = rows.get(host.host);
    if (!current) {
      if (rows.size < 256) rows.set(host.host, { ...host });
      continue;
    }
    current.count += host.count;
    current.bytes += host.bytes;
    current.denied += host.denied;
    current.backend ||= host.backend;
    if (host.lastDeniedAt) current.lastDeniedAt = Math.max(current.lastDeniedAt ?? 0, host.lastDeniedAt);
    if (host.error) current.error = host.error;
    if (host.rule) current.rule = host.rule;
  }
  return [...rows.values()];
}

export async function summarize(app: App, runId: string, hosts: HostUsage[]) {
  const previous = await one<{ data: string; seq: number }>(app.db,
    "select e.seq,e.data from egress_runs r join run_events e using(run_id,seq) where r.run_id=?", runId);
  const summary = mergedHosts([previous ? JSON.parse(previous.data).hosts : [], hosts]);
  const text = summary.map(h => h.host + " × " + h.count + (h.denied ? "（拒绝 " + h.denied + "）" : "")).join("、");
  const data = { kind: "egress", text: "出网主机：" + (text || "无"), hosts: summary };
  const at = new Date().toISOString();
  await withinTx(app.db, async () => {
    if (previous) {
      await run(app.db, "update run_events set data=?,at=? where run_id=? and seq=?", JSON.stringify(data), at, runId, previous.seq);
      await run(app.db, "update egress_runs set updated_at=? where run_id=?", at, runId);
    } else {
      const seq = (await addRunEvent(app, runId, "status", data))!;
      await run(app.db, "insert into egress_runs(run_id,seq,updated_at) values(?,?,?)", runId, seq, at);
    }
  });
}

export async function launchRun<T extends Pick<ChildProcess, "once">>(profile: AgentProfile,
  req: AgentLaunchScope & { observationOnly?: boolean; source?: "executor"; desktop?: boolean; context?: ToolContext; mcp?: McpAccess; hostLaunch?: import("../host/hosted.ts").HostLaunch }, start: (account?: SandboxAccount, ownSandbox?: OwnSandbox) => T | Promise<T>) {
  const account = accountOf(profile);
  const app = req.app;
  // Tool-less model calls still use the guarded entry points, which require a token.
  const guarded = app && !req.context && !req.mcp && (account || req.ownSandbox)
    ? (await import("../commands/command-gate.ts")).commandGateDir(app, true) : undefined;
  const launch = async (network?: SandboxNetwork) => {
    const extra = { ...(guarded && { guarded }), ...(network && { network }) };
    const member = account && { ...account, ...extra }, own = req.ownSandbox && { ...req.ownSandbox, ...extra };
    // Executors have their own minimal mounts. The Agent's preflight and real launch use one view.
    if (!req.source && own?.dataView && "load" in own.dataView) {
      req.signal?.throwIfAborted();
      own.dataView = await own.dataView.load();
      req.signal?.throwIfAborted();
    }
    if (!req.source && req.workspace && (member || own)) {
      await verifySandboxLaunch(profile, req, member, own);
      req.signal?.throwIfAborted();
      if (app && req.mcp && !await toolContextForToken(app, req.mcp.token)) throw new Error("本次运行的工具令牌已失效");
    }
    return await start(member, own);
  };
  if (!app || (!req.observationOnly && !req.desktop && !egressRequested(app.config, profile, !!req.ownSandbox))) return launch();
  const support = egressSupport();
  if (!support.ok || req.observationOnly && !support.bwrap) {
    const reason = "出网隔离不可用：" + support.reason;
    if (req.desktop || req.ownSandbox || app.config.agents.accountIsolation === "require") throw new Error(reason);
    if (req.runId) await addRunEvent(app, req.runId, "status", { text: reason });
    return launch();
  }
  const ctx = req.mcp ? await toolContextForToken(app, req.mcp.token)
    : req.context ?? await modelOnlyContext(app, profile.id, req.runId ?? null, account?.userId);
  if (!ctx) throw new Error("本次运行的工具令牌已失效");
  const { inspect } = app.config.security.egress;
  const dir = await mkdtemp("/tmp/omem-net-");
  const socket = join(dir, "proxy");
  let close: (() => unknown) | undefined;
  try {
    const tls = inspect.length ? await (await import("./egress-ca.ts")).inspection(app.home, dir, inspect) : undefined;
    const lifetime = new AbortController();
    const policy = await egressPolicy(ctx, backendHosts(profile), lifetime.signal, req.source);
    const callback = req.mcp && { target: app.baseUrl ?? req.mcp.baseUrl, origin: new URL(req.mcp.baseUrl).origin, token: req.mcp.token };
    if (callback && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(callback.origin)) throw new Error("出网隔离需要本机 HTTP 工具入口");
    const envProxy = { ...profile.env, ...await networkEnvironment(app, profile) };
    if (req.hostLaunch) {
      req.hostLaunch.egress = { socket, dir, home: app.home, inspect, env: envProxy, callback: callback && { origin: callback.origin, token: callback.token } };
      return await launch({ socket, secrets: join(app.home, "secrets"), bundle: tls?.bundle, callbackPort: callback ? Number(new URL(callback.origin).port || 80) : undefined });
    }
    function upstreamProxy(protocol: string) {
      const key = protocol === "https:" ? "HTTPS_PROXY" : "HTTP_PROXY";
      const value = envProxy[key.toLowerCase()] ?? envProxy[key] ?? envProxy.all_proxy ?? envProxy.ALL_PROXY;
      if (!value) return undefined;
      const proxy = new URL(value);
      if (!/^https?:$/.test(proxy.protocol)) throw new Error("上游代理需要 HTTP(S) CONNECT");
      return proxy;
    }
    // A member's desktop browser must retain its local-address guard even if an HTTP rule allows it.
    const guard = req.desktop && ctx.userId !== OWNER ? await import("../../../adapters/remote/bridge/browser-guard.ts") : undefined;
    const source = req.source ?? "agent", member = (await operationWho(ctx)).member;
    const denials = new Map<string, Denial>();
    // The run hears of a refused host at once, not only in the summary written when the proxy closes.
    const onRefused = async (r: HostUsage, refusal: Refusal) => {
      const first = !denials.has(r.host);
      const denial: Denial = { ...refusal, host: r.host, name: nameOf(r.host), at: r.lastDeniedAt ?? Date.now(), member, source };
      denials.set(r.host, denial);
      if (first && ctx.runId) await addRunEvent(app, ctx.runId, "status", { text: `出网代理拒绝了 ${r.host}${refusal.rule ? `（规则「${refusal.rule}」）` : ""}：${refusal.reason}`.slice(0, 600), [DENIED]: denial });
    };
    const proxy = await startProxy(socket, { ...policy, callback, upstreamProxy, inspect: tls?.inspect, onRefused: (a, b) => dbLater(() => onRefused(a, b)),
      observationOnly: req.observationOnly,
      check: dest => guard?.refusedAddress(dest) ? Promise.resolve({ allowed: false, reason: guard.GUARD_REFUSAL }) : policy.check(dest) });
    const item: Live = { runId: ctx.runId, source, hosts: () => [...proxy.usage.values()], denials };
    const live = active.get(app) ?? new Set<Live>();
    active.set(app, live); live.add(item);
    let unsubscribe: (() => void) | undefined;
    const stop = () => dbLater(() => close?.());
    close = async () => {
      if (!live.delete(item)) return;
      unsubscribe?.();
      req.signal?.removeEventListener("abort", stop);
      lifetime.abort();
      proxy.close();
      void rm(dir, { recursive: true, force: true }).catch(() => { });
      if (ctx.runId) try { await summarize(app, ctx.runId, item.hosts()); }
        catch (err) { console.warn("出网汇总写入失败", err); }
    };
    if (req.mcp) {
      if (!await toolContextForToken(app, req.mcp.token)) throw new Error("运行令牌已撤销");
      unsubscribe = onToolTokenRevoked(req.mcp.token, close);
    }
    req.signal?.throwIfAborted();
    req.signal?.addEventListener("abort", stop, { once: true });
    const network = { socket, secrets: join(app.home, "secrets"), bundle: tls?.bundle, callbackPort: callback ? Number(new URL(callback.origin).port || 80) : undefined };
    const child = await launch(network);
    child.once("close", stop);
    child.once("error", stop);
    return child;
  } catch (e) { if (close) await close(); else await rm(dir, { recursive: true, force: true }); throw e; }
}

export async function egressStatus(app: App) {
  const live = [...(active.get(app) ?? [])].slice(-32);
  const recent = (await all<{ run_id: string; data: string; at: string }>(app.db,
    "select r.run_id,e.data,r.updated_at as at from egress_runs r join run_events e using(run_id,seq) order by r.updated_at desc limit 32")).map(r => ({ runId: r.run_id, at: r.at, hosts: JSON.parse(r.data).hosts as HostUsage[] }));
  const groups = new Map<string | null, HostUsage[][]>();
  for (const item of [...live].reverse().map(l => ({ runId: l.runId, hosts: l.hosts() })).concat(recent)) {
    const hosts = groups.get(item.runId) ?? [];
    hosts.push(item.hosts);
    groups.set(item.runId, hosts);
  }
  const pending = await all<{ askId: string; runId: string | null; target: string; at: string }>(app.db, `select id as askId, run_id as runId,
      json_extract(context,'$.command') as target,created_at as at from asks indexed by asks_egress_pending where status='pending'
      and json_type(context,'$.egressFallback') is not null order by created_at desc limit 64`);
  const ids = [...groups.keys(), ...pending.map(p => p.runId)];
  const titles = new Map((await all<{ id: string; title: string }>(app.db,
    "select id,title from runs where id in (select value from json_each(?))", JSON.stringify(ids))).map(r => [r.id, r.title]));
  const runs = [...groups].slice(0, 32).map(([runId, hosts]) => ({ runId, title: titles.get(runId ?? "") ?? null, hosts: mergedHosts(hosts) }));
  return {
    ...app.config.security.egress, support: egressSupport(), peer: "代跑的运行不经这台的代理",
    inspectionAvailable: app.config.security.egress.inspect.length ? commandExists("openssl") : null,
    rootGenerated: existsSync(join(app.home, "secrets", "egress-ca", "root.pem")), runs,
    denied: runs.flatMap(r => r.hosts.filter(h => h.denied).map(h => ({ runId: r.runId, title: r.title, host: h.host, count: h.denied, at: h.lastDeniedAt ?? 0, reason: h.error }))).sort((a, b) => b.at - a.at).slice(0, 64),
    pending: pending.map(p => ({ ...p, title: titles.get(p.runId ?? "") ?? null })),
  };
}
