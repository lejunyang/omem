import { seqMap } from "../../core/seq.ts";
import { all, dbTurn, dbRead } from "../../core/db.ts";
import { registerMemberModelRoutes } from "../../kernel/agent/http/member-models.ts";
import { registerDecisionRecordRoutes } from "../../kernel/asks/http/decision-records.ts";
import { registerDecisionPlanRoutes } from "../../kernel/asks/http/decision-plans.ts";
import { groupsSchema, policySchema } from "../../kernel/agent/ai/ai-policy-schema.ts";
import { policyBackends, policyUsage, validatePolicy } from "../../kernel/agent/prompt/ai-policy.ts";
import { categoryCatalog, categoryName, categoryRoutes, isBuiltinClass } from "../../kernel/agent/ai/categories.ts";
import type { Policy } from "../../kernel/agent/ai/ai-policy-schema.ts";
import type { RunClass } from "../../kernel/agent/run/run-classes.ts";
import { listAgentSpecs } from "../../kernel/agent/prompt/specs.ts";
import { listRules } from "../../loops/rules/store.ts";
import { rulesEnabled } from "../../loops/rules/module/activation.ts";
import { embeddingId, modelChange, replaceIndex, retainedIndexPreview } from "../../context/search/vectors/embedding-index.ts";
import { resumeEmbedding } from "../../context/search/vectors/embeddings.ts";
import { changedSettings, sectionByPath, sections, settingsPatch, settingsView, ownerSettings, type Section } from "../../kernel/identity/settings-sections.ts";
import { capabilityAccess } from "../../kernel/identity/capabilities.ts";
import { pollNetworkPolicies } from "../../kernel/agent/egress/network-policy.ts";
import { toolAlwaysApproves } from "../../agents/tools.ts";
import { cachedProbeViews } from "../../loops/improve/probe.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { listAgentProfiles } from "../../kernel/agent/run/runner.ts";
import { toolList } from "../../agents/tools.ts";
import type { App } from "../../core/app.ts";
import { enabledModules } from "../../kernel/modules/host.ts";
import { keyPaused, relayRequest, relayStats } from "../../kernel/agent/ai/ai-relay.ts";
import { aiRateLimitStats } from "../../kernel/agent/ai/ai-rate-limit.ts";
import { allProfiles, keyBackendsOf, keyedProfiles, providerFormats, providerModels, configSchema, prepareConfigSave } from "../../core/config.ts";
import { rezoneScheduler } from "../../kernel/runs/scheduler.ts";
import { HttpError, useProcessZone, validZone } from "../../core/util.ts";
import { audit, can } from "../../kernel/identity/permissions.ts";
import { checkLibrarySpace, formerLibrary, grantLibraryReaders } from "../../kernel/proposals/library-target.ts";
import { OWNER } from "../../core/users.ts";
import { rerankStatus } from "../../context/search/rerank.ts";
import { modelSource } from "../../context/search/local-models.ts";
import { CATEGORY_KINDS, categoryStatus, decisionStatus, decisionStatuses, findAnthropicUrl, inheritedKeyVars, keyHint, keyOf, MODEL_CACHE_MS, type ModelField, modelChoices, readKeys, noteModelAccess, readModelCache, refreshModels, setKey, testProvider, tryBackendModel } from "../../kernel/agent/ai/ai-keys.ts";
import { backendNameTable, modelNameTable } from "../../kernel/agent/ai/model-names.ts";
import { q, authOf, who } from "../../kernel/http/request.ts";

