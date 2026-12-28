import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ask } from "../../kernel/agent/jobs.ts";
import type { App } from "../../core/app.ts";
import { all, dbRead } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { spacePredicate } from "../../kernel/identity/permissions.ts";
import { accessibleSpaces, personalSpaceId, OWNER } from "../../core/users.ts";
import { q, who } from "../../kernel/http/request.ts";

export function registerChatRoutes(server: FastifyInstance, app: App) {
  // --------------------------------------------------------------------- chat
  const attachmentSchema = z.object({ name: z.string(), filename: z.string().max(200), kind: z.enum(["image", "file"]), label: z.string().max(20), size: z.number().int().min(0) });
  // An editor needs the same available backends as slash commands, without settings, keys or account details.
  server.get("/api/ask/options", async req => dbRead(async () => {
    const { policyBackends } = await import("../../kernel/agent/prompt/ai-policy.ts");
    const userId = who(req);
    const backends = (await policyBackends(app, userId)).filter(b => b.installed)
      .map(({ id, name, models, modelNames }) => ({ id, name, models, modelNames }));
    return { personalSpace: personalSpaceId(userId), backends };
  }));
  const editor = z.object({
    context: z.string().max(120_000),
    ai: z.object({
      profile: z.string().trim().min(1).max(128),
      model: z.string().trim().min(1).max(256).regex(/^[^\s\0]+$/).optional(),
    }).strict().optional(),
  }).strict();
  server.post("/api/ask", async (req) => {
    const b = q(z.object({
      text: z.string(), space: z.string().optional(), conversationId: z.string().optional(),
      itemId: z.string().min(1).optional(), evolution: z.string().min(3).max(200).optional(), evolutionVersion: z.string().min(1).max(200).optional(),
      attachments: z.array(attachmentSchema).optional(), editor: editor.optional(),
    }), req.body);
    const userId = who(req);
    if (b.space && (await accessibleSpaces(app, userId))?.includes(b.space) === false) throw new HttpError(403, `不能访问空间 ${b.space}`);
    const { checkAttachments } = await import("../../kernel/agent/run/attachments.ts");
    const attachments = await checkAttachments(app, b.attachments ?? [], userId);
    const text = b.text.trim() || attachments.map((a) => `[${a.label}]`).join(" ");
    if (!text) throw new HttpError(400, "消息是空的");
    // 接着改 (进化页): the entry rides with the message, with a few lines about it for the assistant (agents/evolution.ts reviseNote).
    const evolution = b.evolution ? { id: b.evolution, ...await (await import("../../loops/improve/evolution.ts")).reviseTopic(app, b.evolution, userId, b.evolutionVersion) } : null;
    const meta = { ...(attachments.length ? { attachments } : {}), ...(evolution ? { evolution } : {}) };
    if ((b.editor || evolution) && b.conversationId) {
      const { getThread } = await import("../../kernel/agent/session/threads.ts");
      const thread = await getThread(app, b.conversationId);
      if (thread.channel !== "web" || thread.userId !== userId || thread.spaceId !== (b.space ?? personalSpaceId(userId)))
        throw new HttpError(409, "对话不属于当前账号或项目，请新建对话");
    }
    return ask(app, {
      text, editor: b.editor, ownerText: userId === OWNER && !attachments.length,
      itemId: b.itemId, spaceId: b.space, conversationId: b.conversationId, userId,
      ...(Object.keys(meta).length ? { meta } : {}),
    });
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
