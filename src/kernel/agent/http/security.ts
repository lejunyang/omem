import { currentRules, enforcedBy, saveOperationRules } from "../commands/operation-policy.ts";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { sep } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { tx, dbRead } from "../../../core/db.ts";
import { clearOperationFact, listOperationFacts, operationEffectSchema, operationFactSchema, operationPluginSchema, setOperationFact } from "../commands/operation-facts.ts";
import { protectedCommandsSchema } from "../../base/protected-commands.ts";
import { declaredPaths } from "../credentials/credential-registry.ts";
import { operationRulesSchema, egressSchema, ownSandboxSchema, fullAccessMode, saveConfig } from "../../../core/config.ts";
import { approverChoices, commandGateDir } from "../commands/command-gate.ts";
import { HttpError } from "../../../core/util.ts";
import { audit } from "../../identity/permissions.ts";
import { OWNER } from "../../../core/users.ts";
import { q, authOf, who } from "../../http/request.ts";

export function registerSecurityRoutes(server: FastifyInstance, app: App) {
  // conformance: the sandbox conformance matrix's last result (agents/sandbox-conformance.ts) and whether it is of the current fingerprint.
  server.get("/api/security/sandbox", async () => dbRead(async () => ({ ...await (await import("../run/own-run.ts")).sandboxStatus(app),
    conformance: await (await import("../sandbox/sandbox-conformance.ts")).conformanceStatus(app) })));
  server.post("/api/security/sandbox/conformance", async req => {
    const { namedReport, runConformance, conformanceStatus } = await import("../sandbox/sandbox-conformance.ts");
    (await import("../sandbox/sandbox.ts")).refreshSandboxSupport();
    await (await import("../sandbox/sandbox-recovery.ts")).recheckSandboxes(app, true);
    const report = await runConformance(app, { force: true });
    await audit(app, who(req), "sandbox.conformance.run", "security", { fingerprint: report.fingerprint, available: report.available });
    return await conformanceStatus(app) ?? { ...namedReport(report), stale: null };
  });
  server.get("/api/security/sandbox/grants", async () => {
    const { listGrants } = await import("../sandbox/sandbox-grants.ts");
    return { grants: await listGrants(app) };
  });
  server.delete("/api/security/sandbox/grants/:id", async req => {
    const { id } = req.params as { id: string };
    const { revokeGrant } = await import("../sandbox/sandbox-grants.ts");
    const grant = await revokeGrant(app, who(req), id);
    if (grant.askId) await import("../sandbox/sandbox-check.ts").then(m => m.checkGrantChange(app, grant))
      .catch(() => console.warn("[omem] 撤销授权后的沙箱预检失败"));
    return { grant };
  });
  server.delete("/api/security/sandbox/layers/:identity", async req => {
    const { identity } = req.params as { identity: string };
    const { homeStore, clearHomeLayer } = await import("../sandbox/sandbox-home.ts");
    const { canonical } = await import("../sandbox/own-sandbox.ts");
    clearHomeLayer(homeStore(canonical(app.home), canonical(homedir()), identity));
    await audit(app, who(req), "sandbox.layer.clear", identity);
    return { ok: true };
  });
  server.put("/api/security/sandbox", async req => {
    const { fullAccess, confirmAll, ...settings } = q(ownSandboxSchema.extend({
      fullAccess: fullAccessMode, confirmAll: z.boolean().optional(),
    }), req.body);
    const { normalizeSandbox } = await import("../sandbox/own-sandbox.ts");
    const { sandboxStatus } = await import("../run/own-run.ts");
    let ownSandbox;
    try {
      // The mode can still be saved on a machine without the sandbox (it travels with the config); its directories cannot be checked there.
      if (sep !== "/" && (settings.writable.length || settings.hidden.length || settings.loginPaths?.length)) throw new Error("沙箱只在 Linux 上有，这台机器上配不了目录");
      ownSandbox = normalizeSandbox({ ...app.config.agents.ownSandbox, ...settings }, homedir(), app.home);
    } catch (e) { throw new HttpError(400, (e as Error).message); }
    const next = { ...app.config, agents: { ...app.config.agents, ownSandbox, fullAccess } };
    const status = await saveConfig(next, app.home, async candidate => {
      if ((fullAccess === "all" || candidate.agents.fullAccess === "all") && confirmAll !== true)
        throw new HttpError(400, "完全访问选 all 需要明确确认 confirmAll");
      try {
        const dirs = normalizeSandbox(candidate.agents.ownSandbox, homedir(), app.home);
        for (const path of dirs.writable) if (!statSync(path, { throwIfNoEntry: false })?.isDirectory())
          throw new Error("可写目录需要先在本机建好：" + path);
        for (const path of dirs.hidden) if (existsSync(path) && !statSync(path).isDirectory())
          throw new Error("隐藏项必须是目录：" + path);
        return await sandboxStatus(app, candidate);
      } catch (e) { throw new HttpError(400, (e as Error).message); }
    });
    Object.assign(app.config, next);
    await audit(app, who(req), "sandbox.settings", "security", { ...next.agents.ownSandbox, fullAccess: next.agents.fullAccess });
    // The sandbox settings are part of the conformance matrix's fingerprint: run it again for the new ones.
    const conformance = await import("../sandbox/sandbox-conformance.ts");
    (await import("../sandbox/sandbox-recovery.ts")).clearSandboxFaults(app);
    await app.events.emit("sandbox.settings.saved");
    return { ...status, conformance: await conformance.conformanceStatus(app) };
  });
  const requireProtectedCommandOwner = (req: FastifyRequest) => {
    if (who(req) !== OWNER || authOf(req)?.via === "local") throw new HttpError(403, "请以本人身份登录后登记受保护命令");
  };
  server.get("/api/security/protected-commands", async req => {
    requireProtectedCommandOwner(req);
    return { commands: app.config.security.protectedCommands };
  });
  server.put("/api/security/protected-commands", async req => {
    requireProtectedCommandOwner(req);
    const { commands } = q(z.object({ commands: protectedCommandsSchema }).strict(), req.body);
    const next = { ...app.config, security: { ...app.config.security, protectedCommands: commands } };
    await saveConfig(next, app.home, candidate => {
      try { declaredPaths(app, candidate.security.protectedCommands); }
      catch (err) { throw new HttpError(400, (err as Error).message); }
    });
    Object.assign(app.config, next);
    commandGateDir(app);
    await audit(app, who(req), "command.protected.settings", "security", { commands: commands.map(c => c.name) });
    await app.events.emit("sandbox.settings.saved");
    return { commands: app.config.security.protectedCommands };
  });
  server.get("/api/security/egress", async () => (await import("../egress/egress-run.ts")).egressStatus(app));
  server.put("/api/security/egress", async req => {
    const egress = q(egressSchema.strict(), req.body);
    const next = { ...app.config, security: { ...app.config.security, egress } };
    await saveConfig(next,app.home);
    Object.assign(app.config,next);
    await audit(app,who(req),"egress.settings","security",{ mode:egress.mode });
    await app.events.emit("sandbox.settings.saved");
    return egress;
  });
  const rulesView = () => {
    const points = enforcedBy();
    return { enforcedBy: points, rules: currentRules(app).map(r => ({ ...r, enforcedBy: points[r.match.kind] })) };
  };
  server.get("/api/security/operation-rules", async () => rulesView());
  server.put("/api/security/operation-rules", async (req) => {
    const b = q(z.object({ rules: operationRulesSchema }), req.body);
    const existing = new Map(currentRules(app).map(r => [r.id, r]));
    // Host-issued grants cannot be recreated by an old settings draft after revocation.
    const rules = b.rules.filter(r => !/^(browser-skill|browser)\//.test(r.id) || existing.has(r.id));
    // Older settings clients rebuild every rule and omit the presence setting.
    const askWhenPresent = new Set(currentRules(app).filter(r => r.whenPresent === "ask").map(r => r.id));
    const skillScopes = new Map(currentRules(app).filter(r => r.scope?.skill).map(r => [r.id, r.scope!.skill!]));
    await saveOperationRules(app, rules.map(rule =>
      ({ ...rule,
        ...(rule.match.kind === "http" && rule.whenPresent === undefined && askWhenPresent.has(rule.id) ? { whenPresent: "ask" as const } : {}),
        ...(rule.scope?.skill === undefined && skillScopes.has(rule.id) ? { scope: { ...rule.scope, skill: skillScopes.get(rule.id)! } } : {}),
      })));
    commandGateDir(app);
    await audit(app, who(req), "operation.rules", "security", { count: rules.length });
    await app.events.emit("sandbox.settings.saved");
    return rulesView();
  });
  server.get("/api/security/operation-facts", async req => {
    if (who(req) !== OWNER) throw new HttpError(403, "操作认定只有本人能查看");
    const filters = q(z.object({ plugin: operationPluginSchema.optional(), effect: operationEffectSchema.or(z.literal("pending")).optional() }), req.query);
    return { facts: await listOperationFacts(app, who(req), filters) };
  });
  server.put("/api/security/operation-facts", async req => {
    if (who(req) !== OWNER) throw new HttpError(403, "操作认定只有本人能修改");
    const { facts } = q(z.object({ facts: z.array(operationFactSchema) }).strict(), req.body);
    await tx(app.db, async () => {
      for (const fact of facts) {
        if (fact.effect === null) await clearOperationFact(app, who(req), { plugin: fact.plugin, op: fact.op });
        else await setOperationFact(app, who(req), fact);
      }
    });
    return { facts: await listOperationFacts(app, who(req)) };
  });

  // The command rules: the owner's own, never an agent's (no tool writes them).
  server.get("/api/security/command-rules", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "命令规则只有本人能看和改");
    return { rules: app.config.security.commandRules, approvers: await approverChoices(app), platform: process.platform };
  });
}
