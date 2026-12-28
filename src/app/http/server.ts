import { dbTurn, dbTurnAtFirstQuery } from "../../core/db.ts";
import { closedModuleRoute, enabledModules } from "../../kernel/modules/host.ts";
import { contextDeclarations } from "../../kernel/modules/context-registry.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { modulePublicRoutes, routeKey } from "../../kernel/identity/routes.ts";
import { stopNetworkPolicies } from "../../kernel/agent/egress/network-policy.ts";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import fastifyCompress from "@fastify/compress";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { z } from "zod";
import { attachPluginStreams, registerHookRoutes, registerPluginRoutes } from "../../kernel/modules/plugins/http.ts";
import { detachIdeWeb } from "../../adapters/remote/ide/ide-web.ts";
import { attachRemoteUpgrade, closeRemote, registerRemoteRoutes } from "../../adapters/remote/http.ts";
import { attachPreviewUpgrade, registerPreviewRoutes } from "../../kernel/preview/preview-http.ts";
import { startPreviewPort, stopPreviewPort } from "../../kernel/preview/preview-open.ts";
import { registerArtifactRoutes } from "../../kernel/http/artifact-http.ts";
import { registerBrowserBridge } from "../../adapters/remote/bridge/browser-bridge-http.ts";
import { registerTabPlanRoutes } from "../../adapters/remote/browser/browser-tabs-plan.ts";
import { registerBrowserWatchRoutes } from "../../adapters/remote/watch/http.ts";
import { registerAgentAccountRoutes } from "../../kernel/agent/agent-accounts-http.ts";
import { registerLongTaskRoutes } from "../../loops/supervise/long-tasks-http.ts";
import type { App } from "../../core/app.ts";
import { useRelayBase } from "../../kernel/agent/ai/ai-relay-addr.ts";
import { HttpError } from "../../core/util.ts";
import { listenSecure, type SecureListener } from "../../kernel/http/secure.ts";
import { AUTH_LIMITED, AUTH_PUBLIC, bearerToken, registerAuthRoutes, resolveAuth, type RequestAuth } from "../../kernel/identity/http.ts";
import { holdCloudGrants, registerCloudLifecycle } from "../../kernel/agent/backends/cloud-tools.ts";
import { registerRunGitRoutes, RUN_GIT_ROUTE } from "../../kernel/agent/git/run-git-http.ts";
import { cleanStaleRunGit, closeAllRunGit } from "../../kernel/agent/git/run-git.ts";
import { checkBearer } from "../../kernel/identity/login/authenticators.ts";
import { checkRoute } from "../../kernel/identity/routes.ts";
import { registerFederationRoutes } from "../../kernel/peers/federation-http.ts";
import { registerWorkHoursRoutes } from "../../kernel/runs/work-hours-http.ts";
import { registerCodeIndexRoutes } from "../../context/sources/code/code-index-http.ts";
import { closeAcpServing } from "../../kernel/peers/peer-acp.ts";
import { findUser, OWNER, wordingForOthers } from "../../core/users.ts";
import { closeReadProcess } from "../../context/search/read-process.ts";
import { stopSpawner } from "../../kernel/runs/spawner.ts";
import { MAX_INPUT } from "../../kernel/modules/plugins/catalog/formats.ts";
import { mark } from "../../kernel/base/diagnostics/loop-monitor.ts";
import { registerAccountRoutes } from "../../kernel/identity/http/account.ts";
import { registerToolRoutes } from "./tools.ts";
import { registerRulePackRoutes } from "../../context/skills/http/rule-packs.ts";
import { registerSecurityRoutes } from "../../kernel/agent/http/security.ts";
import { registerEventRoutes } from "../../kernel/http/events.ts";
import { registerSpaceRoutes } from "./spaces.ts";
import { registerRepositoryHistory } from "../../loops/coding/http/repositories.ts";
import { registerSourceAttentionRoutes } from "../../context/sources/http/attention.ts";
import { registerDigestJobRoutes } from "../../context/memory/http/digest.ts";
import { registerAgentLoadRoutes } from "../../kernel/agent/http/load.ts";
import { registerAnswerRoutes } from "../../kernel/agent/http/answers.ts";
import { registerSourceReadRoutes } from "../../context/sources/http/read.ts";
import { registerSharedEntryRoutes } from "../../context/sources/http/shared-entries.ts";
import { registerSourceImportRoutes } from "../../context/sources/http/import.ts";
import { registerStoredFileRoutes } from "../../kernel/http/files.ts";
import { registerSearchRoutes } from "./search.ts";
import { registerChatRoutes } from "./chat.ts";
import { registerAgentSpecRoutes, registerAgentCatalogRoutes } from "./agents.ts";
import { registerSkillTakeOverRoutes } from "./skill-takeover.ts";
import { registerSkillShareRoutes } from "../../context/skills/http/share.ts";
import { registerConversationRoutes } from "../../loops/chat/http/conversations.ts";
import { registerItemRoutes } from "./items.ts";
import { registerRunRoutes } from "./runs.ts";
import { relayOnly } from "../../kernel/base/node-mode.ts";
import { registerIdeRelay, registerIdeRoutes } from "./ide.ts";
import { attachPeerStreams } from "../../kernel/peers/http/streams.ts";
import { registerDelegationHistory } from "../../loops/coding/http/delegations.ts";
import { registerAskRoutes } from "./asks.ts";
import { registerNotificationRoutes } from "../../kernel/asks/http/notifications.ts";
import { registerArchiveRuleRoutes, registerArchiveRoutes } from "../../context/sources/http/archive.ts";
import { registerErasureRoutes } from "../../context/erasure/http.ts";
import { registerMaterialFilterRoutes } from "../../context/sources/filter/http.ts";
import { registerMemberMoveRoutes } from "../../context/sources/http/member-moves.ts";
import { registerRuleRoutes } from "./rules.ts";
import { registerHomeRoutes } from "./home.ts";
import { registerSystemRoutes } from "../../kernel/http/system.ts";
import { registerDeviceRoutes, registerPeerRoutes } from "../../kernel/peers/http/routes.ts";
import { registerQualityRoutes } from "./quality.ts";
import { registerSearchProviderRoutes } from "../../context/search/http/providers.ts";
import { registerContextRoutes } from "./context.ts";
import { registerPresetRoutes } from "./presets.ts";
import { presets } from "../presets.ts";
import { registerSettingsRoutes } from "./settings.ts";
import { authOf, who } from "../../kernel/http/request.ts";
import { registerProposalRoutes } from "../../kernel/proposals/http.ts";

