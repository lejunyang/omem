import type { FastifyInstance, FastifyRequest } from "fastify";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { OWNER } from "../../core/users.ts";

export function registerMentionRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  // 有人找你, listed last on the rules page: the default for messages looking for the owner that no rule took.
  server.get("/api/mentions", async (req) => {
    const { mentionUsage } = await import("./mentions.ts");
    const c = app.config.mentions;
    // What became of the drafted replies lately, and what the owner did themselves (mentions/reply-learn.ts).
    // With the kinds of chat whose drafts rest for now, the owner having answered those themselves (mentions/reply-ladder.ts).
    const replies = who(req) === OWNER ? { ...(await import("./reply-learn.ts")).replyStats(app), rests: (await import("./reply-ladder.ts")).replyRests(app) } : null;
    return { enabled: c.enabled, p2p: c.p2p, delayMinutes: c.delayMinutes, perDay: c.perDay, today: mentionUsage(app), replies };
  });
  // 还是继续拟 from the settings page: drafts again for a kind of chat whose drafts rest (mentions/reply-ladder.ts). Owner only (auth/routes.ts).
  server.post("/api/mentions/reply-rest/end", async (req) => {
    const kind = (req.body as { kind?: string } | undefined)?.kind;
    if (kind !== "group" && kind !== "p2p") throw new HttpError(400, "kind 只能是 group 或 p2p");
    return { ended: (await import("./reply-ladder.ts")).endReplyRest(app, "lark", kind) };
  });
}
