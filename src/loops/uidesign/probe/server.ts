/**
 * The host's headless page snapshot (docs/v2/loops/ui-design.md §8.3): with nobody at a browser (a
 * prototype's version, a review), omem opens a page itself through ai-auto-desktop's headless browser
 * (`aad mcp` → `browser_open`), sets the viewport, runs the page script (probe/collect.ts) over the
 * browser's debugging port and takes a screenshot. The host calls it directly; it is not an agent's
 * desktop permission.
 *
 * Only omem's own preview addresses (`/pv/<id>/…`) and this machine's development servers are opened.
 * Without aad it says so plainly and the owner is told once in the service state.
 */
import type { App } from "../../../core/app.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { toolCommand } from "../../../core/tools.ts";
import { compMatchers, probeExpression, type CollectOptions, type CollectResult } from "./collect.ts";
import type { Probe, Spec } from "../types.ts";

export const NO_PROBE = "这台机器上还没有页面快照：没有装 ai-auto-desktop（aad），宿主打不开无界面浏览器。本人可以在 设置 → 设备 里安装，或运行 omem setup desktop；装好之前只能用本人浏览器里的扩展采页面（via=browser）";
const ALERT_TITLE = "这台机器上还没有页面快照";
export const DEFAULT_VIEWPORT: [number, number] = [1440, 900];
const DEFAULT_TIMEOUT_MS = 45_000;
/** After the load event: a single-page app still renders its first screen. */
const SETTLE_MS = 800;

export type ProbeFault = "no-aad" | "url" | "timeout" | "open" | "script" | "browser";
export class ProbeError extends HttpError {
  fault: ProbeFault;
  constructor(fault: ProbeFault, status: number, message: string) {
    super(status, message);
    this.fault = fault;
  }
}

// ---- which addresses -----------------------------------------------------------------------------

