/**
 * Comments on the preview page itself (docs/v2/loops/ui-design.md §7): for a preview that belongs to a
 * prototype, the forwarding layer puts the overlay's script into each page (an HTML hook) and answers
 * what the script asks under `/pv/<id>/__omem/` (a request hook), so the dev server never sees those
 * requests. Who is asking is who the preview's own cookie stands for (agents/preview-access.ts): a
 * logged-in person is recorded by their id, a key link's holder by the key and the name they type the
 * first time. The preview port has no omem login, so nothing here can reach any other omem data.
 *
 * Every preview page shares one origin, so a page of another preview could send a request here with
 * this preview's cookie (SameSite does not tell previews apart): the API wants a header a plain form
 * cannot send and, when the browser says where the request came from, a page under this preview.
 */
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { registerPreviewHtmlHook, registerPreviewRequestHook, type PreviewHookReply, type PreviewHookRequest, type PreviewViewer } from "../../kernel/preview/preview-hooks.ts";
import { userName } from "../../core/users.ts";
import { overlayScript } from "./comment-overlay.ts";
import { addComment, commentView, listComments, protoByPreview, protoSceneOf, updateComment, versionScenes, type Commenter } from "./comments.ts";
import { checkPatch, overlayTokens, type OverlayTokens, type StylePatch } from "./patches.ts";
import { lintSpecOf, lintSpecOverridden } from "./lint.ts";
import { pageWhere } from "./spec-scope.ts";
import { SpecError } from "./spec.ts";
import type { UiProto } from "./protos/index.ts";

export const OVERLAY_PREFIX = "/__omem/";
/** Where the overlay asks, under the preview's root (`/pv/<id>/`, or `/` on its own port). */
const api = (base: string) => `${base.replace(/\/+$/, "")}${OVERLAY_PREFIX}`;

const json = (status: number, body: unknown): PreviewHookReply => ({ status, headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });

/** The commenter a preview viewer is; a key link's holder needs the name they gave (none yet: only reading). */
function commenterOf(viewer: PreviewViewer, name?: unknown): Commenter | null {
  if ("userId" in viewer) return { userId: viewer.userId };
  return typeof name === "string" && name.trim() ? { keyId: viewer.keyId, name: name.trim() } : null;
}

/**
 * Sent by the overlay of this preview: our header, and a page under this preview when the browser says
 * which (on the preview's own port: a page on that port).
 */
function fromOverlay(req: PreviewHookRequest): boolean {
  if (req.headers["x-omem-comments"] !== "1") return false;
  const ref = String(req.headers.referer ?? "");
  if (!ref) return true;
  try {
    const u = new URL(ref);
    if (req.direct) return Number(u.port) === req.direct;
    return u.pathname.startsWith(req.base);
  } catch {
    return false;
  }
}

const parseBody = async (req: PreviewHookRequest): Promise<Record<string, unknown>> => {
  const raw = (await req.body()).toString("utf8");
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, "请求不是 JSON");
  }
};
const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * The spec's values for the overlay's style panel: null without a spec (free values only), with why when
 * it does not read. The spec for the page shown (`at`), when the repository has several (protos.ts `loadProtoSpec`).
 */
async function tokensFor(app: App, p: UiProto, at: string): Promise<{ tokens: OverlayTokens | null; tokensNote?: string }> {
  try {
    const spec = lintSpecOverridden() ? await lintSpecOf(app, p.repoSpaceId) : await (await import("./protos/index.ts")).loadProtoSpec(app, p, { path: pageWhere(at).page ?? "/" });
    return spec ? { tokens: overlayTokens(spec) } : { tokens: null, tokensNote: "这个空间还没有设计规范：只能填任意值" };
  } catch (e) {
    if (!(e instanceof SpecError)) throw e;
    return { tokens: null, tokensNote: `设计规范读不了，只能填任意值：${e.message}` };
  }
}

