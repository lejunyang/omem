import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../core/app.ts";
import { HttpError } from "../core/util.ts";
import { addComment, commentView, getComment, handOffComments, listComments, previewOfUrl, protoByPreview, protoSceneOf, storeCommentImage, updateComment, type Commenter } from "./comments.ts";
import { registerPreviewCommentHooks } from "./comments-preview.ts";
import { readProto } from "./protos.ts";

/**
 * Comments on a prototype over omem's own API (docs/v2/ui-design.md §7): the list, adding one (from the
 * web without a place on the page, or from the browser extension with the element and its styles),
 * changing one, handing the open ones to the prototyper (“按批注改”), and finding the prototype a page
 * of the extension's tab belongs to. All keep to the spaces the person may read (comments.ts). Also
 * registers the preview page's overlay (comments-preview.ts).
 */
export function registerUiDesignCommentRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  registerPreviewCommentHooks(app);
  const parse = <T>(schema: z.ZodType<T>, v: unknown): T => {
    const r = schema.safeParse(v ?? {});
    if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".")}：${i.message}`).join("；"));
    return r.data;
  };
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;
  const by = (req: FastifyRequest): Commenter => ({ userId: who(req) });

  server.get("/api/uidesign/protos/:id/comments", async (req) => {
    const q = parse(z.object({
      version: z.coerce.number().int().min(1).optional(),
      status: z.enum(["open", "doing", "done", "dropped"]).optional(),
      scene: z.string().max(80).optional(),
    }), req.query);
    const p = readProto(app, who(req), id(req));
    return { proto: { id: p.id, title: p.title, version: p.version, status: p.status }, comments: listComments(app, by(req), p.id, q).map((c) => commentView(p, by(req), c)) };
  });

  server.post("/api/uidesign/protos/:id/comments", async (req) => {
    const b = parse(z.object({
      body: z.string().max(8000).default(""),
      version: z.number().int().min(1).optional(),
      scene: z.string().max(80).optional(),
      source: z.enum(["web", "extension"]).default("web"),
      /** The extension: the page the element is on, its selector, text and box, and what it measured (styles, spacing) as a note after the words. */
      pageUrl: z.string().max(4000).optional(),
      selector: z.string().max(1000).optional(),
      anchor: z.object({
        text: z.string().max(400).optional(),
        rect: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional(),
        viewport: z.object({ w: z.number(), h: z.number() }).optional(),
      }).optional(),
      note: z.string().max(8000).optional(),
      image: z.object({ data: z.string().max(20_000_000), name: z.string().max(120).optional() }).optional(),
    }), req.body);
    const p = readProto(app, who(req), id(req));
    const at = b.pageUrl ? previewOfUrl(b.pageUrl) : null;
    const onPage = at && at.preview === p.previewId ? at : null;
    let shot: { id: string; url: string } | null = null;
    if (b.image) {
      const data = Buffer.from(b.image.data.replace(/^data:[^,]*,/, ""), "base64");
      if (data.length > 15 * 1024 * 1024) throw new HttpError(413, "截图超过 15 MB");
      shot = await storeCommentImage(app, p, data, b.image.name ?? `批注-${p.id}.png`);
    }
    const body = [b.body.trim(), b.note?.trim() ? `---\n附注（${b.source === "extension" ? "浏览器扩展量的" : "补充"}）：\n${b.note.trim()}` : ""].filter(Boolean).join("\n\n");
    const c = addComment(app, by(req), p.id, {
      body, version: b.version, source: b.source,
      scene: b.scene ?? (onPage ? protoSceneOf(app, p, onPage.path) : null),
      selector: b.selector ?? null,
      anchor: b.anchor || onPage ? { ...(b.anchor ?? {}), ...(onPage ? { path: onPage.path } : {}) } : null,
      shotId: shot?.id ?? null,
      images: shot ? [{ url: shot.url, title: "元素截图" }] : [],
    });
    return commentView(p, by(req), c);
  });

  server.post("/api/uidesign/comments/:id", async (req) => {
    const b = parse(z.object({ status: z.enum(["open", "done", "dropped"]).optional(), body: z.string().max(8000).optional() }), req.body);
    const c = updateComment(app, by(req), id(req), b);
    return commentView(readProto(app, who(req), c.protoId), by(req), getComment(app, c.id));
  });

  server.post("/api/uidesign/protos/:id/comments/hand-off", async (req) => {
    const b = parse(z.object({ note: z.string().max(4000).optional() }), req.body);
    const r = handOffComments(app, who(req), id(req), b.note);
    return { runId: r.runId, comments: r.comments.map((c) => c.seq) };
  });

  // The extension: is the tab's page a prototype's preview this person may read, and which scene.
  server.get("/api/uidesign/comment-target", async (req) => {
    const q = parse(z.object({ url: z.string().min(1).max(4000) }), req.query);
    const at = previewOfUrl(q.url);
    const p = at ? protoByPreview(app, at.preview) : null;
    if (!at || !p) throw new HttpError(404, "这个页面不是原型的预览");
    readProto(app, who(req), p.id);
    return { proto: { id: p.id, title: p.title, version: p.version, status: p.status }, scene: protoSceneOf(app, p, at.path) };
  });
}
