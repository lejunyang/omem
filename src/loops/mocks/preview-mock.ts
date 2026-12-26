import { validateHeaderName, validateHeaderValue } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { registerPreviewRequestHook, type PreviewHookReply, type PreviewHookRequest } from "../../kernel/preview/preview-hooks.ts";
import type { App, AppEvent } from "../../core/app.ts";
import { one, dbTurnAtFirstQuery } from "../../core/db.ts";
import { findSpace, listSpaces, previewMockSettingsSchema, type Space } from "../../core/spaces.ts";
import { matchMockInterface, mockAddressMatcher, mockNeedsBody } from "./match.ts";
import type { MockContent } from "./schema.ts";
import { getMockSet } from "./store.ts";

const DEFAULT_PARAM = "__mock";
const SCENE_TTL = 4 * 3600_000;
const MAX_VIEWERS = 4096;
const RECHECK_MS = 5_000;
const STATIC = /\.(?:html?|[cm]?js|jsx|tsx?|vue|svelte|css|less|scss|sass|map|png|jpe?g|gif|webp|svgz?|ico|avif|bmp|apng|woff2?|ttf|otf|eot|webmanifest|wasm|mp[34]|webm|ogg|wav)$/i;
const HOT_RELOAD = /^\/(?:~\d+\/)?(?:@vite|@id|@fs|@react-refresh|__vite_ping|__vite_hmr|hmr|vite-hmr|webpack-hmr|__webpack_hmr|sockjs-node|ws|socket\.io|_next\/(?:webpack-hmr|static))(?:\/|$)/;
// Hook replies bypass the proxy's header rewriting, so they cannot set cookies or framing.
const OMIT_HEADERS = new Set(["set-cookie", "set-cookie2", "clear-site-data", "connection", "keep-alive", "proxy-connection",
  "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "content-encoding"]);

type Scene = MockContent["scenes"][number];
type Api = MockContent["interfaces"][number];
type Entry = { match: Api["match"]; id: string; variant: Api["variants"][number] };
type SetHead = { revision: number; updated: string };
type LoadedSet = { head: SetHead; content: MockContent; scenes: Map<string, Entry[]> };
type Binding = { set: string; param: string; checkAt: number; loaded?: LoadedSet; warned?: boolean };

/** Keep the caller's path, other parameters (including a preview ticket/key) and fragment. */
export function sceneUrl(base: string, param: string | undefined, scene: string): string {
  const hashAt = base.indexOf("#");
  const hash = hashAt < 0 ? "" : base.slice(hashAt);
  const address = hashAt < 0 ? base : base.slice(0, hashAt);
  const queryAt = address.indexOf("?");
  const path = queryAt < 0 ? address : address.slice(0, queryAt);
  const query = new URLSearchParams(queryAt < 0 ? "" : address.slice(queryAt + 1));
  query.set(param ?? DEFAULT_PARAM, scene);
  return `${path}?${query}${hash}`;
}

function compileScene(content: MockContent, scene: Scene): Entry[] {
  const variants = new Map<string, string>();
  const apply = (pairs?: Record<string, string>) => {
    for (const [api, variant] of Object.entries(pairs ?? {})) variants.set(api, variant);
  };
  // Like the extension, dimensions apply in declaration order, then switches override them.
  // A preview only serves variants explicitly selected by the scene; it has no flow runtime.
  for (const dimension of content.dimensions) {
    const selected = scene.dimensions?.[dimension.id];
    apply(dimension.values.find(value => value.id === selected)?.variants);
  }
  const switches = new Set(scene.switches);
  for (const item of content.switches) if (switches.has(item.id)) apply(item.variants);
  return content.interfaces.flatMap(({ id, match, variants: choices }) => {
    const variant = choices.find(item => item.id === variants.get(id));
    return variant ? [{ id, match, variant }] : [];
  });
}

function navigation(req: PreviewHookRequest, path: string, method: string) {
  const dest = req.headers["sec-fetch-dest"];
  const mode = req.headers["sec-fetch-mode"];
  if (mode === "navigate" || dest === "document" || dest === "iframe" || dest === "frame") return true;
  // Clients without Fetch Metadata still send an HTML Accept header on navigation.
  return !dest && (method === "GET" || method === "HEAD") &&
    (/\.html?$/i.test(path) || /(?:^|,)\s*(?:text\/html|application\/xhtml\+xml)\s*(?:[;,]|$)/i.test(req.headers.accept ?? ""));
}

function samePreviewReferer(req: PreviewHookRequest, publicOrigin: URL | null, port: number | undefined): URL | null {
  const ref = req.headers.referer && URL.parse(req.headers.referer);
  if (!ref || !["https:", "http:"].includes(ref.protocol)) return null;
  // On the preview's own port (`preview.ports`): a page of that port, which is this preview's alone.
  if (req.direct) return ref.protocol === "http:" && Number(ref.port) === req.direct ? ref : null;
  if (!ref.pathname.startsWith(`/pv/${req.preview}/`)) return null;
  if (req.headers["sec-fetch-site"] === "same-origin" || ref.origin === publicOrigin?.origin) return ref;
  // The hook sees the rewritten Host. Without Fetch Metadata, use the configured origin or
  // fall back to the listener port when there is no public address configured.
  if (publicOrigin) return null;
  const scheme = req.headers["x-forwarded-proto"];
  if (!ref.port || Number(ref.port) !== port || (scheme && ref.protocol !== `${scheme}:`)) return null;
  return ref;
}

function mockReply(set: string, { id, variant }: Entry, method: string): PreviewHookReply | undefined {
  const status = variant.status ?? 200;
  if (status < 200 || variant.passthrough || variant.patch !== undefined || variant.script || variant.fail) return;
  const headers = Object.create(null) as Record<string, string>;
  for (const [raw, value] of Object.entries(variant.headers ?? {})) {
    const name = raw.toLowerCase();
    if (OMIT_HEADERS.has(name)) continue;
    try {
      validateHeaderName(name);
      validateHeaderValue(name, value);
      headers[name] = value;
    } catch { /* A stored header may not be valid on the wire. */ }
  }
  headers["content-type"] ??= "application/json; charset=utf-8";
  headers["cache-control"] = "no-store";
  headers["x-omem-mock"] = `${set}/${id}/${variant.id}`;
  const body = method === "HEAD" || [204, 205, 304].includes(status) ? undefined :
    typeof variant.body === "string" ? variant.body : JSON.stringify(variant.body);
  return { status, headers, body };
}

export async function registerPreviewMock(app: App): Promise<() => void> {
  const bindings = new Map<string, Binding>();
  const remembered = new Map<string, { value: string; until: number; binding: Binding }>();
  const config = app.config.preview;
  const publicOrigin = URL.parse(config?.url ?? (config?.host ? `http://${config.host}:${config.port}` : ""));

  function bind(id: string, space: Space | null) {
    const raw = (space?.settings.uidesign as { previewMock?: unknown } | undefined)?.previewMock;
    const parsed = space?.kind === "repo" && raw != null ? previewMockSettingsSchema.safeParse(raw) : null;
    if (!parsed?.success) { bindings.delete(id); return; }
    const { set, param = DEFAULT_PARAM } = parsed.data;
    const previous = bindings.get(id);
    if (previous?.set !== set || previous.param !== param) bindings.set(id, { set, param, checkAt: 0 });
  }
  // Read settings off the request path, including the negative case for unconfigured spaces.
  for (const space of await listSpaces(app)) bind(space.id, space);

  function updated(event: AppEvent) { return dbTurnAtFirstQuery(async () => {
    if (event.type !== "changed") return;
    if (event.entity === "space") bind(event.id, await findSpace(app, event.id));
    if (event.entity === "mock-set" && event.spaceId) {
      const binding = bindings.get(event.spaceId);
      if (binding?.set === event.id) binding.checkAt = 0;
    }
  }); }

  async function load(space: string, binding: Binding, now: number): Promise<LoadedSet | undefined> {
    if (binding.checkAt > now) return binding.loaded;
    // Normal writes publish an event. Poll just the head occasionally for writes from other processes.
    // A preview key grants only this repository's preview, never a Mock set in another space.
    const head = await one<SetHead>(app.db, "select revision, updated_at as updated from mock_sets where id=? and space_id=? and status='active'", binding.set, space);
    if (!head) {
      binding.loaded = undefined;
      if (!binding.warned) {
        binding.warned = true;
        console.warn(`[omem] 预览 Mock：空间 ${space} 找不到可用的 Mock 集 ${binding.set}，照常转发`);
      }
    } else if (binding.loaded?.head.revision !== head.revision || binding.loaded.head.updated !== head.updated) {
      const set = await getMockSet(app, binding.set);
      binding.loaded = set.space === space ? { head, content: set.content, scenes: new Map() } : undefined;
    }
    binding.checkAt = now + RECHECK_MS;
    return binding.loaded;
  }

  const unregister = registerPreviewRequestHook("uidesign-mock", async req => {
    const binding = bindings.get(req.space);
    if (!binding) return;
    const url = URL.parse(`http://preview.invalid${req.path}`);
    if (!url) return;
    const method = req.method.toUpperCase();
    const now = Date.now();
    const key = JSON.stringify([req.preview, "userId" in req.viewer ? "user" : "key", "userId" in req.viewer ? req.viewer.userId : req.viewer.keyId]);
    if (navigation(req, url.pathname, method)) {
      const value = url.searchParams.get(binding.param);
      if (value !== null) {
        remembered.delete(key);
        if (value && value !== "off" && value.length <= 200) {
          for (const [oldKey, old] of remembered) {
            if (old.until > now) break;
            remembered.delete(oldKey);
          }
          if (remembered.size >= MAX_VIEWERS) remembered.delete(remembered.keys().next().value!);
          remembered.set(key, { value, until: now + SCENE_TTL, binding });
        }
      }
      return;
    }
    const dest = req.headers["sec-fetch-dest"];
    const site = req.headers["sec-fetch-site"];
    if ((site && site !== "same-origin") || (dest && dest !== "empty") || req.headers.upgrade || req.headers["sec-fetch-mode"] === "websocket" ||
        req.headers.accept?.includes("text/x-vite-ping") || STATIC.test(url.pathname) || HOT_RELOAD.test(url.pathname)) return;

    const ref = samePreviewReferer(req, publicOrigin, config?.port);
    const last = remembered.get(key);
    const selection = ref?.searchParams.get(binding.param) ?? (last?.binding === binding && last.until > now ? last.value : undefined);
    if (!selection || selection === "off" || selection.length > 200) return;
    const set = await load(req.space, binding, now);
    if (!set) return;
    const scene = set.content.scenes.find(s => s.id === selection) ?? set.content.scenes.find(s => s.label === selection);
    if (!scene) return;
    let entries = set.scenes.get(scene.id);
    if (!entries) set.scenes.set(scene.id, entries = compileScene(set.content, scene));

    const hostname = ref?.hostname ?? publicOrigin?.hostname;
    if (hostname) url.hostname = hostname;
    const matchesAddress = mockAddressMatcher(url, method);
    const candidates = entries.filter(entry => (!entry.match.host || hostname) && matchesAddress(entry.match));
    if (!candidates.length) return;
    const first = candidates[0];
    let entry: Entry | undefined = first;
    if (mockNeedsBody(first.match, method)) {
      // A known oversized upload must not be consumed by the hook's bounded body reader.
      if (Number(req.headers["content-length"]) > 2 * 1024 * 1024) return;
      entry = matchMockInterface(candidates, { url: url.href, method, body: (await req.body()).toString("utf8") });
    }
    if (!entry) return;
    const reply = mockReply(binding.set, entry, method);
    if (reply && entry.variant.delayMs) await delay(entry.variant.delayMs, undefined, { ref: false });
    return reply;
  });
  app.events.on("event", updated);
  return () => {
    unregister();
    app.events.off("event", updated);
  };
}
