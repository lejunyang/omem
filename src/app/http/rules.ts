import { dbRead } from "../../core/db.ts";
import { seqFilter, seqMap, seqSome } from "../../core/seq.ts";
import { ruleSummary } from "../../loops/rules/visibility.ts";
import type { RuleInput } from "../../loops/rules/types.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import { accessibleSpaces, getUser, OWNER } from "../../core/users.ts";
import { ruleAccess, requireRuleEdit, sharedRuleGrant } from "../../loops/rules/members/access.ts";
import { deleteOwnRule, ownOptions, ownRuleInput, ownRules, ownRuleUsage, saveOwnRule } from "../../loops/rules/members/personal.ts";
import { registerLarkWatchRoutes, registerRuleOptionsRoutes } from "./server.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerRuleRoutes(server: FastifyInstance, app: App) {
  // ------------------------------------------------------------------- rules
  const trial = z.object({ rule: z.record(z.string(), z.unknown()), chatId: z.string().optional(), days: z.number().optional(), ai: z.boolean().optional() });
  const ruleView = async (req: FastifyRequest) => {
    type Rule = import("../../loops/rules/types.ts").Rule;
    const spaces = await accessibleSpaces(app, who(req));
    const allowed = spaces && new Set(spaces);
    return {
      spaces, allowed, actor: who(req), access: (r: Rule) => ruleAccess(app, who(req), r, allowed),
      summary: ruleSummary,
    };
  };
  server.get("/api/rules", async (req) => {
    const o = q(z.object({ space: z.string().optional() }), req.query);
    const { listRules } = await import("../../loops/rules/store.ts");
    const { describe } = await import("../../loops/rules/conditions.ts");
    // Temporary wake-up rules are listed with the timed wakes (/api/wakes).
    const view = await ruleView(req);
    if (!await can(app, view.actor, "rules.view") &&
        !await seqSome(view.spaces ?? [], id => sharedRuleGrant(app, view.actor, id, false))) throw new HttpError(403, "没有看规则的权限");
    const rules = await seqFilter((await listRules(app,{spaces:view.spaces})).filter((r) => !r.temporary && (!o.space || !r.spaceId || r.spaceId === o.space)), async r => (await view.access(r)).view);
    const stats = await (await import("../../loops/rules/quiet-stats.ts")).ruleQuietStats(app, rules.map((r) => r.id));
    // A 持续跟进 rule lists the follow-up's space and the first line of what it is for (its settings are a 关注 row).
    const { getContext } = await import("../../loops/intake/listen.ts");
    const follow = async (r: (typeof rules)[number]) => {
      const c = r.origin && "kind" in r.origin ? await getContext(app, r.origin.contextId) : null;
      return c ? { follow: { spaceId: c.spaceId ?? "personal", note: c.note ?? "", spec: c.spec, status: c.status } } : {};
    };
    return seqMap(rules, async (r) => {
      const { days7, days30 } = stats.get(r.id)!;
      const { edit } = await view.access(r);
      return { canEdit: edit, ...(edit ? { ...r, conditionText: describe(r.conditions), ...await follow(r) } : view.summary(r)), quietStats: { days7, days30 } };
    });
  });
  server.get("/api/rules/personal", async req => ({ ...await ownRules(app, who(req)), options: await ownOptions(app, who(req)) }));
  server.get("/api/members/:id/rules", async req => ownRuleUsage(app, (await getUser(app, (req.params as { id: string }).id)).id));
  server.post("/api/rules/personal", async req => saveOwnRule(app, who(req), undefined, req.body, "user"));
  server.put("/api/rules/personal/:id", async req => saveOwnRule(app, who(req), (req.params as { id: string }).id, req.body, "user"));
  server.delete("/api/rules/personal/:id", async req => {
    await deleteOwnRule(app, who(req), (req.params as { id: string }).id);
    return { ok: true };
  });
  // Trying one checks it as saving does: nothing they could not save is looked up for them.
  server.post("/api/rules/personal/test", async req => {
    const { rule, ...opts } = q(trial, req.body);
    return (await import("../../loops/rules/engine.ts")).testRule(app, who(req), await ownRuleInput(app, who(req), rule), { ...opts, own: true });
  });
  server.post("/api/rules/personal/replay", async req => {
    const { oldRule, rule, ...opts } = q(trial.extend({ oldRule: z.string().min(1) }), req.body);
    return (await import("../../loops/rules/engine.ts")).replayRule(app, who(req), oldRule, await ownRuleInput(app, who(req), rule), { ...opts, own: true });
  });
  server.post("/api/rules/personal/draft", async req => {
    const b = q(z.object({ description: z.string().min(1).max(2000), current: z.record(z.string(), z.unknown()).optional() }), req.body);
    return (await import("../../loops/rules/members/draft.ts")).draftOwnRule(app, who(req), b.description, b.current);
  });
  // Wake-ups agents set for themselves: timed (queued runs) and on a message (temporary rules).
  server.get("/api/wakes", async req => (await import("../../loops/supervise/wakes.ts")).pendingWakes(app, await isOwner(app, who(req)) ? {} : { userId: who(req) }));
  registerLarkWatchRoutes(server, app);
  server.delete("/api/wakes/:id", async (req) => {
    await (await import("../../loops/supervise/wakes.ts")).cancelWake(app, (req.params as { id: string }).id, who(req));
    return { ok: true };
  });
  server.get("/api/rules/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const { getRule, listFirings } = await import("../../loops/rules/store.ts");
    const { describe } = await import("../../loops/rules/conditions.ts");
    const r = await getRule(app, id);
    const view = await ruleView(req);
    const { view: visible, edit, detail } = await view.access(r);
    if (!visible) throw new HttpError(404, "规则不存在");
    if (!edit) return { ...view.summary(r), canEdit: false };
    const { getMetric } = await import("../../context/metrics/metrics.ts");
    // A figure is for those who may see the metric, in the log too (the key: rules/omem-events.ts metricMoved).
    const seen = async (key: string) => {
      const metric = /^metric:([^@]+)@/.exec(key)?.[1];
      return !metric || await can(app, view.actor, "metrics.view", (await getMetric(app, metric))?.spaceId ?? "");
    };
    return { ...r, canEdit: true, conditionText: describe(r.conditions), firings: detail ? await seqFilter(await listFirings(app, id), (f) => seen(f.eventKey)) : [] };
  });
  // What a rule needs from Feishu (meetings: lark-cli and bot permissions), with links to fix the gaps.
  server.get("/api/rules/:id/permissions", async (req) => dbRead(async () => {
    const { getRule } = await import("../../loops/rules/store.ts");
    const rule = await getRule(app, (req.params as { id: string }).id);
    await requireRuleEdit(app, who(req), rule, (await ruleView(req)).allowed);
    return (await import("../../loops/rules/permissions.ts")).rulePermissions(app, rule);
  }));
  // Whose identity a rule may use (rules/run-as.ts): each listed person's answer, asking again, who can be listed.
  server.get("/api/rules/:id/run-as", async (req) => {
    const { getRule } = await import("../../loops/rules/store.ts");
    return (await import("../../loops/rules/run-as.ts")).runAsOf(app, await getRule(app, (req.params as { id: string }).id));
  });
  server.post("/api/rules/:id/run-as/:userId/ask", async (req) => {
    const p = req.params as { id: string; userId: string };
    const { getRule } = await import("../../loops/rules/store.ts");
    return (await import("../../loops/rules/run-as.ts")).reaskRunAs(app, await getRule(app, p.id), p.userId);
  });
  server.get("/api/rule-run-as-candidates", async () => {
    const { runAsBlocker } = await import("../../loops/rules/run-as.ts");
    const { listUsers } = await import("../../core/users.ts");
    return seqMap((await listUsers(app)).filter((u) => u.id !== OWNER && !u.disabledAt), async (u) => ({ id: u.id, name: u.name, blocker: await runAsBlocker(app, u.id) }));
  });
  server.get("/api/me/run-as", async (req) => (await import("../../loops/rules/run-as.ts")).myRunAs(app, who(req)));
  server.post("/api/me/run-as/:ruleId", async (req) => {
    const b = q(z.object({ grant: z.boolean() }), req.body);
    const { decideRunAs, myRunAs } = await import("../../loops/rules/run-as.ts");
    await decideRunAs(app, (req.params as { ruleId: string }).ruleId, who(req), b.grant, who(req));
    return myRunAs(app, who(req));
  });
  const saveWebRule = async (req: FastifyRequest<{ Body: import("../../loops/rules/store.ts").RuleSaveInput; Params: { id?: string } }>) => {
    // A 持续跟进 rule (situations/settings.ts): its name, on / off, sentence and start rule; owner only.
    if (req.params.id?.startsWith("situation:") && !await can(app, who(req), "rules.edit")) throw new HttpError(403, "需要实例规则编辑权");
    if (req.params.id?.startsWith("situation:")) return (await import("../../loops/situations/settings.ts")).saveSituationAsRule(app, who(req), req.params.id.slice(10), (req.body ?? {}) as Record<string, unknown>);
    const { saveRuleWithConfirmation } = await import("../../loops/rules/confirmation.ts");
    const input = req.params.id ? { ...req.body, id: req.params.id } : req.body;
    if (!input || (input.id !== undefined && typeof input.id !== "string")) throw new HttpError(400, "规则格式不对");
    return (await saveRuleWithConfirmation(app, input, who(req))).rule;
  };
  server.post("/api/rules", saveWebRule);
  server.put("/api/rules/:id", saveWebRule);
  server.delete("/api/rules/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    if (id.startsWith("situation:")) {
      if (!await can(app, who(req), "rules.edit")) throw new HttpError(403, "需要实例规则编辑权");
      await (await import("../../loops/situations/settings.ts")).deleteSituation(app, who(req), id.slice(10));
      return { ok: true };
    }
    const { getRule, deleteRule } = await import("../../loops/rules/store.ts");
    await requireRuleEdit(app, who(req), await getRule(app, id), (await ruleView(req)).allowed);
    await deleteRule(app, id);
    return { ok: true };
  });
  // The model writes a rule from the owner's words (nothing is saved); the page shows it to edit.
  server.post("/api/rules/draft", async (req) => {
    // `follow`: the rule is a 持续跟进 one (its id, or "new"): only what starts it is drafted, the action stays.
    const b = q(z.object({ description: z.string().min(1), current: z.record(z.string(), z.unknown()).optional(), follow: z.string().max(80).optional() }), req.body);
    return (await import("../../loops/rules/compile.ts")).draftRule(app, who(req), b.description, b.current as never, b.follow);
  });
  // Try a rule on recent captured messages without firing anything.
  server.post("/api/rules/test", async (req) => {
    const b = q(trial, req.body);
    return (await import("../../loops/rules/engine.ts")).testRule(app, who(req), b.rule as never, { chatId: b.chatId, days: b.days, ai: b.ai });
  });
  server.post("/api/rules/replay", async (req) => {
    const { oldRule, rule, ...opts } = q(trial.extend({ oldRule: z.union([z.string().min(1), trial.shape.rule]) }), req.body);
    return (await import("../../loops/rules/engine.ts")).replayRule(app, who(req), oldRule as string | RuleInput, rule as RuleInput, opts);
  });
  registerRuleOptionsRoutes(server, app);
  server.post("/api/rule-conversations", async (req) => {
    const { chatId } = q(z.object({ chatId: z.string().min(1) }), req.body);
    return (await import("../../loops/rules/destinations.ts")).ruleGroupConversation(app, chatId);
  });
}