/** What the overlay asks under `/pv/<id>/__omem/`; null for anything else (it goes to the dev server). */
export async function answerOverlay(app: App, req: PreviewHookRequest): Promise<PreviewHookReply | null> {
  if (!req.path.startsWith(OVERLAY_PREFIX)) return null;
  const p = await protoByPreview(app, req.preview);
  if (!p) return json(404, { message: "这个预览不属于任何原型，没有批注" });
  const [path, query = ""] = req.path.slice(OVERLAY_PREFIX.length).split("?");
  if (path === "comments.js" && req.method === "GET")
    return { status: 200, headers: { "content-type": "text/javascript; charset=utf-8", "x-content-type-options": "nosniff" }, body: overlayScript(api(req.base)) };
  if (!path.startsWith("api/")) return json(404, { message: "没有这个地址" });
  if (!fromOverlay(req)) return json(403, { message: "只接受预览页上批注浮层发来的请求" });
  try {
    const q = new URLSearchParams(query);
    if (path === "api/state" && req.method === "GET") {
      const reader: Commenter = "userId" in req.viewer ? { userId: req.viewer.userId } : { keyId: req.viewer.keyId, name: "访客" };
      const at = q.get("at") ?? "/";
      const asked = Number(q.get("version"));
      const version = Number.isInteger(asked) && asked >= 1 && asked <= p.version ? asked : p.version;
      const comments = (await listComments(app, reader, p.id, { version, preview: req.preview })).map((c) => commentView(p, reader, c));
      return json(200, {
        proto: { id: p.id, title: p.title, version: p.version, status: p.status },
        version, scene: await protoSceneOf(app, p, at),
        viewer: "userId" in req.viewer ? { kind: "user", name: await userName(app, req.viewer.userId) } : { kind: "guest", name: null },
        versions: await versionScenes(app, p, req.base),
        comments,
        ...(await tokensFor(app, p, at)),
      });
    }
    if (path === "api/comments" && req.method === "POST") {
      const b = await parseBody(req);
      const by = commenterOf(req.viewer, b.name);
      if (!by) return json(400, { message: "先写上你的名字，大家才知道是谁提的" });
      const at = str(b.at, 2000) ?? "/";
      const a = (b.anchor ?? null) as { text?: unknown; rect?: Record<string, unknown>; viewport?: Record<string, unknown>; path?: unknown } | null;
      // A style patch from the panel (“存成补丁”): checked here, its sentence becomes the comment.
      let patch: StylePatch | null = null;
      if (b.patch !== undefined && b.patch !== null) {
        try {
          patch = checkPatch(b.patch);
        } catch (e) {
          return json(400, { message: (e as Error).message });
        }
      }
      const c = await addComment(app, by, p.id, {
        body: str(b.body, 8000) ?? "", source: "preview", patch,
        preview: req.preview, scene: await protoSceneOf(app, p, at),
        selector: str(b.selector, 1000) ?? patch?.selector ?? null,
        anchor: a && typeof a === "object" ? {
          text: str(a.text, 200),
          rect: a.rect ? { x: num(a.rect.x) ?? 0, y: num(a.rect.y) ?? 0, w: num(a.rect.w) ?? 0, h: num(a.rect.h) ?? 0 } : undefined,
          viewport: a.viewport ? { w: num(a.viewport.w) ?? 0, h: num(a.viewport.h) ?? 0 } : undefined,
          path: str(a.path, 500) ?? at,
        } : { path: at },
      });
      return json(200, commentView(p, by, c));
    }
    const one = /^api\/comments\/([\w-]{1,80})$/.exec(path);
    if (one && req.method === "POST") {
      const b = await parseBody(req);
      // Changing needs no name: a key link's holder is known by the key; only their own words may change.
      const by: Commenter = "userId" in req.viewer ? { userId: req.viewer.userId } : { keyId: req.viewer.keyId, name: "访客" };
      const status = b.status === "open" || b.status === "done" || b.status === "dropped" ? b.status : undefined;
      const c = await updateComment(app, by, one[1], { status, body: str(b.body, 8000) }, req.preview);
      if (c.protoId !== p.id) return json(404, { message: "没有这条批注" });
      return json(200, commentView(p, by, c));
    }
    return json(404, { message: "没有这个地址" });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    return json(status, { message: (e as Error).message });
  }
}

/** The overlay's script tag, for the pages of a prototype's preview (not for its own `/__omem/` answers). */
export async function overlayTag(app: App, preview: string, path: string, base = `/pv/${preview}/`): Promise<string | null> {
  if (path.startsWith(OVERLAY_PREFIX)) return null;
  if (!await protoByPreview(app, preview)) return null;
  return `<script src="${api(base)}comments.js" defer data-omem-comments></script>`;
}

/** Hooks on the preview port's forwarding (registered when omem's server starts). */
export function registerPreviewCommentHooks(app: App): () => void {
  const offReq = registerPreviewRequestHook("uidesign-comments", (req) => answerOverlay(app, req));
  const offHtml = registerPreviewHtmlHook("uidesign-comments", (ctx) => overlayTag(app, ctx.preview, ctx.path, ctx.base));
  return () => {
    offReq();
    offHtml();
  };
}
