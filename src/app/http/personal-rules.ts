import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { authOf, q } from "../../kernel/http/request.ts";
import { registerPersonalItemRules, usePersonalRule, type Operation } from "../../loops/rules/personal/live.ts";
import { liveRuleName, selector, targetStates } from "../../loops/rules/personal/live-store.ts";

const base = "/api/spaces/:id/personal-rules";
const scope = z.object({ id: selector });
const rule = scope.extend({ ruleId: selector });
const preference = z.strictObject({ name: liveRuleName, statuses: targetStates });
const revision = z.number().int().min(1).max(2147483646);

export function registerPersonalRuleRoutes(server: FastifyInstance, app: App) {
  registerPersonalItemRules();
  server.addHook("onRequest", async (req, reply) => {
    if (req.routeOptions.url?.startsWith(base)) reply.header("Cache-Control", "no-store");
  });
  const handle = (req: FastifyRequest, input: Operation) =>
    usePersonalRule(app, authOf(req), q(scope, req.params).id, input);

  server.get(base, req => handle(req, { op: "list" }));
  server.post(base, req => {
    const { itemId, ...preferences } = q(preference.extend({ itemId: selector }), req.body);
    return handle(req, { op: "create", itemId, preferences });
  });
  server.put(base + "/:ruleId", req => {
    const { revision: rev, ...preferences } = q(preference.extend({ revision, enabled: z.boolean() }), req.body);
    return handle(req, { op: "update", id: q(rule, req.params).ruleId, revision: rev, preferences });
  });
  server.delete(base + "/:ruleId", req => handle(req, {
    op: "delete", id: q(rule, req.params).ruleId, revision: q(z.strictObject({ revision }), req.body).revision,
  }));
  server.get(base + "/policy", req => handle(req, { op: "policy" }));
  server.put(base + "/policy", req => handle(req, { op: "policy", allowed: q(z.strictObject({ allowed: z.boolean() }), req.body).allowed }));
  server.get(base + "/inbox", req => handle(req, { op: "inbox" }));
  server.delete(base + "/inbox", req => handle(req, { op: "clear" }));
  server.post(base + "/inbox/:receipt/ack", req => handle(req, {
    op: "ack", id: q(scope.extend({ receipt: selector }), req.params).receipt,
  }));
}
