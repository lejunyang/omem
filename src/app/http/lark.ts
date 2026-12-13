import { listAgentSpecs } from "../../kernel/agent/prompt/specs.ts";
import { userProbe } from "../../loops/improve/probe.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { listAgentProfiles, resolveRunProfile } from "../../kernel/agent/run/runner.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { saveConfig } from "../../core/config.ts";
import { getSpace } from "../../core/spaces.ts";
import { HttpError } from "../../core/util.ts";
import { can, runAudience } from "../../kernel/identity/permissions.ts";
import { readerAccessNow } from "../../kernel/identity/chat-readers.ts";
import { accessibleSpaces, OWNER } from "../../core/users.ts";
import { getSource } from "../../context/sources/store.ts";
import { categoryStatus } from "../../kernel/agent/ai/ai-keys.ts";
import { registerLarkCaptureRoutes } from "../../adapters/channels/lark/http/capture.ts";
import { q, who, ownerOnly } from "../../kernel/http/request.ts";
import { sendStoredFile } from "../../kernel/http/files.ts";

export function registerLarkMessageRoutes(server: FastifyInstance, app: App) {
  // Chat sources captured from Feishu: messages with quotes, images and reactions for a chat-like view.
  server.get("/api/sources/:id/messages", async (req) => {
    const o = q(z.object({ from: z.coerce.number().optional(), to: z.coerce.number().optional() }), req.query);
    const { sourceMessages } = await import("../../adapters/channels/lark/messages/lark-messages.ts");
    const id = (req.params as { id: string }).id;
    const user = who(req);
    // One of their chats filed elsewhere (auth/chat-readers.ts): from where their Feishu history starts, no earlier quotes.
    if (user !== OWNER && !can(app, user, "sources.view", getSource(app, id).spaceId)) {
      const access = await readerAccessNow(app, user, id);
      if (access?.kind !== "chat") throw new HttpError(404, "要找的内容不存在");
      const r = sourceMessages(app, id, o.from, o.to);
      const visible = access.lines;
      return visible ? { messages: r.messages.filter((m) => m.line != null && visible.has(m.line)), quoted: {} } : r;
    }
    return sourceMessages(app, id, o.from, o.to);
  });
  // A chat image or file that was not downloaded at capture time: fetched once, then served as a stored file.
  server.get("/api/lark/messages/:mid/resources/:key", async (req, reply) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人可以读取飞书消息资源");
    const { mid, key } = req.params as { mid: string; key: string };
    if (!/^om_[\w-]{4,80}$/.test(mid) || !/^(?:img|file)_[\w-]{4,120}$/.test(key)) throw new HttpError(400, "bad id");
    const { messageResourceFile } = await import("../../adapters/channels/lark/messages/lark-messages.ts");
    const file = await messageResourceFile(app, mid, key);
    if (!file) throw new HttpError(404, "读不到这个资源（可能已过期或没有权限）");
    // Served here, not redirected: a redirect would drop the token the browser sent in the query.
    return sendStoredFile(app, req, reply, file);
  });
}

export function registerLarkFolderRoutes(server: FastifyInstance, app: App) {
  server.get("/api/archive/folders", async () => (await import("../../adapters/channels/lark/docs/lark-docs.ts")).refreshProgress(app));
  server.post("/api/archive/folders", async req => {
    const b = q(z.object({ space: z.string() }), req.body);
    getSpace(app, b.space);
    return (await import("../../adapters/channels/lark/docs/lark-docs.ts")).refreshInBackground(app, { space: b.space, metadataOnly: true });
  });
}

export function registerLarkWatchRoutes(server: FastifyInstance, app: App) {
  // Groups being watched (set_chat_watch): listed with the wake-ups, can be stopped.
  server.get("/api/watches", async (req) => (who(req) === OWNER ? (await import("../../adapters/channels/lark/messages/lark-watch.ts")).listWatches(app) : []));
  server.delete("/api/watches/:chatId", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人可以取消关注");
    await (await import("../../adapters/channels/lark/messages/lark-watch.ts")).unwatchChat(app, (req.params as { chatId: string }).chatId);
    return { ok: true };
  });
}

