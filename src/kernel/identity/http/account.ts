import { z } from "zod";
import { memberCapabilities } from "../capabilities.ts";
import type { FastifyInstance } from "fastify";
import type { App } from "../../../core/app.ts";
import { one, dbTurn } from "../../../core/db.ts";
import { delegateSpaces, delegationBlocked, globalPerms, requirePerm, spacesWith } from "../permissions.ts";
import { readShare, revokeShare, sharePage } from "../shares.ts";
import { accessibleSpaces, getUser, nameForOthers, OWNER } from "../../../core/users.ts";
import { authOf, q, who } from "../../http/request.ts";

export function registerAccountRoutes(server: FastifyInstance, app: App) {
  // ------------------------------------------------------------------- shares
  server.get("/api/share/:token", async (req, reply) => dbTurn(async () => {
    reply.header("cache-control", "no-store").header("x-robots-tag", "noindex").header("referrer-policy", "no-referrer");
    const share = await readShare(app, (req.params as { token: string }).token);
    if (!share) return reply.status(404).send({ error: "这个分享链接无效、已撤销或已过期" });
    return { ...share, timezone: app.config.timezone };
  }));
  server.get("/api/shares", async (req) => {
    const { cursor } = q(z.object({ cursor: z.string().min(1).max(128).optional() }), req.query);
    return { ...await sharePage(app, who(req), cursor), webUrl: !!app.config.webUrl?.trim(), expiryDays: app.config.shares.expiryDays };
  });
  server.delete("/api/shares/:id", async (req) => {
    await revokeShare(app, (req.params as { id: string }).id, who(req));
    return { ok: true };
  });
  server.get("/api/me/sessions/settings", async req => {
    const { space } = q(z.object({ space: z.string().min(1).optional() }), req.query);
    const userId = who(req);
    if (space) await requirePerm(app, userId, "space.read", space);
    return (await import("../../agent/session/turn-others.ts")).sessionOthersSettings(app, userId, space);
  });
  server.put("/api/me/sessions/settings", async req => (await import("../../agent/session/turn-others.ts")).saveSessionOthers(app, who(req), req.body));

  server.get("/api/me", async (req) => {
    const u = await getUser(app, who(req));
    // What the page may offer: global permissions, and the spaces this person writes or manages.
    const { caps, spaceCaps, ownSpaceCaps } = await memberCapabilities(app, u.id);
    const { memberTelemetry } = await import("../../modules/plugins/telemetry/telemetry-members.ts");
    const delegates = await delegateSpaces(app, u.id);
    // Built-in modules that are off here (kernel/modules): the page hides their entries.
    const modulesOff = (await import("../../modules/host.ts")).disabledModuleIds();
    // Their own rules stay listed after the permission for them is taken back (loops/rules/members/personal.ts).
    const ownRules = !!await one(app.db, "select 1 from rules where user_id = ? limit 1", u.id);
    return { ...u, modulesOff, ownRules, telemetry: await memberTelemetry(app, u.id), ownerName: await nameForOthers(app, OWNER), caps, spaceCaps, ownSpaceCaps, spaces: await accessibleSpaces(app, u.id), perms: await globalPerms(app, u.id), writes: await spacesWith(app, u.id, "memory.write"), wiki: await spacesWith(app, u.id, "wiki.write"), manages: await spacesWith(app, u.id, "space.manage"), delegates, delegateBlocked: delegates?.length ? await delegationBlocked(app, u.id) : null, via: authOf(req)?.via ?? "local", restricted: !!authOf(req)?.restricted, timezone: app.config.timezone };
  });
}