// Old route registrars in rules.ts enter the same module boot queue as startServer.
const moduleRouteServers = new WeakSet<FastifyInstance>();
function registerModuleRoutes(server: FastifyInstance, app: App) {
  if (moduleRouteServers.has(server)) return;
  moduleRouteServers.add(server);
  server.after(async () => {
    for (const m of enabledModules()) await m.routes?.register(server, app, who);
  });
}
export { registerModuleRoutes as registerLarkWatchRoutes, registerModuleRoutes as registerRuleOptionsRoutes };

/** GET /api/share/<token>: exactly this, no query, no other path under it. */
const SHARE_ROUTE = /^\/api\/share\/[A-Za-z0-9_-]{43}$/;

const here = dirname(fileURLToPath(import.meta.url));
function webDist() {
  for (const c of [resolve(here, "../../../web/dist"), resolve(here, "../../../../web/dist")]) if (existsSync(join(c, "index.html"))) return c;
  return null;
}

const bearer = bearerToken;
/** Requests that only look something up, and the tools: each call of one that writes takes its turn in agents/tools.ts. */
const NO_TURN = new Set(["/mcp", "/api/tools/:name", "/api/command-gate/tape", "/api/lark/reception/preview", "/api/archive/preview",
  "/api/erasures/preview", "/api/presets/:id/preview", "/api/work-hours/preview"]);
/** `METHOD /path` of every /api route registered so far. */
export const registeredRoutes = new Set<string>();

/** Agents' calls to omem's tools being answered now: a restart lets them finish first (drainToolCalls). */
let toolCallsInFlight = 0;
const TOOL_CALL = /^\/(?:mcp|api\/(?:tools|downloads|command-gate|operation-gate))(?:\/|\?|$)/;
/**
 * Wait (at most `ms`) for the tool calls omem is answering to finish. On a restart the agents that live
 * on (agents/hosted.ts) already hold their new calls; this lets the ones in progress come back to them.
 */
