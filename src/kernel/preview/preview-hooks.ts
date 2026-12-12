import type { IncomingHttpHeaders } from "node:http";

/**
 * Hooks of the preview port's forwarding (server/preview-open.ts, docs/v2/loops/coding/preview.md). Two kinds,
 * none registered by default:
 *
 * - **request**: before a request goes to the dev server, a hook may answer it itself (a mock of
 *   the forwarding layer, docs/v2/loops/ui-design.md 6.1). The first hook that returns a reply wins; the
 *   dev server never sees the request. HTTP only: WebSocket upgrades always go through.
 * - **html**: a page the dev server returns (GET, 200, `text/html`) gets each hook's snippet inserted
 *   right after `<head>` (an annotation script, ui-design.md 7). A compressed page (gzip, deflate, br)
 *   is decompressed and sent on uncompressed; one in another encoding is passed on untouched. The page
 *   is streamed: only its start is held until `<head>` is found.
 *
 * Hooks see who opens the preview (`viewer`): a person's id, or the id of the key link they came with.
 */

export type PreviewViewer = { userId: string } | { keyId: string };
export type PreviewHookRequest = {
  preview: string;
  space: string;
  /** The port of the dev server the request would go to. */
  port: number;
  method: string;
  /** As the browser asked, base path included (`/pv/<id>/api/orders?x=1`; on its own port `/api/orders?x=1`). */
  url: string;
  /** The path under the preview's base, query included (`/api/orders?x=1`). */
  path: string;
  /**
   * The preview's root as the browser sees it: `/pv/<id>/` on the preview port, `/` on the preview's own
   * port (`direct`, its number; `preview.ports`, server/preview-direct.ts).
   */
  base: string;
  direct?: number;
  /** What the browser sent, minus omem's own cookies and the authorization header. */
  headers: IncomingHttpHeaders;
  viewer: PreviewViewer;
  /** The request body (read once, at most 2 MB); the dev server gets the same bytes if no hook answers. */
  body: () => Promise<Buffer>;
};
export type PreviewHookReply = { status: number; headers?: Record<string, string>; body?: string | Buffer };
export type PreviewRequestHook = (req: PreviewHookRequest) => PreviewHookReply | null | undefined | Promise<PreviewHookReply | null | undefined>;

export type PreviewHtmlContext = Omit<PreviewHookRequest, "body"> & { status: number };
/** Returns the HTML to insert (a `<script>…</script>`), or nothing for this page. */
export type PreviewHtmlHook = (ctx: PreviewHtmlContext) => string | null | undefined | Promise<string | null | undefined>;

const requestHooks = new Map<string, PreviewRequestHook>();
const htmlHooks = new Map<string, PreviewHtmlHook>();

/** Register (or replace) a request hook under `name`; the returned function removes it. */
export function registerPreviewRequestHook(name: string, hook: PreviewRequestHook): () => void {
  requestHooks.set(name, hook);
  return () => {
    if (requestHooks.get(name) === hook) requestHooks.delete(name);
  };
}

/** Register (or replace) an HTML hook under `name`; the returned function removes it. */
export function registerPreviewHtmlHook(name: string, hook: PreviewHtmlHook): () => void {
  htmlHooks.set(name, hook);
  return () => {
    if (htmlHooks.get(name) === hook) htmlHooks.delete(name);
  };
}

export const hasHtmlHooks = () => htmlHooks.size > 0;

/** The first reply a request hook gives, in the order they were registered. A hook that throws is skipped. */
export async function answerByHook(req: PreviewHookRequest): Promise<PreviewHookReply | null> {
  for (const [name, hook] of requestHooks) {
    try {
      const r = await hook(req);
      if (r) return r;
    } catch (e) {
      console.error(`[omem] 预览请求挂钩 ${name} 出错：${(e as Error).message}`);
    }
  }
  return null;
}

/** What the HTML hooks insert into this page, joined; empty when none has anything. */
export async function htmlSnippets(ctx: PreviewHtmlContext): Promise<string> {
  const out: string[] = [];
  for (const [name, hook] of htmlHooks) {
    try {
      const s = await hook(ctx);
      if (s) out.push(s);
    } catch (e) {
      console.error(`[omem] 预览页面挂钩 ${name} 出错：${(e as Error).message}`);
    }
  }
  return out.join("");
}

/**
 * Where in a page's start the snippet goes: after `<head …>`; failing that (the start is long, or the
 * page has none) after `<html …>`, after the doctype, or at the very start. Byte offsets into `buf`.
 */
export function insertAt(buf: Buffer, final: boolean): number | null {
  const text = buf.toString("latin1");
  const head = /<head(?:\s[^>]*)?>/i.exec(text);
  if (head) return head.index + head[0].length;
  // A body already started: no head will come.
  const body = /<body[\s>]/i.exec(text);
  if (!final && !body && buf.length < 64 * 1024) return null;
  const html = /<html(?:\s[^>]*)?>/i.exec(text);
  if (html) return html.index + html[0].length;
  const doctype = /<!doctype[^>]*>/i.exec(text);
  return doctype ? doctype.index + doctype[0].length : 0;
}
