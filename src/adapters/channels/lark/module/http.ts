import { seqMap } from "../../../../core/seq.ts";
import { dbTurn, dbRead } from "../../../../kernel/db/turn.ts";
import { larkConfig } from "./config.ts";
import type { FastifyInstance } from "fastify";
import type { App } from "../../../../core/app.ts";
import type { ModuleManifest } from "../../../../kernel/modules/manifest.ts";

export const http = {
  channelSettings: {
    restart: {
      label: "飞书机器人的开关和应用",
      snapshot(config) {
        const { enabled, appId, appSecretEnv, bots } = larkConfig({ config });
        return [enabled, appId, appSecretEnv, bots.map((b) => [b.id, b.appId, b.enabled])];
      },
    },
    privateChat(app) {
      const { enabled, ai, group } = larkConfig(app).commands;
      return { enabled, ai, group };
    },
  },
  routes: {
    rules: {
      "GET /api/sources/:id/messages": { cap: "sources.view", at: "src:p.id" },
      "GET /api/lark/messages/:mid/resources/:key": { g: "settings.manage" },
      "GET /api/archive/folders": { g: "agents.manage" },
      "POST /api/archive/folders": { g: "agents.manage" },
      "GET /api/watches": { g: "agents.manage" },
      "DELETE /api/watches/:chatId": { g: "agents.manage" },
      "GET /api/rule-options": { g: "agents.manage" },
      "POST /api/lark/guest-trials": "owner",
      "GET /api/lark/doubao-send": "owner",
      "POST /api/lark/doubao-send/test": "owner",
      "GET /api/feedback/stats": { g: "agents.manage" },
      "GET /api/lark/wiki-crawls": { cap: "settings.knowledge.view", at: "global" },
      "POST /api/lark/wiki-crawls/:id/:op": { g: "settings.manage" },
      "GET /api/lark/kb": { g: "settings.manage" },
      "POST /api/lark/kb/discover": { g: "settings.manage" },
      "POST /api/lark/kb/read": { g: "settings.manage" },
      "PUT /api/lark/kb/settings": { g: "settings.manage" },
      "POST /api/lark/kb/digest": { g: "settings.manage" },
      "GET /api/lark/kb/:id/failures": { g: "settings.manage" },
      "POST /api/lark/kb/retry": { g: "settings.manage" },
      "GET /api/lark/kb-home": { g: "settings.manage" },
      "POST /api/lark/kb-home": { g: "settings.manage" },
      "POST /api/lark/kb-home/split": "owner",
      "PUT /api/lark/kb-home/dir": { g: "settings.manage" },
      "POST /api/lark/kb/:id": { g: "settings.manage" },
      "GET /api/lark/reception": { cap: "lark.reception", at: "global" },
      "PUT /api/lark/reception": { cap: "lark.reception", at: "global" },
      "POST /api/lark/reception/preview": "public",
      "POST /api/lark/reception/create": "public",
      "POST /api/lark/jsapi-sign": "self",
      "POST /api/lark/message-action/source": { cap: "ask.send", at: "global" },
      "POST /api/lark/chat-action": { cap: "ask.send", at: "global" },
      "POST /api/lark/message-action/recall": { cap: "lark.recall", at: "global" },
      "POST /api/lark/message-action": { cap: "ask.send", at: "global" },
      "GET /api/lark/chats": { g: "settings.manage" },
      "GET /api/lark/captured": { cap: "settings.knowledge.view", at: "global" },
      "POST /api/lark/chats/:id/backfill": { g: "settings.manage" },
      "POST /api/lark/fill-files": { g: "settings.manage" },
      "GET /api/lark/fill-files": { g: "settings.manage" },
      "PUT /api/lark/chats/:id/policy": { g: "settings.manage" },
      "GET /api/lark/chats/:id/answers": { g: "settings.manage" },
      "PUT /api/lark/chats/:id/answers": { g: "settings.manage" },
      "PUT /api/lark/chats/:id/subscription": { g: "settings.manage" },
      "PUT /api/lark/chats/:id/space": { g: "settings.manage" },
      "POST /api/lark/poll": { g: "settings.manage" },
      "GET /api/lark/user-permissions": { g: "settings.manage" },
      "POST /api/lark/user-permissions": "owner",
      "GET /api/lark/bot-check": { cap: "settings.channels.view", at: "global" },
      "POST /api/lark/bot-check/:ref/scan": "self",
      "GET /api/lark/doc-capture": "self",
      "PUT /api/lark/doc-capture": "self",
      "GET /api/lark/chat-policies": "self",
      "PUT /api/lark/chat-policies": "self",
      "GET /api/lark/my-capture": "self",
      "GET /api/lark/my-capture/chats": "self",
      "GET /api/lark/my-capture/not-kept": "self",
      "GET /api/lark/my-capture/kept": "self",
      "POST /api/lark/my-capture/target": "self",
      "PUT /api/lark/my-capture/setting": "self",
      "POST /api/lark/my-capture/rules": "self",
      "PUT /api/lark/my-capture/rules/:id": "self",
      "DELETE /api/lark/my-capture/rules/:id": "self",
      "PUT /api/lark/my-capture/order": "self",
      "POST /api/lark/everyone-capture/rules": "owner",
      "PUT /api/lark/everyone-capture/rules/:id": "owner",
      "DELETE /api/lark/everyone-capture/rules/:id": "owner",
      "PUT /api/lark/everyone-capture/order": "owner",
      "POST /api/lark/my-capture/try": "self",
      "POST /api/lark/my-capture/try-sentence": "self",
      "PUT /api/lark/my-capture/judge": "self",
      "POST /api/lark/my-capture/judged": "self",
    },
    legacy: [
      "GET /api/sources/:id/messages",
      "GET /api/archive/folders",
      "POST /api/archive/folders",
      "GET /api/watches",
      "DELETE /api/watches/:chatId",
      "GET /api/rule-options",
      "GET /api/feedback/stats",
    ],
    async register(server, app) {
      const { OWNER } = await import("../../../../core/users.ts");
      (await import("../http/reception.ts")).registerReception(server, app);
      await registerLarkMessageRoutes(server, app, OWNER);
      await registerLarkFolderRoutes(server, app);
      await registerLarkRoutes(server, app, OWNER);
      await registerLarkKnowledgeRoutes(server, app, OWNER);
      await registerLarkWatchRoutes(server, app, OWNER);
      await registerRuleOptionsRoutes(server, app, OWNER);
      await registerLarkDocCaptureRoutes(server, app);
      (await import("../http/my-capture.ts")).registerMyCapture(server, app);
    },
  },
} satisfies Partial<ModuleManifest>;