export async function drainToolCalls(ms: number) {
  const until = Date.now() + ms;
  while (toolCallsInFlight > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  return toolCallsInFlight;
}

export async function startServer(app: App, opts: { port?: number; host?: string; quiet?: boolean; secure?: boolean } = {}) {
  const relay = relayOnly(app);
  if (!relay) {
    await (await import("../../loops/improve/command-learning.ts")).cancelPluginChangeAsks(app);
    await registerCloudLifecycle(app);
    await cleanStaleRunGit(app);
  }
  const server = Fastify({ logger: false, bodyLimit: 50 * 1024 * 1024 });
  server.addHook("onRequest", async (req, reply) => {
    // Only the standalone emulator tab needs SharedArrayBuffer. Keep other pages' opener behavior.
    if (req.url.split("?")[0] === "/" && (req.query as { emulator?: string }).emulator === "1") {
      reply.header("Cross-Origin-Opener-Policy", "same-origin").header("Cross-Origin-Embedder-Policy", "require-corp");
    }
    if (!TOOL_CALL.test(req.url)) return;
    toolCallsInFlight++;
    // A response's close: sent in full, or the caller went away.
    reply.raw.once("close", () => { toolCallsInFlight--; });
  });
  let secure: SecureListener | null = null;
  // The preview port (server/preview-open.ts): previews opened by path, beside omem's own port.
  let previewPort: import("node:http").Server | null = null;
  // Each preview's own port (server/preview-direct.ts, `preview.ports`).
  let directPorts: import("../../kernel/preview/preview-direct.ts").DirectPorts | null = null;
  server.addHook("onClose", async () => dbTurn(async () => {
    if (!relay) {
      await holdCloudGrants(app);
      await closeAllRunGit(app, true);
    }
    const s = secure;
    secure = null;
    await s?.close();
    const pv = previewPort;
    previewPort = null;
    await stopPreviewPort(pv);
    const dp = directPorts;
    directPorts = null;
    await dp?.stop();
  }));
  // Every API route, for test/kernel/identity/permissions.test.ts: each must say what it needs (src/kernel/identity/routes.ts).
  server.addHook("onRoute", (r) => {
    if (r.url.startsWith("/api/")) for (const m of [r.method].flat()) registeredRoutes.add(`${m} ${r.url}`);
  });
  // What a request may write goes in a turn of its own (kernel/db/turn.ts), taken at its first query. A GET that writes says so itself.
  server.addHook("onRoute", (r) => {
    if ([r.method].flat().every((m) => m === "GET" || m === "HEAD" || m === "OPTIONS") || NO_TURN.has(r.url)) return;
    const own = r.handler;
    r.handler = function (req, reply) { return dbTurnAtFirstQuery(() => own.call(this, req, reply)); };
  });
  await server.register(fastifyCompress, { encodings: ["gzip"], threshold: 1024, globalDecompression: false });
  if (!relay) server.addHook("onClose", async () => dbTurn(async () => {
    await stopNetworkPolicies(app);
    closeReadProcess(app);
    stopSpawner();
    const { releaseBackgroundSessions } = await import("../../kernel/agent/session/background-sessions.ts");
    await releaseBackgroundSessions(app);
    const { stopSessionCleanup } = await import("../../kernel/agent/session/session-cleanup.ts");
    await stopSessionCleanup(app);
  }));
  await server.register(fastifyMultipart, { limits: { fileSize: MAX_INPUT } });

  server.setErrorHandler(async (error: Error & { statusCode?: number; status?: number }, req, reply) => {
    const status = error instanceof HttpError ? error.status : (error.statusCode ?? 500);
    if (status >= 500) console.error(error);
    // A member reading a refusal: “本人” there is the owner, by name.
    const message = error instanceof HttpError && (req as { userId?: string }).userId !== OWNER ? await wordingForOthers(app, error.message) : error.message;
    reply.status(status).send({ ...(error instanceof HttpError && error.responseFields), error: message });
  });

  // API auth (src/kernel/identity/http.ts): a token, a login session, or this machine (the owner, unless a
  // token is configured). What each route needs is in src/kernel/identity/routes.ts, checked once the body is
  // parsed (some rules find the space in it).
  server.decorateRequest("userId", null);
  server.addHook("onRequest", async (req, reply) => {
    const route = req.routeOptions.url;
    const path = req.url.split("?")[0];
    // A module that is off: its own routes, and its prefix unless core routes share it (kernel/modules/host.ts).
    if (closedModuleRoute(req.method, route, path)) throw new HttpError(404, "模块已关闭");
    mark(`${req.method} ${route ?? req.url.split("?")[0]}`);
    if (route === RUN_GIT_ROUTE) return; // Run credentials only, including Basic; never a login session.
    if (route?.startsWith("/api/hooks/")) return;
    if (modulePublicRoutes.has(routeKey(req)) || modulePublicRoutes.has(`* ${route}`)) return;
    const token = bearer(req);
    if (typeof token === "string" && token.startsWith("oct_") && !(req.headers.authorization?.startsWith("Bearer oct_") &&
      ((req.method === "GET" && route === "/api/tools") || (req.method === "POST" && route === "/api/tools/:name"))))
      throw new HttpError(403, "云端凭据只能用于 GET /api/tools（看工具和参数）和 POST /api/tools/<工具名>（正文是 JSON 参数），请求头 Authorization: Bearer <凭据>");
    if (req.routeOptions.url === "/api/cloud-tools/challenge/:nonce" || req.routeOptions.url === "/api/auth/whoami") return;
    // Tool routes check their own (per-run) token.
    // So does the code change notification (its hook token, sources/code-index-http.ts).
    if (req.routeOptions.url === "/api/credentials/outcome" || req.routeOptions.url === "/api/remote/agent-browser") return; // Authenticated by gateCaller.
    // The API-key relay checks its own per-backend token (core/ai-relay.ts).
    if (req.method === "POST" && req.routeOptions.url === "/api/ai/member-relay/v1/:format") return;
    if (!req.url.startsWith("/api/") || /^\/api\/(tools|downloads|command-gate|operation-gate|code-index\/notify|hooks|ai\/relay)(\/|\?|$)/.test(req.url)) return;
    // A credential omem did not issue: an authenticator plugin checks it first (src/kernel/identity/login/authenticators.ts).
    await checkBearer(app, bearerToken(req));
    // The one read without a token: a share link (core/shares.ts) carries its own, and the route
    // returns only the snapshot that share holds.
    if (req.method === "GET" && SHARE_ROUTE.test(req.url)) return;
    // A run artifact's file: its URL carries its key (a report page's own files come without a cookie).
    if ((req.method === "GET" || req.method === "HEAD") && /^\/api\/artifacts\/[a-z0-9]+\.[\w-]+\//.test(req.url)) return;
    // Logging in has to work before there is anyone; those routes look themselves.
    if (AUTH_PUBLIC.test(req.url)) return;
    const auth = await resolveAuth(app, req);
    if (!auth) return void reply.status(401).send({ error: app.config.auth.enabled ? "请先登录" : "需要访问令牌", login: app.config.auth.enabled });
    const r = req as FastifyRequest & { userId: string; auth: RequestAuth };
    r.userId = auth.userId;
    r.auth = auth;
    const u = await findUser(app, auth.userId);
    if ((u?.status === "pending" || auth.restricted) && !AUTH_LIMITED.test(req.url))
      return void reply.status(403).send({ error: u?.status === "pending" ? "账号还在等 omem 的主人批准" : "请先绑定主要登录方", code: u?.status === "pending" ? "pending" : "restricted" });
  });
  server.addHook("preHandler", async (req) => {
    const r = req as FastifyRequest & { auth?: RequestAuth; userId: string };
    if (!r.auth || !req.url.startsWith("/api/")) return;
    if (!req.routeOptions.url?.startsWith("/api/")) throw new HttpError(404, "not found");
    await checkRoute(app, req, r.userId);
  });
  if (relay) {
    // Keep the endpoints used by pairing, peer status and the local service manager.
    const { nodeId } = await import("../../kernel/peers/peers.ts");
    const { packageVersion } = await import("../../core/version.ts");
    const { isOwner } = await import("../../kernel/identity/permissions.ts");
    server.get("/api/me", async req => ({ id: who(req) }));
    server.get("/api/diag", async () => ({ node: nodeId(app), mode: "relay", version: packageVersion() }));
    server.get("/api/settings", async req => {
      if (!await isOwner(app, who(req))) throw new HttpError(403, "只有本人可以查看中继设置");
      return { home: app.home, mode: "relay", config: { node: app.config.node }, agents: [] };
    });
    await registerIdeRelay(server, app);
    await registerDeviceRoutes(server, app, true);
    await attachPeerStreams(server, app);
  } else {
    await registerApplication(server, app);
  }

  const configured = opts.host ?? app.config.host;
  // "localhost" can resolve to ::1 only; listen on 127.0.0.1 so local clients always reach it.
  const host = configured === "localhost" ? "127.0.0.1" : configured;
  const address = await server.listen({ port: opts.port ?? app.config.port, host });
  const url = new URL(address);
  app.baseUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${url.port}`;
  useRelayBase(app.baseUrl);
  if (!opts.quiet) console.log(`omem 已启动：${app.baseUrl}${relay || webDist() ? "" : "（未找到网页构建产物，仅 API）"}`);
  if (!relay && app.config.preview?.port && app.config.preview.port === Number(url.port)) console.error("[omem] preview.port 和 omem 自己的端口相同，预览端口没有启动");
  else if (!relay && app.config.preview?.port) previewPort = await startPreviewPort(app, host, opts.quiet);
  if (!relay && app.config.preview?.ports) {
    const own = [Number(url.port), app.config.preview.port].filter((p): p is number => !!p);
    directPorts = await (await import("../../kernel/preview/preview-direct.ts")).startPreviewDirect(app, host, own, opts.quiet);
  }
  // HTTPS (HTTP/2) for browsers beside the plain port (src/kernel/http/secure.ts). Not starting it does
  // not stop omem: the plain port is still there.
  const https = app.config.https;
  if (https && (https.selfSigned || (https.cert && https.key)) && opts.secure !== false) {
    try {
      secure = await listenSecure(app, server, host, https, opts.quiet);
      app.secureUrl = `https://${host === "0.0.0.0" ? "127.0.0.1" : host}:${secure.port}`;
    } catch (e) {
      console.error(`[omem] HTTPS 没有启动：${(e as Error).message}`);
    }
  }
  return server;
}