const PV = /^\/pv\/([A-Za-z0-9_-]{1,64})(\/[^?#]*)?$/;
const LOOPBACK = (host: string) => /^(localhost|127(\.\d{1,3}){3}|\[::1\]|::1)$/i.test(host) || /\.localhost$/i.test(host);
const dialHost = (h: string | undefined) => (!h || h === "0.0.0.0" ? "127.0.0.1" : h === "::" ? "[::1]" : h.includes(":") ? `[${h}]` : h);
const portOf = (u: URL) => Number(u.port || (u.protocol === "https:" ? 443 : 80));

export type ServerTarget = {
  /** What the headless browser opens: a preview's own development server on this machine. */
  url: string;
  /** The space the page belongs to (the preview's), or null for a development server omem did not start. */
  spaceId: string | null;
  previewId: string | null;
};

/**
 * Where a headless snapshot of `raw` goes, or why it may not: a preview address (`/pv/<id>/…`, a full
 * address on the preview port or the bare path) goes straight to that preview's development server;
 * a loopback address is one of a preview's ports, or (for the owner and the host itself) another local
 * development server, never omem's own port. `userId` null: the host itself (a prototype's version).
 */
export async function resolveServerUrl(app: App, raw: string, userId: string | null): Promise<ServerTarget> {
  const text = raw.trim();
  const bare = text.startsWith("/");
  const u = URL.parse(text, bare ? "http://preview.invalid" : undefined);
  if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password) throw new ProbeError("url", 400, `不是能打开的网页地址：${text.slice(0, 200)}`);
  const { listPreviews, previewRoute, previewSpace } = await import("../../../kernel/preview/previews.ts");
  const { canViewPreview, previewOrigin } = await import("../../../kernel/preview/preview-access.ts");
  const pv = PV.exec(u.pathname);
  const previewPort = app.config.preview?.port;
  const origin = previewOrigin(app);
  const onPreviewPort = bare || (!!previewPort && portOf(u) === previewPort) || (!!origin && URL.parse(origin)?.origin === u.origin);
  if (pv && onPreviewPort) {
    const id = pv[1];
    const space = await previewSpace(app, id);
    if (!space) throw new ProbeError("url", 404, `没有预览 ${id}`);
    if (userId && !await canViewPreview(app, userId, id)) throw new ProbeError("url", 403, `看不了预览 ${id} 所在的空间`);
    const route = await previewRoute(app, id);
    if (route.state !== "running") throw new ProbeError("open", 409, route.state === "starting" ? `预览 ${id} 还在启动，等它起来再采` : `预览 ${id} 没在跑：先打开这个预览（它的链接能把停了的预览再拉起来）`);
    const rest = pv[2] ?? "/";
    const path = route.base === "/" ? rest : `${route.base.replace(/\/+$/, "")}${rest}`;
    return { url: `http://${dialHost(route.hosts[0])}:${route.port}${path}${u.search}`, spaceId: space, previewId: id };
  }
  if (bare) throw new ProbeError("url", 400, "只给路径时要是预览的路径 /pv/<预览>/…");
  // A preview's own port (`preview.ports`): `/` is its main port, `/~<port>/…` another of its ports.
  const { directRange, previewByDirectPort } = await import("../../../kernel/preview/previews.ts");
  const range = directRange(app);
  if (range && u.protocol === "http:" && portOf(u) >= range.from && portOf(u) <= range.to) {
    const id = await previewByDirectPort(app, portOf(u));
    if (!id) throw new ProbeError("url", 404, `${u.host} 没有对应的预览`);
    const space = (await previewSpace(app, id))!;
    if (userId && !await canViewPreview(app, userId, id)) throw new ProbeError("url", 403, `看不了预览 ${id} 所在的空间`);
    const sub = /^\/~(\d{2,5})(?=\/|$)/.exec(u.pathname);
    const route = await previewRoute(app, id, sub ? Number(sub[1]) : undefined);
    if (route.state !== "running") throw new ProbeError("open", 409, route.state === "starting" ? `预览 ${id} 还在启动，等它起来再采` : `预览 ${id} 没在跑：先打开这个预览（它的链接能把停了的预览再拉起来）`);
    const path = sub ? u.pathname.slice(sub[0].length) || "/" : u.pathname;
    return { url: `http://${dialHost(route.hosts[0])}:${route.port}${path}${u.search}`, spaceId: space, previewId: id };
  }
  if (!LOOPBACK(u.hostname)) throw new ProbeError("url", 400, `无界面快照只打开 omem 的预览地址（/pv/<预览>/…）和这台机器上的开发服务（localhost），${u.host} 不行；本人浏览器里开着的页面用 via=browser`);
  const port = portOf(u);
  if (port === app.config.port || port === previewPort) throw new ProbeError("url", 400, `${u.host} 是 omem 自己的端口，不是开发服务；预览用 /pv/<预览>/… 的地址`);
  const p = (await listPreviews(app)).find((v) => (v.status === "running" || v.status === "starting") && v.ports.some((q) => q.port === port));
  if (p) {
    if (userId && !await canViewPreview(app, userId, p.id)) throw new ProbeError("url", 403, `看不了预览 ${p.id} 所在的空间`);
    return { url: u.href, spaceId: p.space, previewId: p.id };
  }
  if (userId && userId !== OWNER) throw new ProbeError("url", 403, "成员只能对自己看得到的 omem 预览做无界面快照");
  return { url: u.href, spaceId: null, previewId: null };
}

// ---- the browser ---------------------------------------------------------------------------------

export type ProbeBrowserInput = { url: string; viewport: [number, number]; expression: string; signal: AbortSignal };
/** Opens `url` headless at `viewport`, evaluates `expression` there, and takes the visible part as a PNG. */
export type ProbeBrowser = (input: ProbeBrowserInput) => Promise<{ value: unknown; png: Uint8Array | null }>;

let browserForTests: ProbeBrowser | null = null;
/** Tests: replace aad's headless browser (and the check that aad is installed). */
export function setProbeBrowserForTests(fn: ProbeBrowser | null) {
  browserForTests = fn;
}

type Cdp = { send: (method: string, params?: Record<string, unknown>) => Promise<any>; on: (method: string, fn: (params: any) => void) => void; close: () => void };

/** One debugging-protocol session on a page target. */
async function cdpSession(wsUrl: string, signal: AbortSignal): Promise<Cdp> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((ok, no) => {
    ws.onopen = () => ok();
    ws.onerror = () => no(new ProbeError("browser", 502, "连不上无界面浏览器的调试端口"));
  });
  let n = 0;
  const waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
  const listeners = new Map<string, ((p: any) => void)[]>();
  const fail = (e: Error) => {
    for (const w of waiting.values()) w.no(e);
    waiting.clear();
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id === undefined) {
      for (const fn of listeners.get(m.method) ?? []) fn(m.params);
      return;
    }
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.error) w.no(new ProbeError("browser", 502, `浏览器的 ${m.error.message}`));
    else w.ok(m.result);
  };
  ws.onclose = () => fail(new ProbeError("browser", 502, "无界面浏览器的连接断了"));
  signal.addEventListener("abort", () => ws.close(), { once: true });
  return {
    send: (method, params = {}) => new Promise((ok, no) => {
      const id = ++n;
      waiting.set(id, { ok, no });
      ws.send(JSON.stringify({ id, method, params }));
    }),
    on: (method, fn) => listeners.set(method, [...(listeners.get(method) ?? []), fn]),
    close: () => ws.close(),
  };
}

