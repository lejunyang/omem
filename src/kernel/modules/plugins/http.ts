import { loanOptions, validateLoanPolicy } from "./loans/settings.ts";
import { loanPolicy, loanPreview } from "./loans/schema.ts";
import { decideLoan } from "./loans/policy.ts";
import { dbEvent } from "../../../core/db.ts";
import { seqMap } from "../../../core/seq.ts";
import { telemetryGrant } from "./telemetry/telemetry-schema.ts";
import { loadConfig } from "../../../core/config.ts";
import { forgetFilters } from "../../identity/capture/filters.ts";
import { audit } from "../../identity/permissions.ts";
import { describeTelemetry } from "./telemetry/telemetry.ts";
import { createReadStream, existsSync, statSync } from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import { connect, type Socket } from "node:net";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { accessibleSpaces, OWNER, userForToken } from "../../../core/users.ts";
import { HttpError, webBase } from "../../../core/util.ts";
import { sameOrigin, trustedLocal } from "../../http/origin.ts";
import { cookies, SESSION_COOKIE, sessionFor } from "../../identity/login/sessions.ts";
import { callTool } from "../../../agents/tools.ts";
import { createSession, listSessions, sendMessage, sessionView, submitBlock } from "./catalog/blocks.ts";
import { codeRuns, describePlugin, findPlugin, getPlugin, listPlugins, pluginWebDir, reloadLinked, reloadPlugin, retirePlugin, setPluginEnabled, setPluginIcon, trustPlugin, untrustPlugin } from "./registry.ts";
import { BuildNeeded, installedDirectory, installInfo, installPlugin, removeInstalled } from "./install.ts";
import { unlinkPlugin } from "./catalog/links.ts";
import { loadSlot, slotsAt } from "./catalog/slots.ts";
import { packChoices, packPlugin, packSchema } from "./pack.ts";
import type { PresetLookup } from "./scenario-metadata.ts";
import { setTrust } from "./trust.ts";
import { ensureService, serviceStatus, stopService, streamUse } from "./services/services.ts";
import { publicSettings, savePluginConfig, savePluginSettings, settingsFields } from "./settings.ts";
import { pluginStore } from "./store.ts";
import { createHookSecret, describeHooks, pluginHook, revokeHookSecret } from "./hooks/hooks.ts";
import { recentHookDeliveries } from "./hooks/hook-inbox.ts";
import { hookKeyHeader, hookPath } from "./hooks/hook-request.ts";
import { liveConnect, PLUGIN_INSTRUCTIONS_MAX, realtimeSecret, voiceStatus } from "../../base/media/voice.ts";
export { registerHookRoutes } from "./hooks/hook-http.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".ico": "image/x-icon",
};

