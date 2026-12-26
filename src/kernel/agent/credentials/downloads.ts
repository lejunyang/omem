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
import { digest } from "../commands/operation-policy.ts";
import { packageCaches } from "../sandbox/package-env.ts";
import { sameCommandIdentity } from "../commands/command-executor.ts";
import { egressPolicy } from "../egress/egress-policy.ts";
import { downloadPath, ownAddresses, privateAddress } from "../egress/egress-proxy.ts";
import { credentialMethods, type CredentialMethod } from "./credential-registry.ts";
import { toolCredentialContext } from "./credential-hooks.ts";
import { usableCredential } from "./credentials.ts";

type Source = NonNullable<CredentialMethod["provides"]["downloads"]>[number];
type Grant = { token: string; method: CredentialMethod; source: Source; lifetime: AbortController };
const grants = new WeakMap<App, Map<string, Grant>>();

async function caller(app: App, token: string) {
  const ctx = await toolContextForToken(app, token);
  if (!ctx?.commandSandbox || !ctx.runId || !sameCommandIdentity(ctx) || actingAs(ctx.runId) ||
      !activeUser(await findUser(app, ctx.userId)) || await isOwner(app, ctx.userId)) return null;
  return ctx;
}

// Also called for a verified alias when reattaching to a sandbox after a restart.
export async function bindDownloads(app: App, token: string) {
  const sources = credentialMethods().flatMap(method => method.provides.downloads?.map(source => ({ method, source })) ?? []);
  if (!sources.length || !await caller(app, token)) return [];
  const map = grants.get(app) ?? new Map<string, Grant>();
  grants.set(app, map);
  const lifetime = new AbortController();
  const bindings = sources.map(({ method, source }) => {
    const path = downloadPath(token, digest([method.kind, source.origin, source.env]));
    map.set(path, { token, method, source, lifetime });
    return { path, env: source.env };
  });
  const off = onToolTokenRevoked(token, () => {
    off();
    lifetime.abort();
    for (const { path } of bindings) map.delete(path);
  });
  return bindings;
}

export async function sandboxPackageEnv(app: App, token: string, base: string): Promise<Record<string, string>> {
  const env: Record<string, string> = { ...packageCaches };
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) {
    for (const binding of await bindDownloads(app, token))
      for (const [key, value] of Object.entries(binding.env)) env[key] = value.replace("{url}", base + binding.path);
  }
  return env;
}

// Preserve the raw spelling sent upstream. Reject ambiguous encodings before calling the protocol filter.
function acceptedPath(raw: string, source: Source) {
  if (typeof raw !== "string" || !raw || raw.length > 2048 || /[^\w.!~@+%/-]/.test(raw) || /%(?!21|2[bB]|40)/.test(raw)) return false;
  const path = decodeURIComponent(raw);
  if (path.replace(/\/$/, "").split("/").some(p => !p || p === "." || p === "..")) return false;
  try { return source.accepts(path) === true; } catch { return false; }
}

// Only selected metadata is buffered. Never rewrite a binary artifact or fetch a URL from an index.
async function rewriteIndex(res: IncomingMessage, source: Source, base: string) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > 8 * 1024 ** 2) throw new Error("下载索引过大");
    chunks.push(chunk);
  }
  const body = source.index!.rewrite(Buffer.concat(chunks).toString("utf8"), relative => {
    if (!acceptedPath(relative, source)) throw new Error("下载路径未获准");
    return base + relative;
  });
  if (typeof body !== "string") throw new Error("下载索引格式错误");
  return Buffer.from(body);
}

export async function downloadRequest(app: App, req: FastifyRequest, reply: FastifyReply) {
  reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");
  const params = req.params as { source: string; ticket: string };
  const prefix = `/api/downloads/${params.source}/${params.ticket}/`;
  const grant = grants.get(app)?.get(prefix);
  if (!grant || req.method !== "GET" || !req.url.startsWith(prefix) ||
      !trustedLocal(req.raw, req.ip, { refuseProxied: true })) return reply.code(403).send();
  const path = req.url.slice(prefix.length);
  const { token, method, lifetime, source } = grant;
  const ctx = await caller(app, token);
  if (!ctx || outsideCommandTurn(ctx) || method.signal.aborted) return reply.code(403).send();
  if (!acceptedPath(path, source)) return reply.code(400).send();
  const current = async () => {
    const live = await caller(app, token);
    return live && !outsideCommandTurn(live) && live.runId === ctx.runId && live.commandTurn === ctx.commandTurn &&
      live.userId === ctx.userId && await usableCredential(app, ctx.userId, method.kind);
  };
  const disconnected = new AbortController();
  reply.raw.once("close", () => disconnected.abort());
  const signal = AbortSignal.any([lifetime.signal, method.signal, disconnected.signal, AbortSignal.timeout(180_000)]);
  const url = new URL(source.origin + "/" + path);
  try {
    const index = source.index?.accepts(decodeURIComponent(path)) === true;
    const { address: ip, family } = await lookup(url.hostname);
    const local = ownAddresses()(ip);
    const policy = await egressPolicy(ctx, new Set(), signal, "executor");
    if (!(await policy.check({ url, method: "GET", tunnel: false, private: local || privateAddress(ip), local, ip })).allowed)
      return reply.code(403).send();
    const login = await current() && await toolCredentialContext(app, ctx.userId, method.kind);
    if (!login) return reply.code(401).send("下载源需要成员自己的登录");
    let authorization: string;
    try {
      authorization = await untilAbort(signal, () => source.authorization({ ...login, signal }));
    } catch { return reply.code(401).send("无法取得成员的下载源授权"); }
    if (!authorization || !await current() || signal.aborted) return reply.code(403).send();
    // Pin the checked peer while retaining the fixed TLS name. No redirects or caller-supplied headers.
    const upstream = https.get(url, { signal, family, lookup: (_, __, done) => done(null, ip, family),
      headers: { authorization } });
    const [res] = await once(upstream, "response") as [IncomingMessage];
    // once() no longer handles request errors after headers. Revocation can interrupt a large zip.
    upstream.on("error", () => res.destroy());
    const status = res.statusCode ?? 502;
    if (status !== 200 || !await current()) {
      res.destroy();
      return reply.code(status >= 400 && status <= 599 ? status : 502).send();
    }
    // Some indexes require the metadata media type. Never render an upstream page in the app's origin.
    const type = res.headers?.["content-type"]?.split(";")[0]?.trim().toLowerCase();
    reply.header("content-disposition", "attachment").header("content-security-policy", "sandbox; default-src 'none'");
    const metadata = type && /^(?:text\/html|application\/(?:[\w.-]+\+)?json)$/.test(type);
    if (metadata && index) {
      const body = await rewriteIndex(res, source, `http://${req.headers.host}${prefix}`);
      if (signal.aborted || !await current()) return reply.code(403).send();
      return reply.type(type).send(body);
    }
    return reply.type(metadata ? type : "application/octet-stream").send(res);
  } catch { return reply.code(502).send("下载源请求失败"); }
}