export function registerRuleOptionsRoutes(server: FastifyInstance, app: App) {
  // A profile whose backend is gone still lists (with no default shown).
  const defaultBackendOf = (f: () => string) => {
    try {
      return f();
    } catch {
      return "";
    }
  };
  server.get("/api/rule-options", async (req) => {
    const { FIELDS, OPS, EVENT_FIELDS, OMEM_TYPE_LABEL: OMEM_TYPE_LABELS } = await import("../../loops/rules/types.ts");
    const { larkBotInfo } = await import("../../adapters/channels/lark/messages/lark-send.ts");
    const { ruleGroups } = await import("../../loops/rules/destinations.ts");
    return {
      fields: FIELDS,
      ops: OPS,
      eventFields: EVENT_FIELDS,
      // The plugin object kinds enabled now: what an “对象状态变化” rule can be about, with their states.
      objectKinds: (await import("../../kernel/modules/plugins/catalog/objects.ts")).pluginObjectKinds().map((k) => ({ kind: k.kind, label: k.label, statuses: k.statuses, final: k.final })),
      // omem's own events an “omem 里发生的事” rule can be about (rules/omem-events.ts).
      omemTypes: (await import("../../loops/rules/types.ts")).OMEM_TYPES.map((t) => ({ type: t, label: OMEM_TYPE_LABELS[t] })),
      // omem's bots a meeting rule can bring in ("main" and lark.bots).
      bots: [
        ...(app.config.lark.appId ? [{ id: "main", name: one<{ value: string }>(app.db, "select value from kv where key = 'lark_bot_name'")?.value ?? larkBotInfo("main")?.name ?? "主机器人" }] : []),
        ...app.config.lark.bots.filter((b) => b.enabled).map((b) => ({ id: b.id, name: larkBotInfo(b.id)?.name ?? b.id })),
      ],
      // `agent`: the backend each one runs on when a rule does not pick one (shown as the default).
      specs: [
        { name: "assistant", description: "主助手：未指定专用档案的日常任务", agent: defaultBackendOf(() => resolveRunProfile(app, { userId: who(req), actor: { role: "assistant" } }).id) },
        ...listAgentSpecs(app).map((s) => ({ name: s.name, description: s.description, agent: defaultBackendOf(() => resolveRunProfile(app, { userId: who(req), actor: { spec: s } }).id) })),
      ],
      // The AI a rule's agent action may be pinned to (AiDefaults on the rules page).
      backends: listAgentProfiles(app, who(req)).map((p) => ({ id: p.id, name: p.name ?? p.id, installed: p.installed, transport: p.transport, model: p.model, effort: p.effort, pluginBackend: p.pluginBackend, probe: userProbe(app, who(req), p.id) })),
      chats: all<{ chat_id: string; name: string; chat_mode: string | null }>(app.db, "select chat_id, name, chat_mode from lark_cursors where chat_id like 'oc_%' and name != '' order by updated_at desc limit 300"),
      conversations: all(app.db, "select id,title,channel,space_id,external_id from conversations where user_id = ? order by updated_at desc limit 300", OWNER),
      botReady: !!app.config.lark.appId,
      groups: ruleGroups(app),
      // 「关注」 a rule can hand its events to (交给关注, action `context`): places and matters, paused ones too.
      contexts: (await import("../../loops/intake/listen.ts")).listContexts(app, { userId: OWNER }).filter((c) => c.kind !== "default")
        .map((c) => ({ id: c.id, name: c.name, kind: c.kind, chats: c.chats.length, status: c.status, itemId: c.itemId })),
      // Whether a rule's “决策模型” choice has one to use (settings → AI → 决策).
      decision: (({ ready, detail }) => ({ ready, detail }))(categoryStatus(app.config, "decision", app.home)),
    };
  });
}

export function registerLarkRoutes(server: FastifyInstance, app: App) {
  registerLarkCaptureRoutes(server, app);
  // Sending one-to-one messages as the owner through Doubao (doubao-send.ts): whether it can, and the owner's test message to themselves.
  server.get("/api/lark/doubao-send", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能看豆包发送的状态");
    return (await import("../../adapters/backends/doubao/doubao-send.ts")).doubaoSendStatus(app);
  });
  server.post("/api/lark/doubao-send/test", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能试发");
    return (await import("../../adapters/backends/doubao/doubao-send.ts")).doubaoSelfTest(app);
  });
  // Reactions on what the bots sent, by profile and model (lark-feedback.ts).
  server.get("/api/feedback/stats", async (req) => {
    const days = q(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query ?? {}).days;
    return (await import("../../adapters/channels/lark/cards/lark-feedback.ts")).feedbackStats(app, days, runAudience(app, who(req)));
  });
}