/** The plugin API (docs/v2/plugins.md). Pages reach it only through the shell, which forwards these paths. */
export function registerPluginRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string, presetExists?: PresetLookup) {
  const parse = <T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> => {
    const r = schema.safeParse(value ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    return r.data;
  };
  const plugin = (req: FastifyRequest) => getPlugin((req.params as { id: string }).id);

  const pluginView = async (p: Awaited<ReturnType<typeof describePlugin>>, req: FastifyRequest) => {
    if (who(req) === OWNER) return p;
    const { id, name, description, icon, iconChosen, source, slots, agents, skills, page, enabled, version, settings, tools, channels, voice } = p;
    // 别人也该看得到这个插件会收到什么；授权的空间只留他自己读得到的。
    const mine = await accessibleSpaces(app, who(req));
    const telemetry = p.telemetry && { ...p.telemetry, grant: { ...p.telemetry.grant, spaces: p.telemetry.grant.spaces.filter(s => !mine || mine.includes(s)) } };
    const { tools: permissionTools, writes, hostTools, providers, platforms, agentLogin, uses, notify } = p.permissions;
    return {
      id, name, description, icon, iconChosen, source, slots, agents, skills, page, enabled, version, settings, tools, voice, telemetry,
      channels: channels.map(({ id, label, running }) => ({ id, label, running })),
      spaces: [], flows: [], rules: [], mcp: [], answers: [], outlines: [], services: [], streams: [], hooks: [], connectors: [],
      permissions: { tools: permissionTools, writes, hostTools, providers, platforms, agentLogin, uses, notify, services: [], space: null },
    };
  };
  server.get("/api/plugins", async req => seqMap(listPlugins(), async p => pluginView(await describePlugin(p), req)));
  // Slots (slots.ts): which plugin blocks a page of omem's shows, then each block's content on its own,
  // so one that fails or is slow affects only itself. The item must be readable (404 otherwise).
  const slotQuery = z.object({ at: z.string(), item: z.string().max(80).optional(), stage: z.string().max(80).optional(), object: z.string().max(200).optional() });
  server.get("/api/slots", async (req) => slotsAt(app, who(req), parse(slotQuery, req.query)));
  server.get("/api/slots/:plugin/:block", async (req) => {
    const p = req.params as { plugin: string; block: string };
    return loadSlot(app, who(req), { ...parse(slotQuery, req.query), plugin: p.plugin, block: p.block });
  });
  server.get("/api/plugins/:id/loans", async req => loanOptions(app, plugin(req)));
  server.put("/api/plugins/:id/loans", async req => {
    const p = plugin(req), id = p.manifest.id, policy = parse(loanPolicy, req.body);
    await validateLoanPolicy(app, p, policy);
    await savePluginConfig(app, { loans: { ...app.config.plugins.loans, [id]: policy } });
    await audit(app, who(req), "plugins.loans", id, { fallback: policy.fallback, rules: policy.rules.length, groups: policy.groups.length });
    return { policy };
  });
  server.post("/api/plugins/:id/loans/preview", async req => {
    const p = plugin(req), b = parse(loanPreview, req.body);
    await validateLoanPolicy(app, p, b.policy);
    return decideLoan(app, b.policy, p.manifest.loanCapabilities, b, { target: b.target, texts: [b.text], requires: b.requires });
  });
  server.get("/api/plugins/pack", async () => packChoices(app));
  server.post("/api/plugins/pack", async (req) => packPlugin(app, parse(packSchema, req.body), presetExists));
  // CLI pulls save revocations on disk; the running service must apply them before the command returns.
  server.post("/api/plugins/telemetry/reload", async () => {
    app.config.plugins.telemetry = loadConfig(app.home).plugins.telemetry;
    return { ok: true };
  });
  server.put("/api/plugins/:id/telemetry", async req => {
    const p = plugin(req), id = p.manifest.id;
    const declared = p.manifest.permissions.telemetry;
    if (!declared) throw new HttpError(400, "插件没有声明上报能力");
    const { confirmContent, ...grant } = parse(telemetryGrant.extend({ confirmContent: z.boolean().optional() }), req.body);
    const before = app.config.plugins.telemetry[id];
    if (grant.level === "content" && (before?.level !== "content" || (!before.enabled && grant.enabled) || grant.content.some(c => !before.content.includes(c))) && confirmContent !== true)
      throw new HttpError(400, `请确认内容上报：类别 ${grant.content.join("、") || declared.content.join("、")}；接收地址 ${(await describeTelemetry(app, p.manifest))!.declared.sendsTo.join("、") || "插件未声明"}。这些内容可能包含提示词、模型输出、思考、工具参数与结果或消息正文。确认后带 confirmContent: true。`);
    await savePluginConfig(app, { telemetry: { ...app.config.plugins.telemetry, [id]: grant } });
    await audit(app, who(req), "plugins.telemetry", id, { before, after: grant });
    return describeTelemetry(app, p.manifest);
  });
  server.get("/api/plugins/:id", async (req) => pluginView(await describePlugin(plugin(req)), req));
  // A callback's secret (hooks.ts): made and shown once, or revoked, by the owner on the plugin's page.
  const hookOf = (req: FastifyRequest) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能管理回调");
    const p = plugin(req), name = (req.params as { name: string }).name;
    const hook = pluginHook(p.manifest.id, name);
    if (!hook) throw new HttpError(404, `插件 ${p.manifest.id} 没有回调 ${name}`);
    return hook;
  };
  server.post("/api/plugins/:id/hooks/:name/secret", async (req) => {
    const h = hookOf(req), secret = await createHookSecret(app, h.plugin, h.name);
    const headerPath = hookPath(h.plugin, h.name), base = webBase(app);
    // url / legacyUrl: absolute at `webUrl` when one is configured (null: the page uses where it was opened from).
    return { secret, path: `${headerPath}/${secret}`, headerPath, secretHeader: hookKeyHeader(h),
      url: base ? `${base}${headerPath}` : null, legacyUrl: base ? `${base}${headerPath}/${secret}` : null };
  });
  server.delete("/api/plugins/:id/hooks/:name/secret", async (req) => {
    const h = hookOf(req);
    return { revoked: await revokeHookSecret(app, h.plugin, h.name) };
  });
  /** The last request this callback refused before it became a delivery (hooks.ts noteHookRefused); null: none since the service started. */
  server.get("/api/plugins/:id/hooks/:name/refused", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能查看回调投递");
    const p = plugin(req), name = (req.params as { name: string }).name;
    return { lastRefused: (await describeHooks(app, p.manifest.id)).find((h) => h.name === name)?.lastRefused ?? null };
  });
  server.get("/api/plugins/:id/hooks/:name/deliveries", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能查看回调投递");
    const p = plugin(req), name = (req.params as { name: string }).name;
    return recentHookDeliveries(app, p.manifest.id, name);
  });
  server.get("/api/plugins/:id/sessions", async (req) => listSessions(app, plugin(req).manifest.id, who(req)));
  server.post("/api/plugins/:id/sessions", async (req) => {
    const p = plugin(req);
    const b = parse(z.object({ agent: z.string().optional(), title: z.string().max(80).optional() }), req.body);
    const spec = b.agent ? p.specs.find((s) => s.name === b.agent) : p.specs[0];
    if (!spec) throw new HttpError(400, b.agent ? `插件 ${p.manifest.id} 没有档案 ${b.agent}` : `插件 ${p.manifest.id} 没有可对话的档案`);
    return createSession(app, { plugin: p.manifest.id, agent: spec.name, spaceId: spec.space ?? p.manifest.space?.id ?? "personal", userId: who(req), title: b.title });
  });
  server.get("/api/plugins/:id/sessions/:cid", async (req) => {
    const p = plugin(req);
    return sessionView(app, p.env, (req.params as { cid: string }).cid, who(req));
  });
  server.post("/api/plugins/:id/sessions/:cid/messages", async (req) => {
    const b = parse(z.object({ text: z.string().min(1).max(20_000) }), req.body);
    return sendMessage(app, { plugin: plugin(req).manifest.id, conversationId: (req.params as { cid: string }).cid, userId: who(req), text: b.text });
  });
  server.post("/api/plugins/:id/blocks/:bid/submit", async (req) => {
    const p = plugin(req);
    const b = parse(z.object({ answers: z.record(z.string(), z.unknown()) }), req.body);
    return submitBlock(app, p.env, { blockId: (req.params as { bid: string }).bid, userId: who(req), answers: b.answers });
  });
  server.get("/api/plugins/:id/settings", async (req) => {
    const p = plugin(req);
    return { fields: await settingsFields(app, p.manifest.settings, who(req)), values: publicSettings(p.manifest.settings, await p.env.settings(app, who(req))) };
  });
  server.put("/api/plugins/:id/settings", async (req) => {
    const p = plugin(req);
    const values = await savePluginSettings(app, p.manifest.id, p.manifest.settings, who(req), p.manifest.space?.id ?? "personal", parse(z.record(z.string(), z.unknown()), req.body), p.manifest);
    await app.emit({ type: "plugin", plugin: p.manifest.id, conversationId: "", settings: true });
    return { fields: await settingsFields(app, p.manifest.settings, who(req)), values: publicSettings(p.manifest.settings, values) };
  });
  server.get("/api/plugins/:id/data/:collection", async (req) => {
    const p = plugin(req);
    const o = parse(z.object({ key: z.string().optional(), limit: z.coerce.number().int().min(1).max(1000).optional() }), req.query);
    const store = pluginStore(app, p.manifest.id, who(req), p.manifest.space?.id ?? "personal");
    const collection = (req.params as { collection: string }).collection;
    return o.key ? { data: await store.get(collection, o.key) } : { records: await store.list(collection, { limit: o.limit ?? 100 }) };
  });
  // The page calls the plugin's own tools marked `page`, as the owner; never host tools or another plugin's.
  server.post("/api/plugins/:id/call/:tool", async (req) => {
    const p = plugin(req);
    const name = (req.params as { tool: string }).tool;
    if (!p.tools.some((t) => t.name === name && t.page)) throw new HttpError(403, `插件页面不能调用 ${name}`);
    const userId = who(req);
    const r = await callTool({ app, runId: null, spaceId: p.manifest.space?.id ?? "personal", spaces: null, tools: new Set([name]), actor: "user", userId, plugin: p.manifest.id }, name, req.body ?? {});
    if (r.isError) throw new HttpError(400, r.text);
    return { text: r.text };
  });

  // Voice (core/voice.ts): the shell, not the page, holds the microphone and the connection; these give
  // it the session for this plugin's instructions, without omem's tools. The shell does not forward
  // `voice/…` for the page (Plugin.vue), so a client secret never reaches the page.
  const voicePlugin = (req: FastifyRequest) => {
    const p = plugin(req);
    if (!p.enabled || !p.manifest.voice) throw new HttpError(403, `插件 ${p.manifest.id} 没有声明语音（清单 voice: true）`);
    return p;
  };
  const instructions = z.string().trim().min(1).max(PLUGIN_INSTRUCTIONS_MAX);
  server.get("/api/plugins/:id/voice", async (req) => {
    const p = plugin(req);
    if (!p.manifest.voice) return { allowed: false, ready: false, detail: "这个插件没有声明语音", api: null, model: null };
    return { allowed: true, ...await voiceStatus(app) };
  });
  server.post("/api/plugins/:id/voice/realtime/secret", async (req) => {
    const p = voicePlugin(req);
    const b = parse(z.object({ instructions }), req.body);
    return realtimeSecret(app, { kind: "plugin", plugin: p.manifest.id, instructions: b.instructions });
  });
  server.post("/api/plugins/:id/voice/live/sdp", async (req) => {
    const p = voicePlugin(req);
    const b = parse(z.object({ instructions, sdp: z.string().min(10).max(100_000) }), req.body);
    return liveConnect(app, { kind: "plugin", plugin: p.manifest.id, instructions: b.instructions }, b.sdp);
  });

  // Trust: a data-directory plugin's code runs only after the owner confirms it (trust.ts).
  server.put("/api/plugins/:id/icon", async (req) => pluginView(await setPluginIcon(app, plugin(req).manifest.id, String((req.body as { icon?: unknown })?.icon ?? "")), req));
  // isolated (default): its own process, only its directory; inprocess: inside omem, with omem's rights.
  server.post("/api/plugins/:id/trust", async (req) => {
    const b = req.body as { mode?: string; permanent?: unknown } | undefined;
    return trustPlugin(app, plugin(req).manifest.id, b?.mode === "inprocess" ? "inprocess" : "isolated", typeof b?.permanent === "boolean" ? b.permanent : undefined);
  });
  // Turned off: its code unloads, its agents, page and nav entry go away; on again loads it.
  server.put("/api/plugins/:id/enabled", async (req) => setPluginEnabled(app, plugin(req).manifest.id, !!(req.body as { on?: unknown })?.on));
  // Someone else's plugin (install.ts): an npm package or a GitHub tag; its code waits for trust.
  // From source: the first call answers `{ build: plan }` and runs nothing; the page shows the commands and,
  // once the owner confirms, calls again with `build: plan.key`.
  const install = async (source: string, build: unknown) => {
    try {
      const r = await installPlugin(app, source, { build: typeof build === "string" ? build : undefined, presetExists });
      return { ...r, plugin: await reloadPlugin(app, r.id) };
    } catch (e) {
      if (e instanceof BuildNeeded) return { build: e.plan };
      throw e;
    }
  };
  server.post("/api/plugins/install", async (req) => {
    const b = (req.body ?? {}) as { source?: unknown; build?: unknown };
    return install(String(b.source ?? ""), b.build);
  });
  server.post("/api/plugins/:id/update", async (req) => {
    const p = plugin(req);
    const info = installInfo(p.dir);
    if (!info) throw new HttpError(400, `插件 ${p.manifest.id} 不是装进来的，没有来源可以更新`);
    // Same source without a version: the newest npm release; a GitHub source needs the new tag.
    const given = String((req.body as { source?: unknown })?.source ?? "").trim();
    const source = given || (info.source.startsWith("npm:") ? info.source.replace(/^(npm:(?:@[^/]+\/)?[^@]+)@.*$/, "$1") : info.source);
    return install(source, (req.body as { build?: unknown } | undefined)?.build);
  });
  server.delete("/api/plugins/:id", async (req) => {
    const p = plugin(req), id = p.manifest.id;
    if (p.source === "data" && !p.linked) installedDirectory(app, id);
    await retirePlugin(app, id);
    // 先停代码，再清理采集规则。设置未能保存时，原文件和信任记录还在，可以恢复插件并重试。
    const before = app.config.materials;
    try { await forgetFilters(app, id); }
    catch (error) {
      app.config.materials = before;
      if (p.linked) await reloadLinked(app, id);
      else await reloadPlugin(app, id);
      throw error;
    }
    if (p.linked) {
      await unlinkPlugin(app, id);
      return { ok: true, unlinked: true };
    }
    await removeInstalled(app, id);
    setTrust(app, id, null);
    return { ok: true };
  });
  server.delete("/api/plugins/:id/trust", async (req) => untrustPlugin(app, plugin(req).manifest.id));

  // Services: the page (or the settings) may start and stop the plugin's own ones.
  const service = (req: FastifyRequest) => {
    const p = plugin(req);
    const name = (req.params as { name: string }).name;
    const spec = p.manifest.services.find((s) => s.name === name);
    if (!spec) throw new HttpError(404, `插件 ${p.manifest.id} 没有服务 ${name}`);
    if (!codeRuns(p)) throw new HttpError(403, `插件 ${p.manifest.id} 的代码还没有被信任：在设置 → 插件里确认`);
    return { p, spec };
  };
  server.get("/api/plugins/:id/services", async (req) => {
    const p = plugin(req);
    return serviceStatus(p.manifest.id, p.manifest.services);
  });
  server.post("/api/plugins/:id/services/:name/start", async (req) => {
    const { p, spec } = service(req);
    await ensureService(app, { id: p.manifest.id, dir: p.dir }, spec);
    return serviceStatus(p.manifest.id, [spec])[0];
  });
  server.post("/api/plugins/:id/services/:name/stop", async (req) => {
    const { p, spec } = service(req);
    stopService(p.manifest.id, spec.name);
    return serviceStatus(p.manifest.id, [spec])[0];
  });

  // The page's helper for plugins whose page is plain HTML (data directory): the SDK as one module.
  server.get("/plugins/_sdk/omem.js", async (_req, reply) => {
    const file = join(webDistRoot(), "plugins", "_sdk", "omem.js");
    if (!existsSync(file)) return reply.status(404).send("SDK 还没有构建（pnpm run build）");
    reply.header("access-control-allow-origin", "*").header("cache-control", "no-cache").type(TYPES[".js"]);
    return reply.send(createReadStream(file));
  });

  // Built pages. They run in a sandboxed iframe (an opaque origin), where module scripts are
  // fetched in CORS mode: these public build files say anyone may load them.
  server.get("/plugins/:id/*", async (req, reply) => {
    const { id, "*": rest } = req.params as { id: string; "*": string };
    const p = /^[a-z][a-z0-9]{1,23}$/.test(id) ? findPlugin(id) : null;
    const dir = p ? pluginWebDir(p) : null;
    if (!dir) return reply.status(404).send("插件页面不存在或还没有构建（pnpm run build）");
    const rel = normalize(rest || "index.html");
    const file = join(dir, rel);
    if (rel.startsWith("..") || !file.startsWith(dir + sep) || !existsSync(file) || !statSync(file).isFile()) return reply.status(404).send("not found");
    reply.header("access-control-allow-origin", "*");
    reply.header("cache-control", /(^|[\\/])assets[\\/]/.test(rel) ? "public, max-age=31536000, immutable" : "no-cache");
    reply.type(TYPES[extname(file).toLowerCase()] ?? "application/octet-stream");
    return reply.send(createReadStream(file));
  });
  server.get("/plugins/:id", async (req, reply) => reply.redirect(`/plugins/${(req.params as { id: string }).id}/`));
}