/** Moving sources is independent of explicit selections. Do not leave a rule or a profile pointing at a missing category. */
async function checkCategoryRemoval(app: App, next: Policy) {
  const current = app.config.agents.policy;
  const removed = (Object.keys(current.categories ?? {}) as RunClass[]).filter(id => !isBuiltinClass(id) && !next.categories?.[id]);
  if (!removed.length) return;
  const specs = listAgentSpecs(app, { includeDrafts: true });
  const rules = rulesEnabled() ? await listRules(app) : [];
  // A delayed rule and the run it started both hold snapshots, even after the rule was edited.
  const pending = (await all<{ input: string }>(app.db, "select input from runs where status in ('queued','running') and kind in ('agent','rule-fire') and input like '%\"category\"%'"))
    .map(row => JSON.parse(row.input) as { rule?: { category?: RunClass }; actions?: { type: string; category?: RunClass }[] });
  for (const id of removed) {
    const profiles = specs.filter(s => s.class === id).length;
    const selected = rules.filter(r => r.actions.some(a => a.type === "agent" && a.category === id)).length;
    const active = pending.filter(p => p.rule?.category === id || Array.isArray(p.actions) && p.actions.some(a => a.type === "agent" && a.category === id)).length;
    const used = [profiles && profiles + " 个档案", selected && selected + " 条规则", active && active + " 个未结束的任务"].filter(Boolean);
    if (used.length) throw new HttpError(409, used.join("、") + "仍指定了「" + categoryName(current, id) + "」，" +
      (active ? "请等任务结束后再删除" : "请先把它们改到其他类别或改回自动"));
  }
}

