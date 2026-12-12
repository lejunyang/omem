import { ruleVisible, ruleSummary } from "../../loops/rules/visibility.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import { accessibleSpaces, OWNER } from "../../core/users.ts";
import { registerLarkWatchRoutes, registerRuleOptionsRoutes } from "./lark.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerRuleRoutes(server: FastifyInstance, app: App) {
  // ------------------------------------------------------------------- rules
  const ruleView = (req: FastifyRequest) => {
    type Rule = import("../../loops/rules/types.ts").Rule;
    const spaces = accessibleSpaces(app, who(req));
    const allowed = spaces && new Set(spaces);
    return {
      spaces, edit: can(app, who(req), "rules.edit"),
      visible: (rule: Rule) => ruleVisible(rule, allowed),
      summary: ruleSummary,
    };
  };
  server.get("/api/rules", async (req) => {
    const o = q(z.object({ space: z.string().optional() }), req.query);
    const { listRules } = await import("../../loops/rules/store.ts");
    const { describe } = await import("../../loops/rules/conditions.ts");
    // Temporary wake-up rules are listed with the timed wakes (/api/wakes).
    const view = ruleView(req);
    const rules = listRules(app,{spaces:view.spaces}).filter((r) => !r.temporary && (!o.space || !r.spaceId || r.spaceId === o.space)).filter(view.visible);
    const stats = await (await import("../../loops/rules/quiet-stats.ts")).ruleQuietStats(app, rules.map((r) => r.id));
    // A 持续跟进 rule lists the follow-up's space and the first line of what it is for (its settings are a 关注 row).
    const { getContext } = await import("../../loops/intake/listen.ts");
    const follow = (r: (typeof rules)[number]) => {
      const c = r.origin && "kind" in r.origin ? getContext(app, r.origin.contextId) : null;
      return c ? { follow: { spaceId: c.spaceId ?? "personal", note: c.note ?? "", spec: c.spec, status: c.status } } : {};
    };
    return rules.map((r) => {
      const { days7, days30 } = stats.get(r.id)!;
      return { ...(view.edit ? { ...r, conditionText: describe(r.conditions), ...follow(r) } : view.summary(r)), quietStats: { days7, days30 } };
    });
  });
  // 有人找你, listed last on the rules page: the default for messages looking for the owner that no rule took.
  server.get("/api/mentions", async (req) => {
    const { mentionUsage } = await import("../../loops/mentions/mentions.ts");
    const c = app.config.mentions;
    // What became of the drafted replies lately, and what the owner did themselves (mentions/reply-learn.ts).
    // With the kinds of chat whose drafts rest for now, the owner having answered those themselves (mentions/reply-ladder.ts).
    const replies = who(req) === OWNER ? { ...(await import("../../loops/mentions/reply-learn.ts")).replyStats(app), rests: (await import("../../loops/mentions/reply-ladder.ts")).replyRests(app) } : null;
    return { enabled: c.enabled, p2p: c.p2p, delayMinutes: c.delayMinutes, perDay: c.perDay, today: mentionUsage(app), replies };
  });
  // 还是继续拟 from the settings page: drafts again for a kind of chat whose drafts rest (mentions/reply-ladder.ts). Owner only (auth/routes.ts).
  server.post("/api/mentions/reply-rest/end", async (req) => {
    const kind = (req.body as { kind?: string } | undefined)?.kind;
    if (kind !== "group" && kind !== "p2p") throw new HttpError(400, "kind 只能是 group 或 p2p");
    return { ended: (await import("../../loops/mentions/reply-ladder.ts")).endReplyRest(app, "lark", kind) };
  });
  // Wake-ups agents set for themselves: timed (queued runs) and on a message (temporary rules).
  server.get("/api/wakes", async req => (await import("../../loops/supervise/wakes.ts")).pendingWakes(app, isOwner(app, who(req)) ? {} : { userId: who(req) }));
  registerLarkWatchRoutes(server, app);
  server.delete("/api/wakes/:id", async (req) => {
    await (await import("../../loops/supervise/wakes.ts")).cancelWake(app, (req.params as { id: string }).id, who(req));
    return { ok: true };
  });
  server.get("/api/rules/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const { getRule, listFirings } = await import("../../loops/rules/store.ts");
    const { describe } = await import("../../loops/rules/conditions.ts");
    const r = getRule(app, id);
    const view = ruleView(req);
    if (!view.visible(r)) throw new HttpError(404, "规则不存在");
    if (!view.edit) return view.summary(r);
    return { ...r, conditionText: describe(r.conditions), firings: listFirings(app, id) };
  });
  // What a rule needs from Feishu (meetings: lark-cli and bot permissions), with links to fix the gaps.
  server.get("/api/rules/:id/permissions", async (req) => {
    const { getRule } = await import("../../loops/rules/store.ts");
    return (await import("../../loops/rules/permissions.ts")).rulePermissions(app, getRule(app, (req.params as { id: string }).id));
  });
  // Whose identity a rule may use (rules/run-as.ts): each listed person's answer, asking again, who can be listed.
  server.get("/api/rules/:id/run-as", async (req) => {
    const { getRule } = await import("../../loops/rules/store.ts");
    return (await import("../../loops/rules/run-as.ts")).runAsOf(app, getRule(app, (req.params as { id: string }).id));
  });
  server.post("/api/rules/:id/run-as/:userId/ask", async (req) => {
    const p = req.params as { id: string; userId: string };
    const { getRule } = await import("../../loops/rules/store.ts");
    return (await import("../../loops/rules/run-as.ts")).reaskRunAs(app, getRule(app, p.id), p.userId);
  });
  server.get("/api/rule-run-as-candidates", async () => {
    const { runAsBlocker } = await import("../../loops/rules/run-as.ts");
    const { listUsers } = await import("../../core/users.ts");
    return listUsers(app).filter((u) => u.id !== OWNER && !u.disabledAt).map((u) => ({ id: u.id, name: u.name, blocker: runAsBlocker(app, u.id) }));
  });
  server.get("/api/me/run-as", async (req) => (await import("../../loops/rules/run-as.ts")).myRunAs(app, who(req)));
  server.post("/api/me/run-as/:ruleId", async (req) => {
    const b = q(z.object({ grant: z.boolean() }), req.body);
    const { decideRunAs, myRunAs } = await import("../../loops/rules/run-as.ts");
    decideRunAs(app, (req.params as { ruleId: string }).ruleId, who(req), b.grant, who(req));
    return myRunAs(app, who(req));
  });
  const saveWebRule = async (req: FastifyRequest<{ Body: import("../../loops/rules/store.ts").RuleSaveInput; Params: { id?: string } }>) => {
    // A 持续跟进 rule (situations/settings.ts): its name, on / off, sentence and start rule; owner only.
    if (req.params.id?.startsWith("situation:")) return (await import("../../loops/situations/settings.ts")).saveSituationAsRule(app, who(req), req.params.id.slice(10), (req.body ?? {}) as Record<string, unknown>);
    const { saveRuleWithConfirmation } = await import("../../loops/rules/confirmation.ts");
    const input = req.params.id ? { ...req.body, id: req.params.id } : req.body;
    // A member (rules.edit is granted per person, not per space) changes rules only where they can open the
    // space: neither a rule they cannot see, nor into a space they are not in (as save_rule checks).
    const view = ruleView(req);
    if (view.spaces) {
      const { findRule } = await import("../../loops/rules/store.ts");
      const prev = req.params.id ? findRule(app, req.params.id) : undefined;
      if (prev && !view.visible(prev)) throw new HttpError(404, "没有这条规则");
      if (input?.spaceId && !view.spaces.includes(input.spaceId)) throw new HttpError(403, `不能把规则放进空间 ${input.spaceId}：你不在这个空间里`);
    }
    return saveRuleWithConfirmation(app, input, who(req)).rule;
  };
  server.post("/api/rules", saveWebRule);
  server.put("/api/rules/:id", saveWebRule);
  server.delete("/api/rules/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    if (id.startsWith("situation:")) {
      await (await import("../../loops/situations/settings.ts")).deleteSituation(app, who(req), id.slice(10));
      return { ok: true };
    }
    (await import("../../loops/rules/store.ts")).deleteRule(app, id);
    return { ok: true };
  });
  // The model writes a rule from the owner's words (nothing is saved); the page shows it to edit.
  server.post("/api/rules/draft", async (req) => {
    // `follow`: the rule is a 持续跟进 one (its id, or "new"): only what starts it is drafted, the action stays.
    const b = q(z.object({ description: z.string().min(1), current: z.record(z.string(), z.unknown()).optional(), follow: z.string().max(80).optional() }), req.body);
    return (await import("../../loops/rules/compile.ts")).draftRule(app, b.description, b.current as never, b.follow);
  });
  // Try a rule on recent captured messages without firing anything.
  server.post("/api/rules/test", async (req) => {
    const b = q(z.object({ rule: z.record(z.string(), z.unknown()), chatId: z.string().optional(), days: z.number().optional(), ai: z.boolean().optional() }), req.body);
    return (await import("../../loops/rules/engine.ts")).testRule(app, b.rule as never, { chatId: b.chatId, days: b.days, ai: b.ai });
  });
  registerRuleOptionsRoutes(server, app);
  server.post("/api/rule-conversations", async (req) => {
    const { chatId } = q(z.object({ chatId: z.string().min(1) }), req.body);
    return (await import("../../loops/rules/destinations.ts")).ruleGroupConversation(app, chatId);
  });
}
