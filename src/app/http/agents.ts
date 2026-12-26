import { dbRead } from "../../core/db.ts";
import { seqMap } from "../../core/seq.ts";
import { ROLE_TOOLS, TOOL_GROUPS } from "../../agents/tool-help.ts";
import { existsSync } from "node:fs";
import { agentSpecSchema, splitFrontmatter, DEFAULT_SPEC_TOOLS, deleteAgentSpec, listAgentSpecs, readAgentSpec, readRaw, saveAgentSpec, saveRaw } from "../../kernel/agent/prompt/specs.ts";
import { listMcpServers, saveMcpServer, deleteMcpServer } from "../../kernel/agent/mcp-servers.ts";
import { testMcpServer } from "../../kernel/agent/mcp-test.ts";
import { customizeRole, followRoleSource, isBuiltinRole, listRoleStates, mergeRole, resetRole, roleTools, saveRoleOverride, setRoleFullAccess, setRoleMcp, setRoleTools } from "../../kernel/agent/prompt/builtin-roles.ts";
import { profileDetail, canReadProfileDetails } from "../../context/profiles/profiles.ts";
import { cachedProbe, cachedProbeViews, userProbe } from "../../loops/improve/probe.ts";
import { applyProposal, attachSkills, rejectProposal } from "../../context/profiles/proposals/apply.ts";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { listAgentProfiles, loadRole, profileFor } from "../../kernel/agent/run/runner.ts";
import { toolList } from "../../agents/tools.ts";
import type { App } from "../../core/app.ts";
import { roleGroups, saveConfig } from "../../core/config.ts";
import { HttpError } from "../../core/util.ts";
import { audit, can } from "../../kernel/identity/permissions.ts";
import { OWNER } from "../../core/users.ts";
import { q, who } from "../../kernel/http/request.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";

