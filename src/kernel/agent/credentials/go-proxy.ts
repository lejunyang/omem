import { lookup } from "node:dns/promises";
import { once } from "node:events";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { App } from "../../../core/app.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { untilAbort } from "../../../core/util.ts";
import { trustedLocal } from "../../http/origin.ts";
import { isOwner } from "../../identity/permissions.ts";
import { actingAs } from "../../identity/run-subjects.ts";
import { onToolTokenRevoked, outsideCommandTurn, toolContextForToken } from "../../tools/tokens.ts";
import { sameCommandIdentity } from "../commands/command-executor.ts";
import { egressPolicy } from "../egress/egress-policy.ts";
import { goModulePath, ownAddresses, privateAddress } from "../egress/egress-proxy.ts";
import { credentialMethods, type CredentialMethod } from "./credential-registry.ts";
import { toolCredentialContext, usableCredential } from "./credentials.ts";

type Grant = { token: string; method: CredentialMethod; lifetime: AbortController };
const grants = new WeakMap<App, Map<string, Grant>>();

function caller(app: App, token: string) {
  const ctx = toolContextForToken(app, token);
  if (!ctx?.commandSandbox || !ctx.runId || !sameCommandIdentity(ctx) || actingAs(ctx.runId) ||
      !activeUser(findUser(app, ctx.userId)) || isOwner(app, ctx.userId)) return null;
  return ctx;
}

// Also called for a verified alias when reattaching to a sandbox after a restart.
export function bindGoProxy(app: App, token: string) {
  const method = credentialMethods().find(m => m.memberGoProxy);
  if (!method || !caller(app, token)) return;
  const path = goModulePath(token);
  const map = grants.get(app) ?? new Map<string, Grant>();
  grants.set(app, map);
  const lifetime = new AbortController();
  map.set(path, { token, method, lifetime });
  const off = onToolTokenRevoked(token, () => { off(); lifetime.abort(); map.delete(path); });
  return { path, proxy: method.memberGoProxy! };
}

export function sandboxGoEnv(app: App, token: string, base: string): Record<string, string> {
  // The Git executor already sees the same private /tmp. Never bind a cache chosen by a command.
  const env = { GOMODCACHE: "/tmp/go-mod", GOCACHE: "/tmp/go-build" };
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) return env;
  const grant = bindGoProxy(app, token);
  if (!grant) return env;
  const { path, proxy } = grant;
  // A comma keeps authentication and policy failures terminal. No public mirror sees private names.
  // A custom checksum URL bypasses the proxy. Keep public checks on Go's signed database.
  return { ...env, GOPROXY: base + path + ",direct", GOPRIVATE: proxy.noProxy, GONOPROXY: proxy.noProxy,
    GOSUMDB: "sum.golang.org", GONOSUMDB: proxy.noSumDB, GOAUTH: "netrc" };
}

// Accept the module protocol only, including escaped uppercase letters and Go's checksum database.
function modulePath(raw: string) {
  if (raw.length > 2048 || /%(?!21|2[bB])/.test(raw)) return false;
  const path = decodeURIComponent(raw);
  if (path.split("/").some(p => !p || p === "." || p === "..")) return false;
  return /^[\w.!~/-]+\/(?:@latest|@v\/(?:list|[\w.!+~-]+\.(?:info|mod|zip)))$/.test(path) ||
    /^sumdb\/[\w.-]+\/(?:supported|lookup\/[\w.!~/-]+@[\w.!+~-]+|tile\/[\w./-]+)$/.test(path);
}

export async function goModuleRequest(app: App, req: FastifyRequest, reply: FastifyReply) {
  reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");
  const prefix = "/api/go-modules/" + (req.params as { ticket: string }).ticket + "/";
  const grant = grants.get(app)?.get(prefix);
  if (!grant || req.method !== "GET" || !req.url.startsWith(prefix) ||
      !trustedLocal(req.raw, req.ip, { refuseProxied: true })) return reply.code(403).send();
  const path = req.url.slice(prefix.length);
  if (!modulePath(path)) return reply.code(400).send();
  const { token, method, lifetime } = grant;
  const ctx = caller(app, token);
  if (!ctx || outsideCommandTurn(ctx) || method.signal.aborted) return reply.code(403).send();
  const current = () => {
    const live = caller(app, token);
    return live && !outsideCommandTurn(live) && live.runId === ctx.runId && live.commandTurn === ctx.commandTurn &&
      live.userId === ctx.userId && usableCredential(app, ctx.userId, method.kind);
  };
  const disconnected = new AbortController();
  reply.raw.once("close", () => disconnected.abort());
  const signal = AbortSignal.any([lifetime.signal, method.signal, disconnected.signal, AbortSignal.timeout(180_000)]);
  const proxy = method.memberGoProxy!;
  const url = new URL(proxy.origin + "/" + path);
  try {
    const { address: ip, family } = await lookup(url.hostname);
    const local = ownAddresses()(ip);
    const policy = egressPolicy(ctx, new Set(), signal, "executor");
    if (!(await policy.check({ url, method: "GET", tunnel: false, private: local || privateAddress(ip), local, ip })).allowed)
      return reply.code(403).send();
    const login = current() && toolCredentialContext(app, ctx.userId, method.kind);
    if (!login) return reply.code(401).send("Go 模块代理需要成员自己的登录");
    let authorization: string;
    try {
      authorization = await untilAbort(signal, () => proxy.authorization({ ...login, signal }));
    } catch { return reply.code(401).send("无法取得成员的 Go 模块代理授权"); }
    if (!authorization || !current() || signal.aborted) return reply.code(403).send();
    // Pin the checked peer while retaining the fixed TLS name. No redirects or caller-supplied headers.
    const upstream = https.get(url, { signal, family, lookup: (_, __, done) => done(null, ip, family),
      headers: { authorization } });
    const [res] = await once(upstream, "response") as [IncomingMessage];
    // once() no longer handles request errors after headers. Revocation can interrupt a large zip.
    upstream.on("error", () => res.destroy());
    const status = res.statusCode ?? 502;
    if (status !== 200 || !current()) {
      res.destroy();
      return reply.code(status >= 400 && status <= 599 ? status : 502).send();
    }
    return reply.type("application/octet-stream").send(res);
  } catch { return reply.code(502).send("Go 模块代理请求失败"); }
}
