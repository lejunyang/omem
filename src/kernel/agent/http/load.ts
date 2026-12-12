import { networkInterfacesView, networkPoliciesView, pollNetworkPolicies, refreshNetworkPolicies } from "../../../agents/network-policy.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { configSchema, networkPolicySchema, saveConfig } from "../../../core/config.ts";
import { HttpError } from "../../../core/util.ts";
import { audit } from "../../../auth/permissions.ts";
import { OWNER } from "../../../core/users.ts";
import { q, who, ownerOnly } from "../../http/request.ts";

export function registerAgentLoadRoutes(server: FastifyInstance, app: App) {
  server.get("/api/agents/session-cleanup/failures", async () => {
    const { failedSessionCleanups } = await import("../../../agents/session-cleanup.ts");
    return { failures: failedSessionCleanups(app) };
  });
  server.post("/api/agents/session-cleanup/retry", async (req) => {
    const { backendKey, sessionId } = q(z.object({ backendKey: z.string().min(1), sessionId: z.string().min(1) }), req.body);
    const { retryFailedSessionCleanup } = await import("../../../agents/session-cleanup.ts");
    if (!retryFailedSessionCleanup(app, backendKey, sessionId)) throw new HttpError(404, "找不到这条已停止重试的清理记录");
    return { queued: true };
  });
  // Models in use now against their limits, and how each did in the last 7 days.
  // Network conditions are local owner settings; interface names and affected runs stay private.
  networkPoliciesView(app);
  server.get("/api/agents/network-policies", async (req) => {
    ownerOnly(req);
    return { policies: app.config.agents.networkPolicies, states: networkPoliciesView(app), interfaces: networkInterfacesView() };
  });
  server.put("/api/agents/network-policies", async (req) => {
    ownerOnly(req);
    const b = q(z.object({ policies: z.array(networkPolicySchema).max(50) }), req.body);
    const next = q(configSchema, { ...app.config, agents: { ...app.config.agents, networkPolicies: b.policies } });
    saveConfig(next, app.home);
    Object.assign(app.config, next);
    await pollNetworkPolicies(app);
    audit(app, who(req), "agents.network-policies", "settings", { count: b.policies.length });
    return { policies: app.config.agents.networkPolicies, states: networkPoliciesView(app), interfaces: networkInterfacesView() };
  });
  server.post("/api/agents/network-policies/:id/check", async (req) => {
    ownerOnly(req);
    const id = (req.params as { id: string }).id;
    if (!app.config.agents.networkPolicies.some((p) => p.id === id)) throw new HttpError(404, "没有这份网络条件");
    return { states: await refreshNetworkPolicies(app, id, true) };
  });
  server.get("/api/agents/load", async (req) => {
    const c = await import("../../../agents/capacity.ts");
    if (who(req) !== OWNER) return { now: c.loadReport(app, who(req)), recent: c.recentStats(app) };
    const q = await import("../../../agents/quota.ts");
    const quota = (await q.quotaProfiles(app)).map((p) => ({ profile: p.id, name: p.name ?? p.id, ...(q.quotaView(app, p) ?? { source: c.sourceOf(p), plan: null, readAt: null, windows: [] }) }));
    // Daily caps the owner set per model, with today's count so far.
    const specs = (await import("../../../core/config.ts")).allProfiles(app.config);
    const daily = app.config.agents.capacity.limits.flatMap((l) => {
      const p = specs.find((x) => x.id === l.profile);
      return p && l.model && l.perDay !== undefined ? [{ profile: l.profile, model: l.model, perDay: l.perDay, used: c.usedToday(app, { ...p, model: l.model }) }] : [];
    });
    return { now: c.loadReport(app), recent: c.recentStats(app), outOfQuota: c.outOfQuotaList(app), quota, daily, queue: c.queueReport(app) };
  });
  // Read the plan limits of every account now (Codex app-server, Claude /usage).
  server.post("/api/agents/quota/refresh", async () => {
    const q = await import("../../../agents/quota.ts");
    await Promise.all((await q.quotaProfiles(app)).map((p) => q.refreshQuota(app, p, 0)));
    return { ok: true };
  });
  // The owner says an account has quota again (bought credits): use it before the reset time.
  server.delete("/api/agents/quota/:source", async (req) => {
    (await import("../../../agents/capacity.ts")).clearOutOfQuota(app, (req.params as { source: string }).source);
    return { ok: true };
  });
}
