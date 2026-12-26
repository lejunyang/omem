import { askEventFor } from "../asks/recipients.ts";
import type { FastifyInstance } from "fastify";
import { eventStreamWriter } from "./event-stream.ts";
import type { App, AppEvent } from "../../core/app.ts";
import { one, dbTurnAtFirstQuery } from "../../core/db.ts";
import { can, canAccessRun, canReadRun, resourceSpace } from "../identity/permissions.ts";
import { canReadConversation, OWNER } from "../../core/users.ts";
import { liveKept, visibleRunEvent } from "../agent/run/run-writes.ts";
import { who } from "./request.ts";

export function registerEventRoutes(server: FastifyInstance, app: App) {
  // ------------------------------------------------------------------- events
  const unrestricted = (userId: string) => userId === OWNER && app.config.members.ownerSeesPersonal;
  /**
   * Recheck on each event, including streams opened before a privacy change. Runs they may read, their own
   * notifications, asks and plugin sessions, changes in spaces they can read.
   */
  const eventFilter = (userId: string) => {
    const readable = (id: string) => canReadRun(app, userId, id);
    return async (e: AppEvent) => {
      if (e.type === "remote-grant-ended") return e.userId === userId;
      if (e.type === "changed" && e.entity === "browser-watch" && userId !== OWNER) return false;
      if (e.type === "ask") return askEventFor(app, e.id, userId);
      if (unrestricted(userId)) return true;
      if (e.type === "network") return userId === OWNER;
      if (e.type === "work") return readable(e.workId);
      if (e.type === "run" || e.type === "run-event") return readable(e.runId);
      if (e.type === "notification") return await can(app, userId, "notifications.view") && (await one<{ user_id: string }>(app.db, "select user_id from notifications where id = ?", e.id))?.user_id === userId;
      if (e.type === "plugin" || e.type === "conversation" || e.type === "ui") {
        if (e.type === "ui" && userId !== OWNER) return false;
        const c = await one<{ user_id: string; space_id: string }>(app.db, "select user_id, space_id from conversations where id = ?", e.conversationId);
        return !!c && await canReadConversation(app, userId, c);
      }
      if (e.type === "changed") {
        const kind = e.entity;
        const space = e.spaceId ?? (kind === "space" ? e.id :
          kind === "source" || kind === "item" || kind === "memory" || kind === "design" || kind === "requirement"
            ? await resourceSpace(app, kind, e.id) : null);
        return !space || await can(app, userId, "space.read", space);
      }
      return false;
    };
  };
  server.get("/api/events", async (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
    const write = eventStreamWriter(res, () => {
      clearInterval(ping);
      app.events.off("event", listener);
    });
    const runFilter = (req.query as { run?: string }).run;
    const shown = eventFilter(who(req)), keptFrom = liveKept(app, who(req));
    const listener = (e: AppEvent) => dbTurnAtFirstQuery(async () => {
      // omem's own events for rules (rules/omem-events.ts) stay in the process.
      if (e.type === "omem") return;
      if (runFilter && !("runId" in e && e.runId === runFilter)) return;
      if (!await shown(e)) return;
      const kept = e.type === "run-event" && await keptFrom(e.runId, e.event);
      if (e.type === "run-event" && (kept || !unrestricted(who(req)))) {
        const kind = (await one<{kind:string}>(app.db,"select kind from runs where id=?",e.runId))?.kind;
        const showReview = kind !== "code" && kind !== "review" || await canAccessRun(app, who(req), e.runId, "code.review.view");
        const event = await visibleRunEvent(app, who(req), e.event, showReview, kept);
        write(`data: ${JSON.stringify({ ...e, event })}\n\n`);
        return;
      }
      write(`data: ${JSON.stringify(e)}\n\n`);
    });
    app.events.on("event", listener);
    const ping = setInterval(() => write(": ping\n\n"), 20000);
    write(": connected\n\n");
  });
}
