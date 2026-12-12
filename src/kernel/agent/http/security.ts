import { randomUUID as operationId } from "node:crypto";
import { currentRules, enforcedBy, saveOperationRules } from "../../../agents/operation-policy.ts";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { sep } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { tx } from "../../../core/db.ts";
import { clearOperationFact, listOperationFacts, operationEffectSchema, operationFactSchema, operationPluginSchema, setOperationFact } from "../../../agents/operation-facts.ts";
import { protectedCommandsSchema } from "../../../core/protected-commands.ts";
import { declaredPaths } from "../../../agents/credential-registry.ts";
import { legacyCommand, migrateCommands, operationRulesSchema, commandRuleSchema, egressSchema, ownSandboxSchema, fullAccessMode, saveConfig } from "../../../core/config.ts";
import { approverChoices, commandGateDir } from "../../../agents/command-gate.ts";
import { HttpError } from "../../../core/util.ts";
import { audit } from "../../../auth/permissions.ts";
import { OWNER } from "../../../core/users.ts";
import { q, authOf, who } from "../../http/request.ts";

export function registerSecurityRoutes(server: FastifyInstance, app: App) {
  // conformance: the sandbox conformance matrix's last result (agents/sandbox-conformance.ts) and whether it is of the current fingerprint.
  server.get("/api/security/sandbox", async () => ({ ...(await import("../../../agents/own-run.ts")).sandboxStatus(app),
    conformance: (await import("../../../agents/sandbox-conformance.ts")).conformanceStatus(app) }));
  server.post("/api/security/sandbox/conformance", async req => {
    const { namedReport, runConformance } = await import("../../../agents/sandbox-conformance.ts");
    const report = await runConformance(app, { force: true });
    audit(app, who(req), "sandbox.conformance.run", "security", { fingerprint: report.fingerprint, available: report.available });
    // Just run on the current fingerprint: not stale.
    return { ...namedReport(report), stale: false };
  });
  server.get("/api/security/sandbox/grants", async () => {
    const { listGrants } = await import("../../../agents/sandbox-grants.ts");
    return { grants: listGrants(app) };
  });
  server.delete("/api/security/sandbox/grants/:id", async req => {
    const { id } = req.params as { id: string };
    const { revokeGrant } = await import("../../../agents/sandbox-grants.ts");
    const grant = revokeGrant(app, who(req), id);
    return { grant };
  });
  server.delete("/api/security/sandbox/layers/:identity", async req => {
    const { identity } = req.params as { identity: string };
    const { homeStore, clearHomeLayer } = await import("../../../agents/sandbox-home.ts");
    const { canonical } = await import("../../../agents/own-sandbox.ts");
    clearHomeLayer(homeStore(canonical(app.home), canonical(homedir()), identity));
    audit(app, who(req), "sandbox.layer.clear", identity);
    return { ok: true };
  });
  server.put("/api/security/sandbox", async req => {
    const { fullAccess, confirmAll, ...settings } = q(ownSandboxSchema.extend({
      fullAccess: fullAccessMode, confirmAll: z.boolean().optional(),
    }), req.body);
    const { normalizeSandbox } = await import("../../../agents/own-sandbox.ts");
    const { sandboxStatus } = await import("../../../agents/own-run.ts");
    let ownSandbox;
    try {
      // The mode can still be saved on a machine without the sandbox (it travels with the config); its directories cannot be checked there.
      if (sep !== "/" && (settings.writable.length || settings.hidden.length || settings.loginPaths?.length)) throw new Error("沙箱只在 Linux 上有，这台机器上配不了目录");
      ownSandbox = normalizeSandbox({ ...app.config.agents.ownSandbox, ...settings }, homedir(), app.home);
    } catch (e) { throw new HttpError(400, (e as Error).message); }
    const next = { ...app.config, agents: { ...app.config.agents, ownSandbox, fullAccess } };
    const status = saveConfig(next, app.home, candidate => {
      if ((fullAccess === "all" || candidate.agents.fullAccess === "all") && confirmAll !== true)
        throw new HttpError(400, "完全访问选 all 需要明确确认 confirmAll");
      try {
        const dirs = normalizeSandbox(candidate.agents.ownSandbox, homedir(), app.home);
        for (const path of dirs.writable) if (!statSync(path, { throwIfNoEntry: false })?.isDirectory())
          throw new Error("可写目录需要先在本机建好：" + path);
        for (const path of dirs.hidden) if (existsSync(path) && !statSync(path).isDirectory())
          throw new Error("隐藏项必须是目录：" + path);
        return sandboxStatus(app, candidate);
      } catch (e) { throw new HttpError(400, (e as Error).message); }
    });
    Object.assign(app.config, next);
    audit(app, who(req), "sandbox.settings", "security", { ...next.agents.ownSandbox, fullAccess: next.agents.fullAccess });
    // The sandbox settings are part of the conformance matrix's fingerprint: run it again for the new ones.
    const conformance = await import("../../../agents/sandbox-conformance.ts");
    void conformance.refreshConformance(app).catch(e => console.warn("[omem] 改沙箱设置后重跑兼容矩阵失败：" + e.message));
    return { ...status, conformance: conformance.conformanceStatus(app) };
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
    saveConfig(next, app.home, candidate => {
      try { declaredPaths(app, candidate.security.protectedCommands); }
      catch (err) { throw new HttpError(400, (err as Error).message); }
    });
    Object.assign(app.config, next);
    commandGateDir(app);
    audit(app, who(req), "command.protected.settings", "security", { commands: commands.map(c => c.name) });
    return { commands: app.config.security.protectedCommands };
  });
  server.get("/api/security/egress", async () => (await import("../../../agents/egress-run.ts")).egressStatus(app));
  server.put("/api/security/egress", async req => {
    const egress = q(egressSchema.strict(), req.body);
    const next = { ...app.config, security: { ...app.config.security, egress } };
    saveConfig(next,app.home);
    Object.assign(app.config,next);
    audit(app,who(req),"egress.settings","security",{ mode:egress.mode });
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
    saveOperationRules(app, rules.map(rule =>
      ({ ...rule,
        ...(rule.match.kind === "http" && rule.whenPresent === undefined && askWhenPresent.has(rule.id) ? { whenPresent: "ask" as const } : {}),
        ...(rule.scope?.skill === undefined && skillScopes.has(rule.id) ? { scope: { ...rule.scope, skill: skillScopes.get(rule.id)! } } : {}),
      })));
    commandGateDir(app);
    audit(app, who(req), "operation.rules", "security", { count: rules.length });
    return rulesView();
  });
  server.get("/api/security/operation-facts", async req => {
    if (who(req) !== OWNER) throw new HttpError(403, "操作认定只有本人能查看");
    const filters = q(z.object({ plugin: operationPluginSchema.optional(), effect: operationEffectSchema.or(z.literal("pending")).optional() }), req.query);
    return { facts: listOperationFacts(app, who(req), filters) };
  });
  server.put("/api/security/operation-facts", async req => {
    if (who(req) !== OWNER) throw new HttpError(403, "操作认定只有本人能修改");
    const { facts } = q(z.object({ facts: z.array(operationFactSchema) }).strict(), req.body);
    tx(app.db, () => {
      for (const fact of facts) {
        if (fact.effect === null) clearOperationFact(app, who(req), { plugin: fact.plugin, op: fact.op });
        else setOperationFact(app, who(req), fact);
      }
    });
    return { facts: listOperationFacts(app, who(req)) };
  });

  // The command rules: the owner's own, never an agent's (no tool writes them).
  server.get("/api/security/command-rules", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "命令规则只有本人能看和改");
    return { rules: app.config.security.commandRules, approvers: approverChoices(app), platform: process.platform };
  });
  server.put("/api/security/command-rules", async (req) => {
    if (who(req) !== OWNER) throw new HttpError(403, "命令规则只有本人能看和改");
    const b = q(z.object({ rules: z.array(commandRuleSchema).max(200) }), req.body);
    const incoming = migrateCommands(b.rules);
    const next = currentRules(app).flatMap(r => {
      if (!legacyCommand(r)) return [r];
      const replacement = incoming.shift();
      return replacement ? [{ ...replacement, id: r.id }] : [];
    });
    saveOperationRules(app, [...next, ...incoming.map(r => ({ ...r, id: operationId() }))]);
    commandGateDir(app);
    audit(app, who(req), "command.rules", "security", { count: b.rules.length });
    return { rules: app.config.security.commandRules };
  });
}