export async function registerLarkMessageRoutes(server: FastifyInstance, app: App, owner: string) {
  const { z } = await import("zod");
  const { HttpError } = await import("../../../../core/util.ts");
  const { can } = await import("../../../../kernel/identity/permissions.ts");
  const { readerAccessNow } = await import("../../../../kernel/identity/chat-readers.ts");
  const { getSource } = await import("../../../../context/sources/store.ts");
  const { q, who } = await import("../../../../kernel/http/request.ts");
  const { sendStoredFile } = await import("../../../../kernel/http/files.ts");
  // Chat sources captured from Feishu: messages with quotes, images and reactions for a chat-like view.
  server.get("/api/sources/:id/messages", async (req) => dbRead(async () => {
    const o = q(z.object({ from: z.coerce.number().optional(), to: z.coerce.number().optional() }), req.query);
    const { sourceMessages } = await import("../messages/lark-messages.ts");
    const id = (req.params as { id: string }).id;
    const user = who(req);
    // One of their chats filed elsewhere (auth/chat-readers.ts): from where their Feishu history starts, no earlier quotes.
    if (user !== owner && !await can(app, user, "sources.view", (await getSource(app, id)).spaceId)) {
      const access = await readerAccessNow(app, user, id);
      if (access?.kind !== "chat") throw new HttpError(404, "要找的内容不存在");
      const r = await sourceMessages(app, id, o.from, o.to);
      const visible = access.lines;
      return visible ? { messages: r.messages.filter((m) => m.line != null && visible.has(m.line)), quoted: {} } : r;
    }
    return sourceMessages(app, id, o.from, o.to);
  }));
  // A chat image or file that was not downloaded at capture time: fetched once, then served as a stored file.
  server.get("/api/lark/messages/:mid/resources/:key", async (req, reply) => dbTurn(async () => {
    if (who(req) !== owner) throw new HttpError(403, "只有本人可以读取飞书消息资源");
    const { mid, key } = req.params as { mid: string; key: string };
    if (!/^om_[\w-]{4,80}$/.test(mid) || !/^(?:img|file)_[\w-]{4,120}$/.test(key)) throw new HttpError(400, "bad id");
    const { messageResourceFile } = await import("../messages/lark-messages.ts");
    const file = await messageResourceFile(app, mid, key);
    if (!file) throw new HttpError(404, "读不到这个资源（可能已过期或没有权限）");
    // Served here, not redirected: a redirect would drop the token the browser sent in the query.
    return sendStoredFile(app, req, reply, file);
  }));
}