export function registerAgentSpecRoutes(server: FastifyInstance, app: App) {
  // ----------------------------------------------------------- agents & skills
  const memberSpec = ({ name, description, status, group, agent, model, effort, template }: ReturnType<typeof readAgentSpec>) =>
    ({ name, description, status, group, agent, model, effort, template });
  server.get("/api/agents", async req => {
    const specs = listAgentSpecs(app, { includeDrafts: true });
    const manage = await can(app, who(req), "agents.manage");
    return specs.map(spec => ({ ...(canReadProfileDetails(who(req)) ? spec : memberSpec(spec)), canEdit: manage,
      canDelete: manage && existsSync(join(app.libraryDir, "_agents", `${spec.name}.md`)) }));
  });
  // A spec with what it has learned (attached skills, its own memories, proposals, usage).
  server.get("/api/agents/:name", async (req) => {
    const name = (req.params as { name: string }).name;
    const spec = readAgentSpec(app, name);
    return canReadProfileDetails(who(req)) ? { ...spec, ...await profileDetail(app, name) } : memberSpec(spec);
  });
  // Built-in roles as profiles: the source version, the owner's copy, and the same learned view.
  const checkMcpNames = (names: string[]) => {
    const unknown = names.filter((name) => !app.config.mcp.servers[name]);
    if (unknown.length) throw new HttpError(400, `没有这些 MCP 服务：${unknown.join("、")}`);
  };
  server.get("/api/mcp", async () => {
    const specs = listAgentSpecs(app, { includeDrafts: true });
    const roles = listRoleStates(app);
    return { servers: listMcpServers(app).map((server) => ({ ...server, usedBy: [
      ...specs.filter((s) => s.mcpServers.includes(server.name)).map((s) => s.name),
      ...roles.filter((r) => r.overlay.mcp?.includes(server.name)).map((r) => r.name),
    ] })) };
  });
  server.put("/api/mcp/:name", async (req) => saveMcpServer(app, (req.params as { name: string }).name,
    q(z.object({ description: z.string().optional(), command: z.string().optional(), args: z.array(z.string()).optional(), url: z.string().optional(), readOnly: z.boolean().optional(), secrets: z.record(z.string(), z.string().nullable()).optional() }), req.body)));
  server.delete("/api/mcp/:name", async (req) => {
    await deleteMcpServer(app, (req.params as { name: string }).name);
    return { ok: true };
  });
  server.post("/api/mcp/:name/test", async (req) => testMcpServer(app, (req.params as { name: string }).name));
  server.put("/api/roles/:name/mcp", async (req) => setRoleMcp(app, (req.params as { name: string }).name,
    q(z.object({ servers: z.array(z.string()) }), req.body).servers));
  // The owner's pick of tools for a built-in role, in the profile syntax (group:<id>, -<name>, names); kept as an overlay.
  server.put("/api/roles/:name/tools", async (req) => setRoleTools(app, (req.params as { name: string }).name,
    q(z.object({ tools: z.array(z.string().max(120)).max(400) }), req.body).tools));
  server.get("/api/roles", async req => {
    // `group`: what the role is for (config.ts roleGroups), in the order the page lists the groups.
    const states = new Map(listRoleStates(app).map((r) => [r.name as string, r]));
    const roles = roleGroups.flatMap((g) => g.roles.flatMap((name) => { const r = states.get(name); return r ? [{ ...r, group: g.title }] : []; }));
    return canReadProfileDetails(who(req)) ? roles : roles.map(({ name, description, group }) => ({ name, description, group }));
  });
  // What a profile form offers: backends, omem tools (and which write), the default tool set of a spec.
  server.get("/api/profile-options", async (req) => dbRead(async () => {
    const userId = who(req);
    const profiles = await listAgentProfiles(app, userId);
    return {
      // The cached probe rides along so the form need not ask again (probe once, or "重新检测").
      backends: await seqMap(profiles.filter(p => p.pluginBackend?.available !== false), async (p) => ({ id: p.id, name: p.name ?? p.id, installed: p.installed, transport: p.transport, model: p.model, effort: p.effort, pluginBackend: p.pluginBackend, probe: await userProbe(app, userId, p.id) })),
      unavailableBackends: profiles.filter(p => p.pluginBackend?.available === false).map(({id,name,pluginBackend}) => ({id,name,pluginBackend})),
      globalDefaultBackend: app.config.agents.default || profiles.find((p) => p.installed)?.id || "",
      defaultBackend: await (async () => { try { return (await profileFor(app, "assistant", userId)).id; } catch { return ""; } })(),
      tools: toolList().map((t) => ({ name: t.name, description: t.description.split(/[。\n]/)[0], write: !!t.write, roleOnly: ROLE_TOOLS.includes(t.name) })),
      // The groups a profile's `tools` may name (`group:<id>`); a whole group never brings the roleOnly ones (tool-help.ts expandTools).
      toolGroups: TOOL_GROUPS.map((g) => ({ id: g.id, label: g.label, tools: g.tools })),
      defaultTools: DEFAULT_SPEC_TOOLS,
    };
  }));
  server.get("/api/roles/:name", async (req) => dbRead(async () => {
    const name = (req.params as { name: string }).name;
    if (!isBuiltinRole(name)) throw new HttpError(404, `没有内置角色 ${name}`);
    const r = loadRole(name, app);
    const summary = { name, description: r.description, defaults: { agent: app.config.agents.roles[name] ?? "", byBackend: app.config.agents.roleModels[name] ?? {} } };
    if (!canReadProfileDetails(who(req))) return summary;
    // A role a feature waits on until the owner picks its AI (replay-judge: nightly replay does not run without it).
    const notice = name === "replay-judge" ? (await (await import("../../loops/improve/replay.ts")).replayStatus(app)).notice : null;
    return { ...summary, tools: r.tools, writes: r.writes, modes: r.modes, body: r.body, notice, toolSet: roleTools(app, name), ...await profileDetail(app, name) };
  }));
  server.put("/api/roles/:name/defaults", async (req) => {
    const name = (req.params as { name: string }).name;
    if (!isBuiltinRole(name)) throw new HttpError(400, "未知内置角色");
    const b = q(z.object({ agent: z.string(), profile: z.string().min(1), model: z.string(), effort: z.string() }), req.body);
    const profiles = await listAgentProfiles(app, who(req));
    if (!profiles.some((p) => p.id === b.profile) || (b.agent && !profiles.some((p) => p.id === b.agent))) throw new HttpError(400, "后端不存在");
    const next = structuredClone(app.config);
    if (b.agent) next.agents.roles[name] = b.agent; else delete next.agents.roles[name];
    next.agents.roleModels[name] = { ...next.agents.roleModels[name], [b.profile]: { model: b.model.trim() || undefined, effort: b.effort.trim() || undefined } };
    await saveConfig(next, app.home); Object.assign(app.config, next);
    return { ok: true };
  });
  server.put("/api/roles/:name/full-access", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "完全访问只能由本人设置");
    return setRoleFullAccess(app, (req.params as { name: string }).name, q(z.object({ on: z.boolean() }), req.body).on);
  });
  server.put("/api/roles/:name", async (req) => saveRoleOverride(app, (req.params as { name: string }).name, q(z.object({ raw: z.string().min(1) }), req.body).raw, "user"));
  server.post("/api/roles/:name/customize", async req => {
    const raw = customizeRole(app, (req.params as { name: string }).name, "user");
    return canReadProfileDetails(who(req)) ? { raw } : { ok: true };
  });
  server.post("/api/roles/:name/reset", async (req) => resetRole(app, (req.params as { name: string }).name, "user"));
  server.post("/api/roles/:name/follow-source", async (req) => followRoleSource(app, (req.params as { name: string }).name, "user"));
  server.post("/api/roles/:name/merge", async (req) => {
    const name = (req.params as { name: string }).name;
    const r = mergeRole(app, name);
    if (!r.conflicts) return { merged: true, state: r.state };
    if (!moduleEnabled("profiles")) throw new HttpError(409, "档案复盘已关闭，有冲突的合并要打开后再做");
    const run = await (await import("../../context/profiles/profile-jobs.ts")).scheduleRoleMerge(app, name);
    return { merged: false, conflicts: r.conflicts, runId: run.id };
  });
  server.put("/api/profiles/:name/skills", async (req) => {
    const b = q(z.object({ add: z.array(z.string()).default([]), remove: z.array(z.string()).default([]) }), req.body);
    attachSkills(app, (req.params as { name: string }).name, b.add, b.remove, "user");
    return { ok: true };
  });
  // 进化: everything that changed how omem works, from every source, in one list (agents/evolution.ts). The owner's.
  server.get("/api/evolution", async (req) => {
    const f = q(z.object({ days: z.coerce.number().int().min(0).max(3650).optional(), profile: z.string().max(100).optional(), skill: z.string().max(100).optional() }), req.query);
    return (await import("../../loops/improve/evolution.ts")).listEvolution(app, f);
  });
  server.get("/api/evolution/:id", async (req) => (await import("../../loops/improve/evolution.ts")).evolutionDetail(app, (req.params as { id: string }).id));
  server.post("/api/evolution/:id/:action", async (req) => {
    const p = req.params as { id: string; action: string };
    return (await import("../../loops/improve/evolution.ts")).actOnEvolution(app, p.id, z.enum(["undo", "adopt", "reject"]).parse(p.action), who(req));
  });
  // A person's skill offered to the team may be adopted with another name, text or place, and declined with a word for them.
  server.post("/api/profile-proposals/:id/apply", async (req) => applyProposal(app, (req.params as { id: string }).id, who(req), (await import("../../context/profiles/proposals/store.ts")).shareChange.parse(req.body ?? {})));
  server.post("/api/profile-proposals/:id/reject", async (req) => rejectProposal(app, (req.params as { id: string }).id, who(req), z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {}).reason));
  server.post("/api/my/skills/:name/share", async (req) => {
    const b = q(z.object({ to: z.string().min(1), name: z.string().optional(), description: z.string().optional(), body: z.string().optional(), note: z.string().max(500).optional() }), req.body);
    return (await import("../../context/skills/skill-share.ts")).proposeShare(app, who(req), { source: (req.params as { name: string }).name, ...b }, null);
  });
  server.put("/api/agents/:name", async (req) => {
    const name = (req.params as { name: string }).name;
    const body = q(z.record(z.string(), z.unknown()), req.body);
    if (who(req) !== OWNER) {
      if (Object.keys(body).some(key => key !== "description" && key !== "status"))
        throw new HttpError(403, "成员只能修改档案说明和状态");
      return memberSpec(saveAgentSpec(app, { ...body, name }, "user"));
    }
    if (body.mcpServers !== undefined) checkMcpNames(q(z.array(z.string()), body.mcpServers));
    return saveAgentSpec(app, { ...body, name }, "user");
  });
  server.delete("/api/agents/:name", async (req) => {
    deleteAgentSpec(app, (req.params as { name: string }).name, "user");
    return { ok: true };
  });
  for (const kind of ["agent", "skill"] as const) {
    const path = `/api/library-files/${kind}/:name`;
    server.get(path, async req => ({ raw: readRaw(app, kind, (req.params as { name: string }).name) }));
    server.put(path, async req => {
      const { name } = req.params as { name: string };
      const { raw } = q(z.object({ raw: z.string().min(1) }), req.body);
      if (kind === "agent") checkMcpNames(agentSpecSchema.parse({ ...splitFrontmatter(raw).meta, name }).mcpServers);
      return saveRaw(app, kind, name, raw);
    });
  }
}