export async function registerSettingsRoutes(server: FastifyInstance, app: App) {
  registerMemberModelRoutes(server,app);
  const settingsAccess = async (req: FastifyRequest) => {
    const access = await capabilityAccess(app, who(req), null);
    return {
      owner: who(req) === OWNER && access.active,
      memberCredentials: access.memberCredentials,
      view: (section: Section) => !!access.source(`settings.${section}.view`),
      edit: (section: Section) => !!access.source(`settings.${section}.edit`),
    };
  };
  server.get("/api/settings/sections", async req => {
    const access = await settingsAccess(req);
    return { keys: sectionByPath, ownerOnly: ownerSettings, sections: Object.fromEntries(sections.map(s => [s, { view: access.view(s), edit: access.edit(s) }])) };
  });
  server.get("/api/settings", async req => dbRead(async () => {
    const { section } = req.query as { section?: Section };
    if (section !== undefined && !sections.includes(section)) throw new HttpError(400, "不认识的设置区域");
    const access = await settingsAccess(req);
    const visible = (s: Section) => (!section || s === section) && access.view(s);
    const credentialPolicy = (!section || section === "security") && (access.memberCredentials || access.view("security"));
    if (!credentialPolicy && !sections.some(visible)) throw new HttpError(403, "没有查看设置的权限");
    const profiles = visible("ai") || visible("assistant") || visible("knowledge") ? await listAgentProfiles(app, who(req)) : [];
    const readOnlyProbes = visible("ai") && access.owner ? null : await cachedProbeViews(app, profiles.map(p => p.id), who(req));
    return {
      ...((visible("ai") || visible("assistant") || visible("knowledge")) && { unavailableBackends: profiles.filter(p => p.pluginBackend?.available === false).map(({id,name,pluginBackend}) => ({id,name,pluginBackend})) }),
      config: settingsView(app.config, visible, access.owner, credentialPolicy),
      ...(visible("ai") && access.owner ? { agents: profiles } : (visible("ai") || visible("assistant") || visible("knowledge")) && {
        agents: profiles.map(({ id, name, installed, transport, model, effort, pluginBackend }) => {
          const probe = readOnlyProbes?.get(id) ?? null;
          return { id, name, installed, transport, model, effort, pluginBackend, canProbe: access.owner, probe: probe && {
            at: probe.at, models: probe.models, efforts: probe.efforts, effortsByModel: probe.effortsByModel,
          } };
        }),
      }),
      ...(visible("system") && access.owner && { home: app.home }),
      ...(visible("knowledge") && access.owner && { rerank: rerankStatus(app), embeddingSource: app.config.embeddings.provider === "local" ? modelSource(app.config.embeddings.model) : null }),
      ...(visible("security") && { approvalTools: toolList().map(t => ({ name: t.name, description: t.description, always: toolAlwaysApproves(t.name) })) }),
    };
  }));
  const { validateCommandNames } = await import("../../kernel/agent/prompt/ai-spec.ts");
  const { commandNames } = await import("../../loops/chat/commands.ts");
  server.put("/api/settings", async (req, reply) => {
    const zone = (req.body as { timezone?: unknown } | null)?.timezone;
    if (zone !== undefined && !validZone(zone)) throw new HttpError(400, `不认识的时区：${String(zone)}（填 IANA 名称，如 Asia/Shanghai、UTC）`);
    const parseNext = () => {
      // The global HTTP credential is managed in local configuration: one sent here is left out, not refused.
      const parsed = configSchema.safeParse({ ...settingsPatch(app.config, req.body), token: app.config.token });
      if (!parsed.success) throw new HttpError(400, parsed.error.message);
      return parsed.data;
    };
    let next = parseNext();
    let access = await settingsAccess(req);
    // The library space decides what every member reads: it is set by whoever manages the instance's settings
    // (`settings.manage`), not by the members section's editors; the other members.* paths keep the section rule.
    const changesOf = async (to: typeof app.config) => {
      const kept = app.config.members.librarySpace;
      const changes = changedSettings(app.config, { ...to, members: { ...to.members, librarySpace: kept } }, access.edit, access.owner);
      if (!isDeepStrictEqual(kept, to.members.librarySpace)) {
        if (!await can(app, who(req), "settings.manage")) throw new HttpError(403, "只有能管理设置的人可以指定全库对应的空间");
        (changes.members ??= []).push("members.librarySpace");
      }
      return changes;
    };
    const proposed = await changesOf(next);
    if (proposed.assistant?.includes("studies.envs")) {
      await (await import("../../loops/studies/envs.ts")).checkEnvPeers(app, next.studies.envs);
      next = parseNext();
      access = await settingsAccess(req);
      await changesOf(next);
    }
    const library = proposed.members?.includes("members.librarySpace") ? next.members.librarySpace : undefined;
    if (library) await checkLibrarySpace(app, library);
    // The space it was before keeps its readers (nothing is taken back): the answer says how many are left.
    const former = proposed.members?.includes("members.librarySpace") ? app.config.members.librarySpace : null;
    if (proposed.security?.includes("approvals")) next.approvals.report = (next.approvals.report ?? []).filter((t) => !next.approvals.tools.includes(t) && !toolAlwaysApproves(t));
    // Outlet preferences and delegated approval grants change through the per-member outlet route.
    // Telemetry content grants require confirmation through the dedicated plugin route.
    if (app.config.plugins.loans) next.plugins.loans = app.config.plugins.loans;
    else delete next.plugins.loans;
    next.plugins.telemetry = app.config.plugins.telemetry;
    next.notify.outlets = app.config.notify.outlets;
    next.notify.outletAskGrants = app.config.notify.outletAskGrants;
    // Command rules change only through their own owner-only route (agents/command-gate.ts).
    next.security = app.config.security;
    // Sandbox, backend access and network policies have their own owner-only editors.
    next.agents.ownSandbox = app.config.agents.ownSandbox;
    next.agents.fullAccess = app.config.agents.fullAccess;
    next.agents.networkPolicies = app.config.agents.networkPolicies;
    const save = prepareConfigSave(next, app.home);
    const candidate = save.candidate;
    if (proposed.ai?.some(path => ["agents.groups", "agents.profiles", "ai.providers", "ai", "commands"].includes(path))) validateCommandNames(candidate, app.home, commandNames);
    if (proposed.ai?.some(path => path === "agents.groups" || path === "agents.policy")) {
      validatePolicy({ config: candidate }, candidate.agents.policy);
      await checkCategoryRemoval(app, candidate.agents.policy);
    }
    // Which cloud backends may call tools over HTTP is the owner's, signed in as themselves (not a request trusted only for coming from this machine).
    if (JSON.stringify(candidate.agents.cloudTools) !== JSON.stringify(app.config.agents.cloudTools) && (who(req) !== OWNER || authOf(req)?.via === "local"))
      throw new HttpError(403, "只有本人可以修改云端工具设置");
    // Everything else is read on use; these are only read when the service starts.
    const atStartup: [string, (c: typeof next) => unknown][] = [
      ["监听地址和端口", (c) => [c.host, c.port]],
      ...enabledModules().flatMap(({ channelSettings }): [string, (c: typeof next) => unknown][] =>
        channelSettings?.restart ? [[channelSettings.restart.label, channelSettings.restart.snapshot]] : []),
      ["Telegram", (c) => c.telegram],
      ["QQ / 微信（OneBot）", (c) => c.onebot],
      // Schedules and the run queue follow it at once (core/node-mode.ts); channels and background loops only from a start.
      ["这台的用途（渠道和后台循环）", (c) => c.node.mode ?? "full"],
      ["预览端口和直通端口", (c) => [c.preview?.port, c.preview?.ports, c.preview?.url]],
    ];
    const restart = atStartup.filter(([, pick]) => JSON.stringify(pick(app.config)) !== JSON.stringify(pick(candidate))).map(([label]) => label);
    const changes = await changesOf(candidate);
    const checkModel = access.owner && (Object.hasOwn(req.body as object, "embeddings") || embeddingId(app.config) !== embeddingId(candidate));
    const change = checkModel ? await modelChange(app, candidate) : null;
    const preview = change ?? (access.owner ? await retainedIndexPreview(app, next, candidate) : null);
    if (preview && (req.query as { confirmEmbedding?: string }).confirmEmbedding !== preview.token)
      return reply.code(409).send({ confirmation: "embedding-model", ...preview });
    const guidance = (req.body as { agents?: { routing?: { guidance?: unknown } } }).agents?.routing?.guidance;
    const guidanceHint = access.edit("ai") && typeof guidance === "string" && /禁止|不要用|别用|只用|必须用/.test(guidance)
      ? { guidanceWarning: "写在这里只当倾向，要一定做到请转成规则" } : {};
    const hasChanges = Object.keys(changes).length > 0;
    if (hasChanges || change) await save.write();
    if (change) await replaceIndex(app, change.to);
    if (checkModel) resumeEmbedding(app);
    if (!hasChanges) return { config: settingsView(app.config, access.view, access.owner), restart, ...guidanceHint };
    await audit(app, who(req), "settings.update", "settings", { changes });
    // A provider taken out takes its key with it.
    for (const id of Object.keys(readKeys(app.home))) if (!id.startsWith("mcp:") && !next.ai.providers.some((p) => p.id === id)) setKey(app.home, id, null);
    const zoneChanged = next.timezone !== app.config.timezone;
    Object.assign(app.config, next);
    await app.events.emit("settings.saved");
    if (library) await grantLibraryReaders(app);
    await pollNetworkPolicies(app);
    if (zoneChanged) {
      useProcessZone(app.config.timezone);
      // The timers were made in the old zone.
      await rezoneScheduler(app);
    }
    return { config: settingsView(app.config, (await settingsAccess(req)).view, access.owner), restart, ...guidanceHint,
      ...(former && { formerLibrary: await formerLibrary(app, former) }) };
  });

  // ----------------------------------------------- AI providers and model categories (core/ai-keys.ts)
  const MODEL_FIELDS: ModelField[] = ["image", "voice.live", "voice.realtime", "voice.transcribe", "voice.delegate", "decision"];
  /** Provider model lists older than a day (or missing) are fetched again, waiting at most a few seconds. */
  const freshModels = async (only?: string) => {
    const cache = readModelCache(app.home);
    const keys = readKeys(app.home);
    const stale = app.config.ai.providers.filter((p) => (only ? p.id === only : true) && keys[p.id] && (only || !cache[p.id] || Date.now() - cache[p.id].at > MODEL_CACHE_MS));
    if (stale.length) await Promise.race([Promise.allSettled(stale.map((p) => refreshModels(app.home, p))), new Promise((r) => setTimeout(r, 8_000))]);
  };
  const aiView = async () => {
    const keys = readKeys(app.home);
    const cache = readModelCache(app.home);
    return {
      providers: await seqMap(app.config.ai.providers, async (p) => ({
        ...p, keyHint: keyHint(keys[p.id] ?? ""), hasKey: !!keys[p.id], offers: keyBackendsOf(p),
        relay: relayStats(app, p.id), rateLimit: aiRateLimitStats(app, p), paused: await keyPaused(app, p.id),
        listed: cache[p.id] ? { at: cache[p.id].at, count: cache[p.id].models.length, models: cache[p.id].models, info: cache[p.id].info ?? {}, error: cache[p.id].error, endpointOnly: cache[p.id].endpointOnly, endpoints: cache[p.id].endpoints ?? {} } : null,
      })),
      decisionModels: await decisionStatuses(app.config, app.home),
      status: Object.fromEntries(await seqMap(["voice", "decision", "image"] as const, async (c) => [c, await categoryStatus(app.config, c, app.home)])),
      /** Per provider and field: the listed models that fit, and the model an empty field uses. */
      choices: Object.fromEntries(app.config.ai.providers.map((p) => [p.id, Object.fromEntries(MODEL_FIELDS.map((f) => [f, modelChoices(app.home, p, f)]))])),
      kinds: CATEGORY_KINDS,
      inherited: inheritedKeyVars(),
    };
  };
  server.get("/api/ai", async (req) => {
    if (who(req) !== OWNER) {
      const keys = readKeys(app.home);
      return {
        providers: app.config.ai.providers.map(({ id, name, kind }) => ({ id, name, kind, hasKey: !!keys[id], keyHint: keyHint(keys[id] ?? "") })),
        kinds: CATEGORY_KINDS,
        choices: Object.fromEntries(app.config.ai.providers.map(p => [p.id, Object.fromEntries(MODEL_FIELDS.map(f => [f, modelChoices(app.home, p, f)]))])),
      };
    }
    await freshModels();
    return aiView();
  });
  // Every model ID with a name (endpoints, probed names) and every backend's name: the pages' one table for showing them (kernel/agent/ai/model-names.ts).
  server.get("/api/ai/model-names", async () => ({ names: await modelNameTable(), backends: backendNameTable() }));
  server.get("/api/ai/policy", async req => dbRead(async () => {
    const { groups, policy } = app.config.agents;
    const events = new Map((rulesEnabled() ? await listRules(app) : []).map(r => [r.id, r.trigger.event]));
    return { classes: categoryCatalog(policy), routes: categoryRoutes, groups, policy, usage: await policyUsage(app, events), backends: await policyBackends(app, who(req)) };
  }));
  // 设置 → 系统 → 命令: every slash command in one list. Changes go through PUT /api/settings (aliases
  // on agents.profiles, shortcuts on commands), which checks the names against each other.
  server.get("/api/commands", async (req) => dbRead(async () => {
    const { builtinCommands } = await import("../../loops/chat/commands.ts");
    const { commandConflicts } = await import("../../kernel/agent/prompt/ai-spec.ts");
    const configured = new Set(app.config.agents.profiles.map(p => p.id));
    const aliases = new Map(allProfiles(app.config).map(p => [p.id, p.aliases ?? []]));
    const owner = who(req) === OWNER;
    const privateChat = owner ? enabledModules().find((m) => m.channelSettings?.privateChat)?.channelSettings?.privateChat?.(app) : undefined;
    return {
      builtin: builtinCommands(),
      backends: (await policyBackends(app, who(req))).map(b => ({ ...b, aliases: aliases.get(b.id) ?? [], configured: configured.has(b.id) })),
      groups: app.config.agents.groups.map(g => ({ id: g.id, name: g.name, size: g.items.length })),
      shortcuts: app.config.commands.shortcuts,
      match: app.config.commands.match,
      prefer: app.config.commands.prefer,
      conflicts: await commandConflicts(app, who(req)),
      ...(privateChat ? { privateChat } : {}),
    };
  }));
  const putAiSettings = async (field: "groups" | "policy", req: FastifyRequest) => {
    const next = structuredClone(app.config);
    if (field === "policy") next.agents.policy = q(policySchema, req.body);
    else {
      next.agents.groups = q(groupsSchema, req.body);
      next.agents.tiers = {};
      next.agents.routing.candidates = [];
    }
    const save = prepareConfigSave(next, app.home);
    validatePolicy({ config: save.candidate }, save.candidate.agents.policy);
    await checkCategoryRemoval(app, save.candidate.agents.policy);
    if (field === "groups") validateCommandNames(save.candidate, app.home, commandNames);
    await save.write();
    Object.assign(app.config, save.candidate);
    await audit(app, who(req), "settings.update", "settings", { changes: { ai: ["agents." + field] } });
    return { ok: true };
  };
  server.put("/api/ai/groups", async req => putAiSettings("groups", req));
  server.put("/api/ai/policy", async req => putAiSettings("policy", req));
  server.put("/api/ai/keys/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    if (!app.config.ai.providers.some((p) => p.id === id)) throw new HttpError(404, "没有这个提供方");
    const b = q(z.object({ key: z.string().trim().max(500).nullable() }), req.body);
    setKey(app.home, id, b.key || null);
    if (b.key) await freshModels(id);
    return aiView();
  });
  // ----------------------------------------------------------------- voice (core/voice.ts)
  // The question page's conversations; a plugin page has its own routes (plugins/http.ts).
  server.get("/api/voice", async () => (await import("../../kernel/base/media/voice.ts")).voiceStatus(app));
  server.post("/api/voice/realtime/secret", async () => (await import("../../kernel/base/media/voice.ts")).realtimeSecret(app, { kind: "chat" }));
  server.post("/api/voice/live/sdp", async (req) => {
    const b = q(z.object({ sdp: z.string().min(10).max(100_000) }), req.body);
    return (await import("../../kernel/base/media/voice.ts")).liveConnect(app, { kind: "chat" }, b.sdp);
  });
  server.post("/api/voice/transcribe", async (req) => {
    const b = q(z.object({ audio: z.string().min(1).max(30_000_000), mime: z.string().max(100).default("audio/webm") }), req.body);
    return { text: await (await import("../../kernel/base/media/voice.ts")).transcribe(app, Buffer.from(b.audio, "base64"), b.mime) };
  });
  server.post("/api/voice/tool", async (req) => {
    const b = q(z.object({ name: z.string(), args: z.unknown().optional(), space: z.string().default("personal") }), req.body);
    return (await import("../../kernel/base/media/voice.ts")).voiceTool(app, who(req), b.space, b.name, b.args ?? {});
  });
  server.get("/api/voice/sessions", async (req) => ({ sessions: await (await import("../../kernel/base/media/voice.ts")).listVoiceSessions(app, who(req)) }));
  server.post("/api/voice/sessions", async (req) => {
    const b = q(z.object({
      api: z.string().max(20),
      model: z.string().max(100),
      startedAt: z.string(),
      transcript: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(20_000) })).max(2000),
    }), req.body);
    return (await import("../../kernel/base/media/voice.ts")).saveVoiceSession(app, who(req), b);
  });

  server.get("/api/ai/decision/report", async (req) => {
    const b = q(z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }), req.query);
    return (await import("../../kernel/asks/decision-log.ts")).decisionReport(app, b);
  });
  registerDecisionRecordRoutes(server, app);
  registerDecisionPlanRoutes(server, app);

  server.post("/api/ai/policy/propose", async req => {
    const { startPolicyDraft, policyText } = await import("../../kernel/agent/prompt/ai-policy-proposal.ts");
    const { text } = q(z.object({ text: policyText }).strict(), req.body);
    return { runId: (await startPolicyDraft(app, text, who(req))).id };
  });

  // Settings → AI → 决策: the explicitly selected trial, or a question on the configured model.
  server.post("/api/ai/decision/test", async (req) => {
    const b = q(z.object({ provider: z.string().min(1).optional(), model: z.string().default(""), material: z.string().trim().min(1).max(20_000), question: z.string().trim().min(1).max(2000), options: z.array(z.string().trim().min(1).max(200)).max(20).default([]) }), req.body);
    const { decide } = await import("../../kernel/asks/decision.ts");
    const started = Date.now();
    const question = b.options.length >= 2
      ? { type: "choice" as const, instructions: b.question, options: Object.fromEntries(b.options.map((o) => [o, o])) }
      : { type: "yesno" as const, instructions: b.question };
    try {
      // One of the listed models tried on its own, or whichever the settings would ask.
      const only = b.provider ? { provider: b.provider, model: b.model } : undefined;
      const r = await decide(app, b.material, question, { task: "decision-test", only, probe: true });
      if (!r) throw new HttpError(400, (only ? await decisionStatus(app.config, only, app.home) : await categoryStatus(app.config, "decision", app.home)).detail);
      return { ...r, ms: Date.now() - started };
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(502, (e as Error).message);
    }
  });
  // Backends on a third party's key reach it through here (core/ai-relay.ts): the body as it came, the answer streamed back.
  await server.register(async (relay) => {
    relay.removeAllContentTypeParsers();
    relay.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 64 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    relay.route({ method: ["GET", "POST"], url: "/api/ai/relay/:provider/:backend/:format/*", handler: (req, reply) => relayRequest(app, req, reply) });
  });
  server.post("/api/ai/providers/:id/test", async (req) => {
    const p = app.config.ai.providers.find((x) => x.id === (req.params as { id: string }).id);
    if (!p) throw new HttpError(404, "没有这个提供方");
    const key = keyOf(p.id, app.home);
    // `models`: check only these (one just added on the page, maybe not saved yet), not the key and all its named models.
    const only = q(z.object({ models: z.array(z.string().min(1).max(200)).max(20).optional() }), req.body ?? {}).models;
    const r: { ok: boolean; detail: string; anthropicUrl?: string } = await testProvider(p, key);
    if (!r.ok) return r;
    await (await import("../../kernel/asks/decision.ts")).clearProviderPause(app, p.id);
    await freshModels(p.id);
    if (p.kind !== "openai-compatible" && p.kind !== "ark") return r;
    // A third party: find its Anthropic-shaped address (Claude Code needs one; Ark's is known) and call the backends' model once.
    if (p.kind === "openai-compatible" && !p.anthropicUrl && p.baseUrl) {
      const found = await findAnthropicUrl(p.baseUrl, key);
      if (found) r.anthropicUrl = found;
    }
    // The models the backends run on: those named (the first three), else the default the listing gave them.
    // One listed model name is tried as well while the named ones are all something else (endpoint IDs):
    // whether the key takes model names at all decides what the page offers (a refusal costs nothing).
    const named = providerModels(p);
    const cache = readModelCache(app.home)[p.id];
    const listedName = cache?.models.find((m) => (cache.info?.[m]?.type ?? "LLM").match(/LLM|VLM/) && cache.info?.[m]?.tools !== false);
    // Every named model is tried (a model past the first few was never checked, so its endpoint never showed what is behind it).
    const models = only?.length ? only : named.length ? named.slice(0, 20) : [keyedProfiles(app.config).find((k) => k.keyRef === p.id && k.model)?.model].filter((m): m is string => !!m);
    const probeName = !only?.length && listedName && !models.some((m) => cache?.models.includes(m)) ? listedName : undefined;
    if (!models.length && !probeName) return r;
    const at = providerFormats(p);
    const call = (model: string) => tryBackendModel({ model, baseUrl: at.openai?.url, anthropicUrl: at.anthropic?.url ?? r.anthropicUrl }, key, fetch, p.kind, { app, provider: p });
    const [tried, nameCheck] = await Promise.all([Promise.all(models.map((a) => dbTurn(() => call(a)))), probeName ? call(probeName) : Promise.resolve(null)]);
    const names = [...models, ...(probeName ? [probeName] : [])];
    const all = [...tried, ...(nameCheck ? [nameCheck] : [])];
    // Refused names: endpoint IDs only. A listed name that answered: names work. Neither: unknown.
    const endpointOnly = all.some((m) => m.endpointOnly) ? true : names.some((m, i) => all[i].ok && cache?.models.includes(m)) ? false : undefined;
    noteModelAccess(app.home, p.id, { endpointOnly, served: tried.flatMap((m, i) => (m.ok && m.served ? [[models[i], m.served] as [string, string]] : [])) });
    const notes = endpointOnly && !tried.some((m) => m.ok) ? ["这个 key 只能通过接入点调用：到提供方控制台（方舟是“在线推理”）建接入点，把 ep-… 填到“后端用的接入点”"] : [];
    const perModel = tried.map((m, i) => ({ model: models[i], ok: m.ok, detail: m.detail, ...(m.served ? { served: m.served } : {}) }));
    return { ...r, ok: tried.every((m) => m.ok) && (tried.length > 0 || !endpointOnly), detail: [r.detail, ...tried.map((m) => m.detail), ...notes].join("；"), endpointOnly, models: perModel };
  });
}
