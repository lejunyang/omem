import { z } from "zod";
import { memberCapabilities } from "../capabilities.ts";
import type { FastifyInstance } from "fastify";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { delegateSpaces, delegationBlocked, globalPerms, requirePerm, spacesWith } from "../permissions.ts";
import { listShares, readShare, revokeShare } from "../shares.ts";
import { accessibleSpaces, getUser, nameForOthers, OWNER } from "../../../core/users.ts";
import { authOf, q, who } from "../../http/request.ts";

export function registerAccountRoutes(server: FastifyInstance, app: App) {
  // ------------------------------------------------------------------- shares
  server.get("/api/share/:token", async (req, reply) => {
    reply.header("cache-control", "no-store").header("x-robots-tag", "noindex").header("referrer-policy", "no-referrer");
    const share = readShare(app, (req.params as { token: string }).token);
    if (!share) return reply.status(404).send({ error: "这个分享链接无效、已撤销或已过期" });
    return { ...share, timezone: app.config.timezone };
  });
  server.get("/api/shares", async (req) => ({ shares: listShares(app, who(req)), webUrl: !!app.config.webUrl?.trim(), expiryDays: app.config.shares.expiryDays }));
  server.delete("/api/shares/:id", async (req) => {
    revokeShare(app, (req.params as { id: string }).id, who(req));
    return { ok: true };
  });
  server.get("/api/me/sessions/settings", async req => {
    const { space } = q(z.object({ space: z.string().min(1).optional() }), req.query);
    const userId = who(req);
    if (space) requirePerm(app, userId, "space.read", space);
    return (await import("../../agent/session/turn-others.ts")).sessionOthersSettings(app, userId, space);
  });
  server.put("/api/me/sessions/settings", async req => (await import("../../agent/session/turn-others.ts")).saveSessionOthers(app, who(req), req.body));

  server.get("/api/me", async (req) => {
    const u = getUser(app, who(req));
    // What the page may offer: global permissions, and the spaces this person writes or manages.
    const { caps, spaceCaps, ownSpaceCaps } = memberCapabilities(app, u.id);
    const { memberTelemetry } = await import("../../modules/plugins/telemetry/telemetry-members.ts");
    const delegates = delegateSpaces(app, u.id);
    // Built-in modules that are off here (kernel/modules): the page hides their entries.
    const modulesOff = (await import("../../modules/host.ts")).disabledModuleIds();
    // Their own rules stay listed after the permission for them is taken back (loops/rules/members/personal.ts).
    const ownRules = !!one(app.db, "select 1 from rules where user_id = ? limit 1", u.id);
    return { ...u, modulesOff, ownRules, telemetry: memberTelemetry(app, u.id), ownerName: nameForOthers(app, OWNER), caps, spaceCaps, ownSpaceCaps, spaces: accessibleSpaces(app, u.id), perms: globalPerms(app, u.id), writes: spacesWith(app, u.id, "memory.write"), wiki: spacesWith(app, u.id, "wiki.write"), manages: spacesWith(app, u.id, "space.manage"), delegates, delegateBlocked: delegates?.length ? delegationBlocked(app, u.id) : null, via: authOf(req)?.via ?? "local", restricted: !!authOf(req)?.restricted, timezone: app.config.timezone };
  });
}