export async function registerLarkFolderRoutes(server: FastifyInstance, app: App) {
  const { z } = await import("zod");
  const { getSpace } = await import("../../../../core/spaces.ts");
  const { q } = await import("../../../../kernel/http/request.ts");
  server.get("/api/archive/folders", async () => (await import("../docs/lark-docs.ts")).refreshProgress(app));
  server.post("/api/archive/folders", async req => {
    const b = q(z.object({ space: z.string() }), req.body);
    await getSpace(app, b.space);
    return (await import("../docs/lark-docs.ts")).refreshInBackground(app, { space: b.space, metadataOnly: true });
  });
}

// Which Feishu documents omem leaves out when it keeps them on its own (docs/lark-doc-filter.ts); everyone their own.
export async function registerLarkDocCaptureRoutes(server: FastifyInstance, app: App) {
  const { z } = await import("zod");
  const { q, who } = await import("../../../../kernel/http/request.ts");
  const { audit } = await import("../../../../kernel/identity/permissions.ts");
  const { docCaptureOf, setDocCapture } = await import("../docs/lark-doc-filter.ts");
  server.get("/api/lark/doc-capture", async (req) => ({ capture: await docCaptureOf(app, who(req)) }));
  server.put("/api/lark/doc-capture", async (req) => {
    const patch = q(z.object({ on: z.boolean().optional(), skipLibrary: z.boolean().optional(), teamHoming: z.boolean().optional(), teamHomingByAccess: z.boolean().optional(), add: z.string().max(500).optional(), remove: z.string().max(100).optional() }), req.body);
    const capture = await setDocCapture(app, who(req), patch);
    await audit(app, who(req), "connection.doc-capture", who(req), { ...patch });
    return { capture };
  });
}

export async function registerLarkWatchRoutes(server: FastifyInstance, app: App, owner: string) {
  const { HttpError } = await import("../../../../core/util.ts");
  const { who } = await import("../../../../kernel/http/request.ts");
  // Groups being watched (set_chat_watch): listed with the wake-ups, can be stopped.
  server.get("/api/watches", async (req) => (who(req) === owner ? await (await import("../messages/lark-watch.ts")).listWatches(app) : []));
  server.delete("/api/watches/:chatId", async (req) => {
    if (who(req) !== owner) throw new HttpError(403, "只有本人可以取消关注");
    await (await import("../messages/lark-watch.ts")).unwatchChat(app, (req.params as { chatId: string }).chatId);
    return { ok: true };
  });
}