const here = dirname(fileURLToPath(import.meta.url));
function webDistRoot() {
  for (const c of [resolve(here, "../../../../web/dist"), resolve(here, "../../../../../web/dist")]) if (existsSync(c)) return c;
  return resolve(here, "../../../../web/dist");
}

/**
 * The owner only: the token (the shell adds it as a query, like the event stream; another omem
 * forwarding sends it as a header), or this machine while omem trusts loopback (no token configured).
 */
async function streamAllowed(app: App, req: IncomingMessage) {
  const url = new URL(req.url ?? "/", "http://x");
  const auth = req.headers.authorization;
  const token = auth?.startsWith("Bearer ") ? auth.slice(7) : url.searchParams.get("token");
  if (token) return await userForToken(app, token, req.socket) === OWNER;
  // The owner logged in from another machine (src/auth); another site's WebSocket gives itself away by its Origin.
  const session = await sessionFor(app, cookies(req)[SESSION_COOKIE]);
  if (session) return session.userId === OWNER && !session.restricted && sameOrigin(req);
  const ip = req.socket.remoteAddress ?? "";
  return !app.config.token && trustedLocal(req, ip, { refuseProxied: app.config.auth.enabled });
}

const STREAM = /^\/api\/plugins\/([a-z][a-z0-9]{1,23})\/streams\/([a-z][a-z0-9-]{0,23})(\?.*)?$/;