export function registerLarkKnowledgeRoutes(server: FastifyInstance, app: App) {
  // Knowledge-base crawls (lark-wiki.ts): progress, continue, stop.
  server.get("/api/lark/wiki-crawls", async req => {
    const crawls = (await import("../../adapters/channels/lark/docs/lark-wiki.ts")).listCrawls(app);
    const spaces = accessibleSpaces(app, who(req));
    const visible = spaces ? crawls.filter(c => spaces.includes(c.spaceId)) : crawls;
    return { crawls: who(req) === OWNER ? visible : visible
      .map(({ id, spaceId, status, read, failed, queued, docs }) => ({ id, spaceId, status, read, failed, queued, docs })) };
  });
  server.post("/api/lark/wiki-crawls/:id/:op", async (req) => {
    const w = await import("../../adapters/channels/lark/docs/lark-wiki.ts");
    const { id, op } = req.params as { id: string; op: string };
    if (!can(app, who(req), "space.read", w.getCrawl(app, id).spaceId)) throw new HttpError(404, "没有这个知识库爬取");
    if (op === "stop") return w.stopCrawl(app, id);
    if (op === "continue") return w.continueCrawl(app, id);
    throw new HttpError(400, "未知操作");
  });
  // Knowledge bases the owner can see (lark-knowledge.ts): list with proposals and progress, discover, read, decide, settings.
  server.get("/api/lark/kb", async (req) => {
    const o = q(z.object({ status: z.enum(["new", "proposed", "later", "mapped", "ignored", "gone", "all"]).optional() }), req.query ?? {});
    const k = await import("../../adapters/channels/lark/docs/lark-knowledge.ts");
    const strays = await (await import("../../context/sources/intake/kb-home.ts")).kbStrayCounts(app);
    return { ...k.knowledgeOverview(app), kbs: k.listKnowledgeBases(app, { status: o.status ?? "all" }).map((kb) => ({ ...kb, strays: strays.get(kb.id) ?? null })), origin: k.knowledgeOrigin(app) };
  });
  server.post("/api/lark/kb/discover", async (req) => {
    ownerOnly(req);
    return (await import("../../adapters/channels/lark/docs/lark-knowledge.ts")).startDiscovery(app);
  });
  server.post("/api/lark/kb/read", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ limit: z.number().int().min(1).max(500).optional() }), req.body ?? {});
    return (await import("../../adapters/channels/lark/docs/lark-knowledge.ts")).startReading(app, b);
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
    const changed = b.direction !== undefined && b.direction.trim() !== (app.config.lark.knowledge?.direction ?? "").trim();
    const next = structuredClone(app.config);
    next.lark.knowledge = { ...next.lark.knowledge, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined && v !== null)) };
    if (b.digestDocs === null) delete next.lark.knowledge.digestDocs;
    saveConfig(next, app.home);
    Object.assign(app.config, next);
    // A changed direction brings the knowledge bases put aside back to the scout.
    if (changed) (await import("../../adapters/channels/lark/docs/lark-knowledge.ts")).directionChanged(app);
    return { settings: app.config.lark.knowledge };
  });
  // What was read and waits goes to understanding now (all of it, or `limit`; one knowledge base with `kb`).
  server.post("/api/lark/kb/digest", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ limit: z.number().int().min(1).max(5000).optional(), kb: z.string().max(80).optional() }), req.body ?? {});
    return (await import("../../adapters/channels/lark/docs/lark-knowledge.ts")).digestPending(app, b);
  });
  // Pages that could not be read: one knowledge base's, with the reasons; and queueing them again (every mapped one, or `kb`).
  server.get("/api/lark/kb/:id/failures", async (req) => {
    ownerOnly(req);
    const o = q(z.object({ limit: z.coerce.number().int().min(1).max(1000).optional() }), req.query ?? {});
    return (await import("../../adapters/channels/lark/docs/lark-knowledge.ts")).listFailures(app, (req.params as { id: string }).id, o);
  });
  server.post("/api/lark/kb/retry", async (req) => {
    ownerOnly(req);
    const k = await import("../../adapters/channels/lark/docs/lark-knowledge.ts");
    const { FAILURE_KINDS } = await import("../../adapters/channels/lark/docs/lark-wiki.ts");
    const b = q(z.object({ kb: z.string().max(80).optional(), kinds: z.array(z.enum(FAILURE_KINDS)).max(FAILURE_KINDS.length).optional() }), req.body ?? {});
    return k.retryFailures(app, b);
  });
  // Documents of filed knowledge bases that sit in another space (sources/kb-home.ts): list, bring home, and directories filed elsewhere.
  server.get("/api/lark/kb-home", async (req) => {
    ownerOnly(req);
    const o = q(z.object({ kb: z.string().max(80).optional() }), req.query ?? {});
    const h = await import("../../context/sources/intake/kb-home.ts");
    return { ...(await h.rehomeKb(app, { kb: o.kb, dryRun: true })), dirs: h.listDirHomes(app) };
  });
  server.post("/api/lark/kb-home", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ kb: z.string().max(80).optional(), dryRun: z.boolean().default(false) }), req.body ?? {});
    return (await import("../../context/sources/intake/kb-home.ts")).rehomeKb(app, b);
  });
  server.put("/api/lark/kb-home/dir", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ token: z.string().min(1).max(80), space: z.string().max(80).nullable() }), req.body ?? {});
    const h = await import("../../context/sources/intake/kb-home.ts");
    const dirs = h.setDirHome(app, b.token, b.space);
    // What is already read follows at once (the knowledge base's other strays with it).
    const kb = one<{ wiki_space_id: string | null }>(app.db, "select wiki_space_id from wiki_nodes where token = ?", b.token)?.wiki_space_id;
    const moved = kb ? await h.rehomeKb(app, { kb, dryRun: false }) : null;
    return { dirs, moved };
  });
  server.post("/api/lark/kb/:id", async (req) => {
    ownerOnly(req);
    return (await import("../../adapters/channels/lark/docs/lark-knowledge.ts")).kbAction(app, (req.params as { id: string }).id, req.body);
  });
}
