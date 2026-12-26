import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ask } from "../../kernel/agent/jobs.ts";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { spacePredicate } from "../../kernel/identity/permissions.ts";
import { accessibleSpaces, OWNER } from "../../core/users.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerChatRoutes(server: FastifyInstance, app: App) {
  // --------------------------------------------------------------------- chat
  const attachmentSchema = z.object({ name: z.string(), filename: z.string().max(200), kind: z.enum(["image", "file"]), label: z.string().max(20), size: z.number().int().min(0) });
  server.post("/api/ask", async (req) => {
    const b = q(z.object({ text: z.string(), space: z.string().optional(), conversationId: z.string().optional(), itemId: z.string().min(1).optional(), evolution: z.string().min(3).max(200).optional(), attachments: z.array(attachmentSchema).optional() }), req.body);
    const userId = who(req);
    if (b.space && (await accessibleSpaces(app, userId))?.includes(b.space) === false) throw new HttpError(403, `不能访问空间 ${b.space}`);
    const { checkAttachments } = await import("../../kernel/agent/run/attachments.ts");
    const attachments = await checkAttachments(app, b.attachments ?? [], userId);
    const text = b.text.trim() || attachments.map((a) => `[${a.label}]`).join(" ");
    if (!text) throw new HttpError(400, "消息是空的");
    // 接着改 (进化页): the entry rides with the message, with a few lines about it for the assistant (agents/evolution.ts reviseNote).
    if (b.evolution && userId !== OWNER) throw new HttpError(403, "进化记录只有本人可以接着改");
    const evolution = b.evolution ? { id: b.evolution, ...await (await import("../../loops/improve/evolution.ts")).reviseTopic(app, b.evolution) } : null;
    const meta = { ...(attachments.length ? { attachments } : {}), ...(evolution ? { evolution } : {}) };
    return ask(app, { text, ownerText: userId === OWNER && !attachments.length, itemId: b.itemId, spaceId: b.space, conversationId: b.conversationId, userId, ...(Object.keys(meta).length ? { meta } : {}) });
  });
  // Files pasted or dropped into the chat box: kept with the stored originals, sent with the next message (agents/attachments.ts).
  server.post("/api/ask/attachments", async (req) => {
    const { saveAttachment } = await import("../../kernel/agent/run/attachments.ts");
    const saved = [];
    for await (const part of req.files()) saved.push(await saveAttachment(app, await part.toBuffer(), part.filename, part.mimetype, who(req)));
    if (!saved.length) throw new HttpError(400, "没有收到文件");
    return { files: saved };
  });
  server.get("/api/conversations", async (req) => {
    const o = q(z.object({ space: z.string().optional() }), req.query);
    const userId = who(req);
    const visible = userId === OWNER ? await accessibleSpaces(app, userId) : null;
    if (o.space && visible && !visible.includes(o.space)) return [];
    const spaces = o.space ? [o.space] : visible;
    const where = spacePredicate(spaces);
    return all(app.db, `select * from conversations where user_id = ? and ${where.sql} order by updated_at desc limit 100`, userId, ...where.params);
  });
}
