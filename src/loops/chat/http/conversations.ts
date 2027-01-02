import { seqFilter } from "../../../core/seq.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { conversationMessages } from "../../../kernel/agent/jobs.ts";
import { frontLane, workingTurn } from "../../../kernel/agent/session/inbox.ts";
import { runsInLane } from "../../../kernel/agent/run/runs.ts";
import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { canReadRun } from "../../../kernel/identity/permissions.ts";
import { canReadConversation } from "../../../core/users.ts";
import { deleteSource } from "../../../context/sources/store.ts";
import { q, who } from "../../../kernel/http/request.ts";
import { preferRewrite } from "../pair/pair-rewrite.ts";

export function registerConversationRoutes(server: FastifyInstance, app: App) {
  server.get("/api/conversations/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const c = await one<{ user_id: string; space_id: string }>(app.db, "select * from conversations where id = ?", id);
    if (!c || !await canReadConversation(app, who(req), c)) throw new HttpError(404, "对话不存在");
    const turn = await workingTurn(app, id);
    const working = turn?.startedAt && await canReadRun(app, who(req), turn.id) ? { runId: turn.id, startedAt: turn.startedAt } : null;
    const front = (await seqFilter(await runsInLane(app, frontLane(id)), async r => r.kind === "front" && await canReadRun(app, who(req), r.id)))
      .map(r => ({ runId: r.id, startedAt: r.startedAt, status: r.status }));
    return { conversation: c, messages: await conversationMessages(app, id), working, front };
  });
  server.post("/api/conversations/:id/review", async (req) => {
    const id = (req.params as { id: string }).id;
    const runId = z.string().trim().min(1).max(80).optional();
    const range = q(z.object({ runId, from: runId, to: runId }).strict(), req.body ?? {});
    const { startConversationReview } = await import("../conversation-review.ts");
    return { conversationId: (await startConversationReview(app, who(req), id, range)).id };
  });
  // 改稿发了两版的回答，哪版更好（可以改选）。
  server.post("/api/pairing/rewrites/:id/preferred", async (req) => {
    const { preferred } = q(z.object({ preferred: z.enum(["original", "revised"]) }).strict(), req.body);
    await preferRewrite(app, who(req), (req.params as { id: string }).id, preferred);
    return { preferred };
  });
  server.delete("/api/conversations/:id", async (req) => {
    const id = (req.params as { id: string }).id;
    const c = await one<{ user_id: string; space_id: string }>(app.db, "select user_id, space_id from conversations where id = ?", id);
    if (!c || !await canReadConversation(app, who(req), c)) throw new HttpError(404, "对话不存在");
    const src = await one<{ id: string }>(app.db, "select id from sources where uri = ? and deleted_at is null", `conversation:${id}`);
    if (src) await deleteSource(app, src.id);
    await run(app.db, "delete from conversations where id = ?", id);
    // Its people's agent sessions are no longer referenced: the sweep retires them (session-cleanup.ts).
    await run(app.db, "delete from conversation_sessions where conversation_id = ?", id);
    await (await import("../../../kernel/agent/sandbox/sandbox-tmp.ts")).forgetConversationFiles(app.home, id);
    return { ok: true };
  });
}