async function registerApplication(server: FastifyInstance, app: App) {
  registerAuthRoutes(server, app, who, authOf);
  registerProposalRoutes(server, app);
  server.get("/api/modules", async () => enabledModules().map(({ id, label, description }) => ({ id, label, description })));
  // Navigation needs only the current feature set, not the owner's saved config or disable reasons.
  server.get("/api/modules/context", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    return { activeContextIds: contextDeclarations().map(({ declaration }) => declaration.id).filter(contextActive) };
  });
  server.post("/api/auth/whoami", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const body = z.object({ probe: z.string().uuid().optional() }).parse(req.body ?? {});
    return (await import("../../kernel/identity/login/cloud-identity.ts")).cloudWhoami(app, bearerToken(req), body.probe);
  });
  registerFederationRoutes(server, app, who);
  registerCodeIndexRoutes(server, app, who);
  registerWorkHoursRoutes(server, app);
  (await import("../../adapters/web-search/routes.ts")).registerWebRoutes(server, app, who);
  registerRunGitRoutes(server, app);
  // Plugin callbacks from outside (plugins/hooks.ts): the secret in the path, no login.
  await registerHookRoutes(server, app);

  registerAccountRoutes(server, app);
  registerToolRoutes(server, app);
  registerRulePackRoutes(server, app);
  registerSecurityRoutes(server, app);
  registerEventRoutes(server, app);
  registerSpaceRoutes(server, app);
  registerRepositoryHistory(server, app);
  registerSourceAttentionRoutes(server, app);
  registerDigestJobRoutes(server, app);
  await registerAgentLoadRoutes(server, app);
  registerAnswerRoutes(server, app);
  registerSourceReadRoutes(server, app);
  registerSharedEntryRoutes(server, app);
  registerSourceImportRoutes(server, app);
  registerStoredFileRoutes(server, app);
  registerSearchRoutes(server, app);
  registerChatRoutes(server, app);
  registerAgentSpecRoutes(server, app);
  registerSkillTakeOverRoutes(server, app);
  registerSkillShareRoutes(server, app);
  registerConversationRoutes(server, app);
  registerItemRoutes(server, app);
  registerRunRoutes(server, app);

  await registerIdeRoutes(server, app);
  // Remote operation (docs/v2/adapters/remote.md): browsers, desktops and Android devices.
  await registerRemoteRoutes(server, app, who);
  attachRemoteUpgrade(app, server.server);
  server.addHook("onClose", async () => dbTurn(async () => closeRemote(app)));
  // Previews of a delegation's workspace (docs/v2/loops/coding/preview.md): routes and the port tunnel.
  await registerPreviewRoutes(server, app, who);
  attachPreviewUpgrade(app, server.server);
  registerArtifactRoutes(server, app, who);
  registerBrowserBridge(server, app, who);
  registerBrowserWatchRoutes(server, app, who);
  registerTabPlanRoutes(server, app, who);
  // Each person's own AI accounts (docs/v2/kernel/agent-accounts.md).
  registerAgentAccountRoutes(server, app, who);
  // What waits across modules, members' routine and assistant, parents, noise (items/work-http.ts); the work page
  // and a line's page are the lines module's (src/context/items/lines/module.ts).
  (await import("../../context/items/work/work-http.ts")).registerWorkCoreRoutes(server, app, who);
  // 「关注」(channels/listen-http.ts): 连接 → 飞书会话.
  (await import("../../loops/intake/listen-http.ts")).registerListenRoutes(server, app, who);
  (await import("../../loops/situations/http.ts")).registerSituationRoutes(server, app, who);
  // 预查库 and 快速通道 (rules/probes-http.ts, docs/v2/loops/first-look.md).
  (await import("../../loops/rules/probes/probes-http.ts")).registerProbeRoutes(server, app, who);
  // Metrics (src/data/): an item's numbers, omem's own use.
  (await import("../../context/metrics/http.ts")).registerMetricRoutes(server, app, who);
  registerLongTaskRoutes(server, app, who);
  attachPluginStreams(app, server.server);
  await attachPeerStreams(server, app);
  // serve-web outlives omem (ide-process.ts): windows open on it reconnect after a restart. `omem service stop` stops it.
  server.addHook("onClose", async () => detachIdeWeb());
  server.addHook("onClose", async () => closeAcpServing());

  registerDelegationHistory(server, app);
  registerAskRoutes(server, app);
  registerNotificationRoutes(server, app);
  registerArchiveRuleRoutes(server, app);
  registerArchiveRoutes(server, app);
  registerMemberMoveRoutes(server, app);
  registerErasureRoutes(server, app);
  registerMaterialFilterRoutes(server, app);
  registerRuleRoutes(server, app);
  registerHomeRoutes(server, app);
  registerAgentCatalogRoutes(server, app);
  registerSystemRoutes(server, app);
  await registerPeerRoutes(server, app);
  registerQualityRoutes(server, app);
  registerSearchProviderRoutes(server, app);
  await registerSettingsRoutes(server, app);
  registerContextRoutes(server, app);
  registerPresetRoutes(server, app);

  // ---------------------------------------------------------------- plugins
  registerPluginRoutes(server, app, who, id => presets.some(p => p.id === id));

  // -------------------------------------------------------------------- web
  const dist = webDist();
  if (dist) {
    // Built assets carry a content hash in their name and never change; index.html must be
    // revalidated so a new build is picked up. Matters most through `omem peer open`, where
    // every revalidation crosses the network.
    await server.register(fastifyStatic, {
      root: dist,
      prefix: "/",
      cacheControl: false,
      setHeaders: (res, path) => res.setHeader("cache-control", /[\\/]assets[\\/]/.test(path) ? "public, max-age=31536000, immutable" : "no-cache"),
    });
    server.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.status(404).send({ error: "not found" });
      return reply.sendFile("index.html");
    });
  }

  registerModuleRoutes(server, app);
}