export function registerAgentCatalogRoutes(server: FastifyInstance, app: App) {
  server.post("/api/agents/:id/probe", async (req) => {
    const userId = who(req), body = q(z.object({ refresh: z.boolean().optional() }), req.body ?? {});
    if (userId !== OWNER && !await can(app, userId, "settings.ai.view") && !await can(app, userId, "settings.knowledge.view"))
      throw new HttpError(403, "没有查看后端的权限");
    if (userId !== OWNER && body.refresh) throw new HttpError(403, "重新检测后端只给本人");
    const { allProfiles } = await import("../../core/config.ts");
    const { probeProfile, saveProbe } = await import("../../loops/improve/probe.ts");
    const id = (req.params as { id: string }).id;
    const p = allProfiles(app.config).find((x) => x.id === id);
    if (!p) throw new HttpError(404, "没有这个 Agent 配置");
    if (p.transport === "doubao") {
      const probe = await probeProfile(p, app, userId);
      if (!probe.error) await saveProbe(app, id, probe, userId === OWNER ? undefined : userId);
      return probe;
    }
    if (userId !== OWNER) return { agent: id, ...((await cachedProbeViews(app, [id], userId)).get(id) ?? { models: [], efforts: [] }), cached: true, readOnly: true };
    const cached = p.keyModels ? null : await cachedProbe(app, id);
    if (cached && !body?.refresh) return { ...cached, cached: true };
    const probe = await probeProfile(p, app, userId);
    if (!probe.error) await saveProbe(app, id, probe);
    return probe;
  });

  // The npm adapter behind an ACP backend (src/kernel/agent/backends/adapter.ts), or the version a backend added from the
  // ACP registry was added at (agents/registry-update.ts): installed and newest version, and the install or
  // upgrade job running in the background (`?quick=1` skips asking for the newest version).
  server.get("/api/agents/:id/adapter", async (req) => dbRead(async () => {
    const { adapterStatus, hasAdapter, adapterJob, canInstall } = await import("../../kernel/agent/backends/adapter.ts");
    const id = (req.params as { id: string }).id;
    const owner = who(req) === OWNER;
    const job = owner ? adapterJob(id) : null;
    if ((req.query as { quick?: string }).quick) return { id, job, canInstall: owner && await canInstall(app, id) };
    const reg = await import("../../kernel/agent/backends/registry-update.ts");
    const npmAdapter = await hasAdapter(app, id), fromRegistry = !npmAdapter && reg.isRegistryBackend(app, id);
    if (!npmAdapter && !fromRegistry) return { id, package: null, job, canInstall: owner && await canInstall(app, id) };
    const status = fromRegistry ? await reg.registryStatus(app, id, !!(req.query as { fresh?: string }).fresh) : await adapterStatus(app, id);
    if (owner) return status;
    const { package: pkg, version, latest, upgradable } = status;
    return { id, package: pkg, version, latest, upgradable };
  }));
  server.post("/api/agents/:id/adapter/upgrade", async (req) => {
    const { upgradeBackend } = await import("../../kernel/agent/backends/registry-update.ts");
    const b = q(z.object({ version: z.string().max(40).optional() }), req.body ?? {});
    return { job: await upgradeBackend(app, (req.params as { id: string }).id, b.version) };
  });
  // This machine's own login to a backend (agents/machine-login.ts): state, start, the pasted code, cancel.
  // `:id` is the account backend (an ACP agent and its CLI fallback share it). Owner only (route rules).
  server.get("/api/agents/:id/machine-login", async (req) => dbRead(async () => {
    const m = await import("../../kernel/agent/accounts/machine-login.ts");
    const id = (req.params as { id: string }).id;
    return (req.query as { check?: string }).check ? m.checkMachineLogin(app, id) : m.machineLogin(app, id);
  }));
  server.post("/api/agents/:id/machine-login", async (req) => (await import("../../kernel/agent/accounts/machine-login.ts")).startMachineLogin(app, (req.params as { id: string }).id));
  server.post("/api/agents/:id/machine-login/input", async (req) => {
    const b = q(z.object({ text: z.string().min(1).max(4000) }), req.body ?? {});
    return (await import("../../kernel/agent/accounts/machine-login.ts")).sendMachineLoginInput(app, (req.params as { id: string }).id, b.text);
  });
  server.delete("/api/agents/:id/machine-login", async (req) => (await import("../../kernel/agent/accounts/machine-login.ts")).cancelMachineLogin(app, (req.params as { id: string }).id));
  // Another login of the owner's for a backend (agents/login-slots.ts): `:id` is the backend's source; removing takes `<source>#<n>`.
  server.post("/api/agents/:id/logins", async (req) => (await import("../../kernel/agent/accounts/login-slots.ts")).addLogin(app, (req.params as { id: string }).id, who(req)));
  server.delete("/api/agents/:id/logins", async (req) => (await import("../../kernel/agent/accounts/login-slots.ts")).removeLogin(app, (req.params as { id: string }).id, who(req)));
  server.post("/api/agents/:id/install", async (req) => {
    const { installAdapter } = await import("../../kernel/agent/backends/adapter.ts");
    return { job: await installAdapter(app, (req.params as { id: string }).id) };
  });

  // Per-role model/effort defaults: agents.roleModels[role][profileId] = { model, effort }.
  server.put("/api/agent-role-model", async (req) => {
    const { saveConfig } = await import("../../core/config.ts");
    const b = q(
      z.object({ role: z.string().min(1), profile: z.string().min(1), model: z.string().optional().nullable(), effort: z.string().optional().nullable() }),
      req.body,
    );
    const next = structuredClone(app.config);
    const byRole = new Map(Object.entries(next.agents.roleModels ?? {}));
    const byProfile = new Map(Object.entries(byRole.get(b.role) ?? {}));
    if (b.model === null && b.effort === null) byProfile.delete(b.profile);
    else
      byProfile.set(b.profile, {
        ...(byProfile.get(b.profile) ?? {}),
        ...(b.model === undefined ? {} : { model: b.model || undefined }),
        ...(b.effort === undefined ? {} : { effort: b.effort || undefined }),
      });
    byRole.set(b.role, Object.fromEntries(byProfile));
    next.agents.roleModels = Object.fromEntries(byRole);
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
    await audit(app, who(req), "settings.update", "settings", { changes: { ai: ["agents.roleModels"] } });
    return await can(app, who(req), "settings.ai.view") ? { roleModels: next.agents.roleModels } : { ok: true };
  });

  // Official ACP registry: agents beyond the built-in catalog, runnable via npx / uvx / a downloaded binary.
  server.get("/api/agent-registry", async (req) => dbRead(async () => {
    const { fetchRegistry, registryOptions } = await import("../../kernel/agent/backends/catalog.ts");
    const { registryAlias } = await import("../../setup.ts");
    const have = new Set((await listAgentProfiles(app, who(req))).filter((p) => p.installed).map((p) => p.id));
    return (await fetchRegistry()).map((a) => ({
      id: a.id,
      name: a.name,
      version: a.version,
      description: a.description,
      website: a.website ?? a.repository,
      // The registry's id for a built-in backend differs at times (claude-acp is claude).
      added: have.has(a.id) || have.has(registryAlias(a.id) ?? ""),
      ways: registryOptions(a).filter((o) => o.available).map((o) => o.kind),
    }));
  }));
  server.post("/api/agent-registry/:id", async (req) => {
    const { fetchRegistry } = await import("../../kernel/agent/backends/catalog.ts");
    const { addRegistryAgent } = await import("../../setup.ts");
    const id = (req.params as { id: string }).id;
    const b = q(z.object({ via: z.enum(["npx", "uvx", "binary"]).optional() }), req.body ?? {});
    const agent = (await fetchRegistry()).find((a) => a.id === id);
    if (!agent) throw new HttpError(404, `ACP 注册表里没有 ${id}`);
    const next = structuredClone(app.config);
    const profile = await addRegistryAgent(agent, next, app.home, b.via);
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
    await app.events.emit("sandbox.settings.saved");
    return { profile, agents: await listAgentProfiles(app, who(req)) };
  });
}