/** aad's headless browser: `browser_open` on a temporary profile, then the page over its debugging port. */
const aadBrowser: ProbeBrowser = async ({ url, viewport, expression, signal }) => {
  const { AadMcp } = await import("../../../adapters/remote/browser/aad.ts");
  // aad only opens a browser on a connection that may give input; nothing here sends any (no control_act).
  const mcp = await new AadMcp(["--allow-input"]).start();
  const stop = () => void mcp.close();
  signal.addEventListener("abort", stop, { once: true });
  try {
    let opened: { port?: unknown; page_id?: unknown } | null = null;
    let failure: Error | null = null;
    for (const browser of ["chrome", "edge", "brave"]) {
      try {
        opened = await mcp.call("browser_open", { browser, headless: true }, 60_000);
        break;
      } catch (e) {
        failure = e as Error;
        if (!/executable not found|not installed|no .+ executable/i.test(failure.message)) break;
      }
    }
    if (!opened) throw new ProbeError("browser", 502, `没能打开无界面浏览器：${failure?.message ?? "aad 没有回答"}`);
    signal.throwIfAborted();
    const port = Number(opened.port);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal })).json() as { id: string; type: string; webSocketDebuggerUrl: string }[];
    const page = targets.find((t) => t.id === String(opened!.page_id)) ?? targets.find((t) => t.type === "page");
    if (!page) throw new ProbeError("browser", 502, "无界面浏览器里没有页面");
    const cdp = await cdpSession(page.webSocketDebuggerUrl, signal);
    try {
      await cdp.send("Page.enable");
      await cdp.send("Network.enable");
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: viewport[0], height: viewport[1], deviceScaleFactor: 1, mobile: false });
      let status: number | null = null;
      let frameId: string | null = null;
      cdp.on("Network.responseReceived", (p) => {
        if (p.type === "Document" && status === null && (!frameId || p.frameId === frameId)) status = p.response?.status ?? null;
      });
      const loaded = new Promise<void>((ok) => cdp.on("Page.loadEventFired", () => ok()));
      const nav = await cdp.send("Page.navigate", { url });
      frameId = nav.frameId ?? null;
      if (nav.errorText) throw new ProbeError("open", 502, `打不开 ${url}：${nav.errorText}`);
      await loaded;
      if (status !== null && status >= 400) throw new ProbeError("open", 502, `打开 ${url} 返回 ${status}`);
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      signal.throwIfAborted();
      const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true });
      if (r.exceptionDetails) throw new ProbeError("script", 502, `页面里的采集脚本出错：${String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "").slice(0, 300)}`);
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" }).catch(() => null);
      return { value: r.result?.value, png: shot?.data ? Buffer.from(shot.data, "base64") : null };
    } finally {
      cdp.close();
    }
  } finally {
    signal.removeEventListener("abort", stop);
    await mcp.close();
  }
};

// ---- the owner hears once that there is no snapshot -------------------------------------------------

async function sayNoProbe(app: App) {
  const { applyVerdicts } = await import("../../../kernel/base/diagnostics/health.ts");
  // Opened once; it stays until a snapshot works again, without repeating.
  await applyVerdicts(app, [{ kind: "page-probe", bad: true, title: ALERT_TITLE, body: `${NO_PROBE}。原型出版本时没有截图和页面检查，uidesign_probe 的 via=server 也用不了。` }], 1, { update: false });
}
async function sayProbeWorks(app: App) {
  const { applyVerdicts, openAlerts } = await import("../../../kernel/base/diagnostics/health.ts");
  if ((await openAlerts(app))["page-probe"]) await applyVerdicts(app, [{ kind: "page-probe", bad: false, title: ALERT_TITLE, body: "" }], 1);
}

// ---- capturing -----------------------------------------------------------------------------------