/**
 * Streams (docs/v2/plugins.md): a WebSocket upgrade under /api/plugins/<id>/streams/<name> goes to
 * the plugin's service, started if needed, after the owner check; the service gets its token instead
 * of the owner's. The connection is passed through as it is, frames and all.
 */
export function attachPluginStreams(app: App, server: Server) {
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => dbEvent(async () => {
    const m = STREAM.exec(req.url ?? "");
    if (!m) return;
    const refuse = (status: string) => void socket.end(`HTTP/1.1 ${status}\r\n\r\n`);
    if (!await streamAllowed(app, req)) return refuse("401 Unauthorized");
    const p = findPlugin(m[1]);
    const stream = p?.manifest.streams.find((s) => s.name === m[2]);
    const spec = stream && p?.manifest.services.find((s) => s.name === stream.service);
    if (!p || !stream || !spec) return refuse("404 Not Found");
    if (!codeRuns(p)) return refuse("403 Forbidden");
    ensureService(app, { id: p.manifest.id, dir: p.dir }, spec).then(
      ({ port, token }) => {
        const upstream = connect(port, "127.0.0.1", () => {
          const headers: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && k !== "cookie" && k !== "authorization") headers[k] = v;
          headers.host = `127.0.0.1:${port}`;
          headers.authorization = `Bearer ${token}`;
          const lines = Object.entries(headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}: ${x}`) : [`${k}: ${v}`]));
          upstream.write(`GET ${stream.path} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
          if (head.length) upstream.write(head);
          upstream.pipe(socket);
          socket.pipe(upstream);
          streamUse(p.manifest.id, spec.name, 1);
        });
        let ended = false;
        // Either side gone ends both: a half-open socket would keep the service from being idle.
        const close = () => {
          if (!ended) {
            ended = true;
            streamUse(p.manifest.id, spec.name, -1);
          }
          upstream.destroy();
          socket.destroy();
        };
        for (const s of [upstream, socket]) s.on("error", close).on("close", close).on("end", close);
      },
      () => refuse("503 Service Unavailable"),
    );
  }));
}