export async function registerRuleOptionsRoutes(server: FastifyInstance, app: App, owner: string) {
  const { listAgentSpecs } = await import("../../../../kernel/agent/prompt/specs.ts");
  const { userProbe } = await import("../../../../loops/improve/probe.ts");
  const { listAgentProfiles, resolveRunProfile } = await import("../../../../kernel/agent/run/runner.ts");
  const { all, one } = await import("../../../../core/db.ts");
  const { categoryStatus } = await import("../../../../kernel/agent/ai/ai-keys.ts");
  const { who } = await import("../../../../kernel/http/request.ts");
  // A profile whose backend is gone still lists (with no default shown).
  const defaultBackendOf = async (f: () => string | Promise<string>) => {
    try {
      return await f();
    } catch {
      return "";
    }
  };
  server.get("/api/rule-options", async (req) => dbRead(async () => {
    const [{ FIELDS, EVENT_FIELDS, OMEM_TYPE_LABEL: OMEM_TYPE_LABELS }, { OPS }] = await Promise.all([import("../../../../loops/rules/types.ts"), import("../../../../kernel/base/conditions.ts")]);
    const { larkBotInfo } = await import("../messages/lark-send.ts");
    const { ruleGroups } = await import("../../../../loops/rules/destinations.ts");
    const { categoryCatalog } = await import("../../../../kernel/agent/ai/categories.ts");
    const categories = Object.entries(categoryCatalog(app.config.agents.policy)).map(([id, c]) => ({ id, name: c.name, description: c.description,
      scheduled: c.kinds.includes("agent:schedule"), event: c.kinds.includes("agent:rule") }));
    return {
      categories: who(req) === owner ? categories : undefined,
      fields: FIELDS,
      ops: OPS,
      eventFields: EVENT_FIELDS,
      // The plugin object kinds enabled now: what an “对象状态变化” rule can be about, with their states.
      objectKinds: (await import("../../../../kernel/modules/plugins/catalog/objects.ts")).pluginObjectKinds().map((k) => ({ kind: k.kind, label: k.label, statuses: k.statuses, final: k.final })),
      // omem's own events an “omem 里发生的事” rule can be about (rules/omem-events.ts).
      omemTypes: (await import("../../../../loops/rules/types.ts")).OMEM_TYPES.map((t) => ({ type: t, label: OMEM_TYPE_LABELS[t] })),
      // omem's bots a meeting rule can bring in ("main" and lark.bots).
      bots: [
        ...(larkConfig(app).appId ? [{ id: "main", name: (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_bot_name'"))?.value ?? larkBotInfo("main")?.name ?? "主机器人" }] : []),
        ...larkConfig(app).bots.filter((b) => b.enabled).map((b) => ({ id: b.id, name: larkBotInfo(b.id)?.name ?? b.id })),
      ],
      // `agent`: the backend each one runs on when a rule does not pick one (shown as the default).
      specs: [
        { name: "assistant", description: "主助手：未指定专用档案的日常任务", agent: await defaultBackendOf(async () => (await resolveRunProfile(app, { userId: who(req), actor: { role: "assistant" } })).id) },
        ...await seqMap(listAgentSpecs(app), async (s) => ({ name: s.name, description: s.description, category: s.class, agent: await defaultBackendOf(async () => (await resolveRunProfile(app, { userId: who(req), actor: { spec: s } })).id) })),
      ],
      // The AI a rule's agent action may be pinned to (AiDefaults on the rules page).
      backends: await seqMap(await listAgentProfiles(app, who(req)), async (p) => ({ id: p.id, name: p.name ?? p.id, installed: p.installed, transport: p.transport, model: p.model, effort: p.effort, pluginBackend: p.pluginBackend, probe: await userProbe(app, who(req), p.id) })),
      chats: await all<{ chat_id: string; name: string; chat_mode: string | null }>(app.db, "select chat_id, name, chat_mode from lark_cursors where chat_id like 'oc_%' and name != '' order by updated_at desc limit 300"),
      conversations: await all(app.db, "select id,title,channel,space_id,external_id from conversations where user_id = ? order by updated_at desc limit 300", owner),
      botReady: !!larkConfig(app).appId,
      groups: await ruleGroups(app),
      // 「关注」 a rule can hand its events to (交给关注, action `context`): places and matters, paused ones too.
      contexts: (await (await import("../../../../loops/intake/listen.ts")).listContexts(app, { userId: owner })).filter((c) => c.kind !== "default")
        .map((c) => ({ id: c.id, name: c.name, kind: c.kind, chats: c.chats.length, status: c.status, itemId: c.itemId })),
      // Whether a rule's “决策模型” choice has one to use (settings → AI → 决策).
      decision: (({ ready, detail }) => ({ ready, detail }))(await categoryStatus(app.config, "decision", app.home)),
    };
  }));
}

export async function registerLarkRoutes(server: FastifyInstance, app: App, owner: string) {
  const { z } = await import("zod");
  const { HttpError } = await import("../../../../core/util.ts");
  const { runAudience } = await import("../../../../kernel/identity/permissions.ts");
  const { registerLarkCaptureRoutes } = await import("../http/capture.ts");
  const { q, who } = await import("../../../../kernel/http/request.ts");
  registerLarkCaptureRoutes(server, app);
  // Sending one-to-one messages as the owner through Doubao (doubao-send.ts): whether it can, and the owner's test message to themselves.
  server.get("/api/lark/doubao-send", async (req) => {
    if (who(req) !== owner) throw new HttpError(403, "只有本人能看豆包发送的状态");
    return (await import("../messages/doubao-send.ts")).doubaoSendStatus(app);
  });
  server.post("/api/lark/doubao-send/test", async (req) => {
    if (who(req) !== owner) throw new HttpError(403, "只有本人能试发");
    return (await import("../messages/doubao-send.ts")).doubaoSelfTest(app);
  });
  // Reactions on what the bots sent, by profile and model (lark-feedback.ts).
  server.get("/api/feedback/stats", async (req) => {
    const days = q(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query ?? {}).days;
    return (await import("../cards/lark-feedback.ts")).feedbackStats(app, days, await runAudience(app, who(req)));
  });
}

export async function registerLarkKnowledgeRoutes(server: FastifyInstance, app: App, owner: string) {
  const { z } = await import("zod");
  const { one } = await import("../../../../core/db.ts");
  const { saveConfig } = await import("../../../../core/config.ts");
  const { HttpError } = await import("../../../../core/util.ts");
  const { can } = await import("../../../../kernel/identity/permissions.ts");
  const { accessibleSpaces } = await import("../../../../core/users.ts");
  const { q, who, ownerOnly } = await import("../../../../kernel/http/request.ts");
  // Knowledge-base crawls (lark-wiki.ts): progress, continue, stop.
  server.get("/api/lark/wiki-crawls", async req => {
    const crawls = await (await import("../docs/lark-wiki.ts")).listCrawls(app);
    const spaces = await accessibleSpaces(app, who(req));
    const visible = spaces ? crawls.filter(c => spaces.includes(c.spaceId)) : crawls;
    return { crawls: who(req) === owner ? visible : visible
      .map(({ id, spaceId, status, read, failed, queued, docs }) => ({ id, spaceId, status, read, failed, queued, docs })) };
  });
  server.post("/api/lark/wiki-crawls/:id/:op", async (req) => {
    const w = await import("../docs/lark-wiki.ts");
    const { id, op } = req.params as { id: string; op: string };
    if (!await can(app, who(req), "space.read", (await w.getCrawl(app, id)).spaceId)) throw new HttpError(404, "没有这个知识库爬取");
    if (op === "stop") return w.stopCrawl(app, id);
    if (op === "continue") return w.continueCrawl(app, id);
    throw new HttpError(400, "未知操作");
  });
  // Knowledge bases the owner can see (lark-knowledge.ts): list with proposals and progress, discover, read, decide, settings.
  server.get("/api/lark/kb", async (req) => {
    const o = q(z.object({ status: z.enum(["new", "proposed", "later", "mapped", "ignored", "gone", "all"]).optional() }), req.query ?? {});
    const k = await import("../docs/lark-knowledge.ts");
    const strays = await (await import("../../../../context/sources/intake/kb-home.ts")).kbStrayCounts(app);
    return { ...await k.knowledgeOverview(app), kbs: (await k.listKnowledgeBases(app, { status: o.status ?? "all" })).map((kb) => ({ ...kb, strays: strays.get(kb.id) ?? null })), origin: await k.knowledgeOrigin(app) };
  });
  server.post("/api/lark/kb/discover", async (req) => {
    ownerOnly(req);
    return (await import("../docs/lark-knowledge.ts")).startDiscovery(app);
  });
  server.post("/api/lark/kb/read", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ limit: z.number().int().min(1).max(500).optional() }), req.body ?? {});
    return (await import("../docs/lark-knowledge.ts")).startReading(app, b);
  });
  server.put("/api/lark/kb/settings", async (req) => {
    ownerOnly(req);
    const b = q(z.object({
      direction: z.string().max(4000).optional(), autoApply: z.enum(["off", "safe", "all"]).optional(), dailyDocs: z.number().int().min(0).max(2000).optional(),
      readMode: z.enum(["nightly", "steady"]).optional(),
      steady: z.object({ minutes: z.number().int().min(1).max(1440), docs: z.number().int().min(1).max(200) }).optional(),
      // null: follow what a night reads.
      digestDocs: z.number().int().min(0).max(5000).nullable().optional(),
    }), req.body ?? {});
    const changed = b.direction !== undefined && b.direction.trim() !== (larkConfig(app).knowledge?.direction ?? "").trim();
    const next = structuredClone(app.config);
    const config = larkConfig({ config: next });
    config.knowledge = { ...config.knowledge, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined && v !== null)) };
    if (b.digestDocs === null) delete config.knowledge.digestDocs;
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
    // A changed direction brings the knowledge bases put aside back to the scout.
    if (changed) await (await import("../docs/lark-knowledge.ts")).directionChanged(app);
    return { settings: larkConfig(app).knowledge };
  });
  // What was read and waits goes to understanding now (all of it, or `limit`; one knowledge base with `kb`).
  server.post("/api/lark/kb/digest", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ limit: z.number().int().min(1).max(5000).optional(), kb: z.string().max(80).optional() }), req.body ?? {});
    return (await import("../docs/lark-knowledge.ts")).digestPending(app, b);
  });
  // Pages that could not be read: one knowledge base's, with the reasons; and queueing them again (every mapped one, or `kb`).
  server.get("/api/lark/kb/:id/failures", async (req) => {
    ownerOnly(req);
    const o = q(z.object({ limit: z.coerce.number().int().min(1).max(1000).optional() }), req.query ?? {});
    return (await import("../docs/lark-knowledge.ts")).listFailures(app, (req.params as { id: string }).id, o);
  });
  server.post("/api/lark/kb/retry", async (req) => {
    ownerOnly(req);
    const k = await import("../docs/lark-knowledge.ts");
    const { FAILURE_KINDS } = await import("../docs/lark-wiki.ts");
    const b = q(z.object({ kb: z.string().max(80).optional(), kinds: z.array(z.enum(FAILURE_KINDS)).max(FAILURE_KINDS.length).optional() }), req.body ?? {});
    return k.retryFailures(app, b);
  });
  // Documents of filed knowledge bases that sit in another space (sources/kb-home.ts): list, bring home, and directories filed elsewhere.
  server.get("/api/lark/kb-home", async (req) => dbRead(async () => {
    ownerOnly(req);
    const o = q(z.object({ kb: z.string().max(80).optional() }), req.query ?? {});
    const h = await import("../../../../context/sources/intake/kb-home.ts");
    return { ...(await h.rehomeKb(app, { kb: o.kb, dryRun: true })), dirs: await h.listDirHomes(app) };
  }));
  server.post("/api/lark/kb-home", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ kb: z.string().max(80).optional(), dryRun: z.boolean().default(false) }), req.body ?? {});
    return (await import("../../../../context/sources/intake/kb-home.ts")).rehomeKb(app, b);
  });
  server.post("/api/lark/kb-home/split", async (req) => {
    ownerOnly(req);
    const b = q(z.strictObject({
      token: z.string().min(1).max(80), parent: z.string().min(1), name: z.string().trim().min(1).max(80),
      preview: z.string().length(64).optional(),
    }), req.body);
    const { splitDirectory } = await import("../../../../context/sources/intake/split-directory.ts");
    return splitDirectory(app, b, who(req));
  });
  server.put("/api/lark/kb-home/dir", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ token: z.string().min(1).max(80), space: z.string().max(80).nullable() }), req.body ?? {});
    const h = await import("../../../../context/sources/intake/kb-home.ts");
    const dirs = await h.setDirHome(app, b.token, b.space);
    // What is already read follows at once (the knowledge base's other strays with it).
    const kb = (await one<{ wiki_space_id: string | null }>(app.db, "select wiki_space_id from wiki_nodes where token = ?", b.token))?.wiki_space_id;
    const moved = kb ? await h.rehomeKb(app, { kb, dryRun: false }) : null;
    return { dirs, moved };
  });
  server.post("/api/lark/kb/:id", async (req) => {
    ownerOnly(req);
    return (await import("../docs/lark-knowledge.ts")).kbAction(app, (req.params as { id: string }).id, req.body);
  });
}