export type CaptureOptions = {
  selector?: string;
  viewport?: [number, number];
  scene?: string;
  /** The spec whose components are recognized on the page; none: no `comp`. */
  spec?: Spec | null;
  srcAttrs?: string[];
  maxNodes?: number;
  timeoutMs?: number;
  /** Who asks (checked against the preview's space); null or absent: the host itself. */
  userId?: string | null;
};
export type Capture = { probe: Probe; shot: { data: Uint8Array; name: string } | null; target: ServerTarget };

/** Turn what the page script answered into a probe, or say why it is not one. */
export function probeFromResult(value: unknown, source: Probe["source"], url: string, scene?: string): Probe {
  const r = value as CollectResult | null;
  if (!r || typeof r !== "object" || !("ok" in r)) throw new ProbeError("script", 502, "页面里的采集脚本没有交回页面树");
  if (!r.ok) throw new ProbeError("script", 422, r.error);
  if (!r.root || typeof r.root !== "object" || !Array.isArray(r.root.children)) throw new ProbeError("script", 502, "页面里的采集脚本交回的页面树不完整");
  const note = r.notes?.length ? r.notes.join("；") : undefined;
  return { source, url, viewport: r.viewport, dpr: r.dpr, ...(scene ? { scene } : {}), at: new Date().toISOString(), root: r.root, ...(note ? { note } : {}) };
}

/**
 * Open `url` headless and read it: the page as a tree (`Probe`, source `server`) and a screenshot of
 * the visible part. The URL rules are `resolveServerUrl`'s; the timeout covers everything from
 * starting the browser to the screenshot.
 */
export async function captureUrl(app: App, url: string, opts: CaptureOptions = {}): Promise<Capture> {
  const target = await resolveServerUrl(app, url, opts.userId ?? null);
  const browser = browserForTests ?? (toolCommand("aad") ? aadBrowser : null);
  if (!browser) {
    await sayNoProbe(app).catch(() => {});
    throw new ProbeError("no-aad", 409, NO_PROBE);
  }
  const viewport = opts.viewport ?? DEFAULT_VIEWPORT;
  const collect: CollectOptions = { ...(opts.selector ? { selector: opts.selector } : {}), ...(opts.srcAttrs ? { srcAttrs: opts.srcAttrs } : {}),
    ...(opts.maxNodes ? { maxNodes: opts.maxNodes } : {}), components: compMatchers(opts.spec) };
  const ms = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, no) => {
    timer = setTimeout(() => {
      abort.abort();
      no(new ProbeError("timeout", 504, `打开 ${url} 采页面超过 ${Math.round(ms / 1000)} 秒还没完成（页面一直在加载，或开发服务没响应）`));
    }, ms);
  });
  let got: Awaited<ReturnType<ProbeBrowser>>;
  try {
    got = await Promise.race([browser({ url: target.url, viewport, expression: probeExpression(collect), signal: abort.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
  const probe = probeFromResult(got.value, "server", url, opts.scene);
  await sayProbeWorks(app).catch(() => {});
  const host = (URL.parse(url, "http://preview.invalid")?.host ?? "page").replace(/[^\w.-]+/g, "_");
  const shot = got.png?.length ? { data: got.png, name: `probe-${host}-${probe.at.replace(/\D/g, "").slice(0, 14)}.png` } : null;
  return { probe, shot, target };
}

/**
 * What prototypes register (`setSceneCapture`, loops/uidesign/protos/index.ts): a scene's page through
 * `captureUrl`, with the components of the repository's spec recognized (the one for the scene's page
 * and viewport when the repository has several, protos.ts `protoSpecChoice`).
 */
export function sceneCaptureFor(app: App) {
  return async (url: string, opts: { scene: string; protoId: string; version: number; viewport?: [number, number]; path?: string }) => {
    let spec: Spec | null = null;
    try {
      const { getProto, loadProtoSpec } = await import("../protos/index.ts");
      spec = await loadProtoSpec(app, await getProto(app, opts.protoId), opts.path ? { path: opts.path, width: (opts.viewport ?? DEFAULT_VIEWPORT)[0] } : undefined);
    } catch {
      spec = null; // no spec, or one that does not read: the page is read all the same, without components
    }
    const c = await captureUrl(app, url, { scene: opts.scene, spec, ...(opts.viewport ? { viewport: opts.viewport } : {}) });
    return { probe: c.probe, ...(c.shot ? { shot: c.shot } : {}) };
  };
}
