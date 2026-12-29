import { deviceInvitation, validPin } from "../identity/login/device-auth.ts";
import { identityPin } from "./secure/identity.ts";
import { connectDevice } from "./secure/connect.ts";
import { withinTx } from "../../core/db.ts";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import type { NodeCard } from "./mesh.ts";
import { activeUser, findUser } from "../../core/users.ts";
import { hostAccount } from "../identity/space-jobs.ts";
import { HttpError, sha256 } from "../../core/util.ts";

/**
 * Peers: other omem instances this one can talk to over HTTP.
 *
 * The typical setup is one instance that runs all the time (capture, schedules) and
 * others (laptops) that pull its data, look at its state and ask it to run checks.
 * Machines need not reach each other directly: a peer can be reached `via` another
 * peer, which forwards the request (`/api/peers/<id>/…`).
 *
 * Pairing is one line each way:
 *   on the server  `omem peer invite` → prints a code
 *   on the client  `omem peer add <code> [--via <peer>]`
 * An omem2 invitation pins the host key and grants one enrollment. The stored token is
 * a grant selector bound to the TLS client identity. Legacy peers hold a bearer instead.
 */
export type Peer = {
  id: string;
  url: string;
  urls?: string[];
  token: string;
  pin?: string;
  via?: string;
  addedAt: string;
  /**
   * It keeps a connection open to this machine and is reached back through it (peer-back.ts): its
   * token for that, and the name it gave. Alone (no `url`, no `via`) it is the only way to it.
   */
  back?: { token: string; pin?: string; since: string; name?: string };
  /** This machine keeps a connection open to it so it can call back (peer-back.ts): the token it was given. */
  serveBack?: { token: string; since: string };
};

/** Reached only over the connection it keeps to this machine. */
export const backOnly = (p: Peer) => !!p.back && !p.url && !p.via;

const fileIn = (home: string) => join(home, "secrets", "peers.json");
const file = (app: App) => fileIn(app.home);

export function nodeId(app: App) {
  return (app.config.node?.id || hostname().split(".")[0] || "omem").toLowerCase().replace(/[^a-z0-9-]+/g, "-");
}

export function deviceLabels(app: App) {
  const localId = nodeId(app);
  const names = new Map(listPeers(app).map(p => [p.id, p.back?.name]));
  return (id?: string | null, fallback = "对等设备") => !id || id === localId || id === "本机"
    ? { local: true, device: app.config.node.id || "本机" }
    : { local: false, device: names.get(id) || fallback };
}

export function listPeers(app: App): Peer[] {
  return pairedIn(app.home);
}

/** The devices paired in a data directory (for code that has no App, like backend availability). */
export function pairedIn(home: string): Peer[] {
  try {
    return JSON.parse(readFileSync(fileIn(home), "utf8")) as Peer[];
  } catch {
    return [];
  }
}

export function savePeers(app: App, peers: Peer[]) {
  mkdirSync(join(app.home, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(file(app), JSON.stringify(peers, null, 2), { mode: 0o600 });
  try {
    chmodSync(file(app), 0o600);
  } catch {}
}

export function findPeer(app: App, id: string): Peer | null {
  return listPeers(app).find((p) => p.id === id) ?? null;
}

/** Check before even probing an old HTTP address for a sync or backup. */
export function syncPeer(app: App, id: string) {
  const peer = findPeer(app, id);
  if (!peer) throw new Error("没有名为 " + id + " 的设备");
  if (!validPin(peer.pin)) throw new Error("加密同步需要用 omem2. 配对码重新添加设备 " + id);
  return peer;
}

const trim = (u: string) => u.replace(/\/+$/, "");
const isLoopback = (host: string) => /^(127\.|localhost$|::1$)/.test(host);

/**
 * Addresses other machines might reach this instance at: each non-loopback IPv4
 * (private LAN ranges first), then the host name. Empty when the service only
 * listens on loopback, since nobody else could connect anyway.
 */
export function localUrls(app: App): string[] {
  const port = app.config.port;
  const host = app.config.host;
  if (isLoopback(host)) return [];
  if (host !== "0.0.0.0" && host !== "::") return [`http://${host}:${port}`];
  const ips = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i!.address);
  const rank = (ip: string) => (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  ips.sort((a, b) => rank(a) - rank(b));
  return [...new Set([...ips.map((ip) => `http://${ip}:${port}`), `http://${hostname()}:${port}`])];
}

/** Whether an omem service is answering on this machine's port. */
export async function serviceRunning(app: App) {
  try {
    const r = await fetch(`http://127.0.0.1:${app.config.port}/api/diag`, { signal: AbortSignal.timeout(2000) });
    return r.status < 500;
  } catch {
    return false;
  }
}

/** Enroll the other device under the inviting account, or a restricted federation account. */
export async function invite(app: App, opts: { url?: string; label?: string; userId: string }) {
  return withinTx(app.db, async () => {
    const owner = opts.userId === (await hostAccount(app)).userId;
    if (!owner && (!opts.userId || !activeUser(await findUser(app, opts.userId)))) throw new HttpError(403, "配对需要有效的用户账号");
    const id = nodeId(app);
    const urls = opts.url ? [trim(opts.url)] : localUrls(app);
    const pin = identityPin(app.home);
    const ticket = await deviceInvitation(app, opts.userId, `${owner ? "peer" : "fed"}:${opts.label ?? "device"}`);
    const code = "omem2." + Buffer.from(JSON.stringify({ id, urls, pin, ...ticket })).toString("base64url");
    return { id, urls, code };
  });
}

type Invite = { id: string; urls: string[] } & ({ pin: string; secret: string; expires: number } | { token: string });
export function decodeInvite(code: string): Invite {
  const m = /^omem([12])\.([A-Za-z0-9_-]+)$/.exec(code.trim());
  if (!m) throw new Error("配对码格式不对（应以 omem2. 开头）");
  const v = JSON.parse(Buffer.from(m[2], "base64url").toString("utf8"));
  const urls: string[] = (v.urls ?? (v.url ? [v.url] : [])).filter(Boolean).map(trim);
  if (typeof v.id !== "string" || !/^[a-z0-9-]+$/.test(v.id)) throw new Error("配对码里的设备名不正确");
  const id = v.id;
  if (m[1] === "1" && typeof v.token === "string" && v.token) return { id, urls, token: v.token };
  if (m[1] !== "2" || !validPin(v.pin) || typeof v.secret !== "string" || !/^[\w-]{43}$/.test(v.secret) || !Number.isSafeInteger(v.expires)) throw new Error("配对码不完整");
  return { id, urls, pin: v.pin, secret: v.secret, expires: v.expires };
}

async function answers(url: string, token: string) {
  try {
    // /api/me answers any token (a service account's too, which may not read the diagnosis).
    const r = await fetch(url + "/api/me", { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * Add (or re-add) a peer from its code. Direct peers keep every address from the
 * code, the first one that answers in front; `via` peers are reached through the
 * middle node, which needs them paired with it under the same id.
 */
export async function addPeer(app: App, code: string, opts: { via?: string; url?: string } = {}) {
  const v = decodeInvite(code);
  if (opts.via && !findPeer(app, opts.via)) throw new Error(`没有名为 ${opts.via} 的设备；先添加它`);
  let urls = opts.url ? [trim(opts.url)] : v.urls;
  if (!opts.via && !urls.length) throw new Error("配对码里没有地址（对方服务只监听本机）；对方把 host 改为 0.0.0.0 后重新 invite，或这里用 --url 指定");
  const peer: Peer = { id: v.id, url: urls[0] ?? "", urls, token: "", via: opts.via, addedAt: new Date().toISOString() };
  if ("pin" in v) {
    if (identityPin(app.home) === v.pin) throw new Error("不能和使用同一身份的设备配对");
    const target = { ...peer, pin: v.pin };
    const old = findPeer(app, v.id);
    const previous = old && !backOnly(old) && (!old.pin || old.pin === v.pin) ? sha256(old.token).slice(0, 16) : undefined;
    const result = await connectDevice(app, target, { invite: v.secret, previous, timeoutMs: 4000 });
    // Never present an old bearer to an unrecognized replacement server.
    const bound = result.handle.startsWith("BOUND ");
    if (bound && (!previous || !old || result.handle.slice(6) !== sha256(old.token))) throw new Error("原配对记录不符，请检查设备");
    const token = bound ? old!.token : result.handle;
    Object.assign(peer, { pin: v.pin, token, url: target.url });
    if (old?.back?.pin === v.pin) peer.back = old.back;
    if (old?.serveBack) {
      const { setServeBack } = await import("./peer-back.ts");
      await setServeBack(app, old.id, false);
    }
  } else {
    if (findPeer(app, v.id)?.pin) throw new Error("已加密配对的设备不能改用旧配对码");
    if (!opts.via) {
      const ok: string[] = [];
      for (const u of urls) if (await answers(u, v.token)) ok.push(u);
      urls = [...ok, ...urls.filter((u) => !ok.includes(u))];
    }
    Object.assign(peer, { token: v.token, url: urls[0] ?? "", urls });
  }
  savePeers(app, [...listPeers(app).filter((p) => p.id !== peer.id), peer]);
  return peer;
}

/** Point a direct peer at a new address (it moved and none of the known ones answer). */
export function setPeerUrl(app: App, id: string, url: string) {
  const peers = listPeers(app);
  const p = peers.find((x) => x.id === id);
  if (!p) throw new Error(`没有名为 ${id} 的设备`);
  p.url = trim(url);
  p.urls = [p.url, ...(p.urls ?? []).filter((u) => u !== p.url)];
  delete p.via;
  savePeers(app, peers);
  return p;
}

/**
 * Forget a device. A direct one is first asked to revoke the token it gave us (`/api/peer/unpair`;
 * best effort: an older or offline device keeps it until `omem user revoke` there). Profiles that
 * used its agents go too.
 */
export async function removePeer(app: App, id: string) {
  const before = listPeers(app);
  const p = before.find((x) => x.id === id);
  let revoked = false;
  if (p && (p.pin || !p.via) && !backOnly(p)) revoked = await peerJson<{ revoked: boolean }>(app, id, "/api/peer/unpair", {}, 5000).then((r) => r.revoked, () => false);
  if (p?.serveBack) await (await import("./peer-back.ts")).setServeBack(app, id, false);
  savePeers(app, listPeers(app).filter((x) => x.id !== id));
  try {
    await dropPeerAgents(app, (x) => x.id === id);
  } catch {
    const token = revoked ? "对方已撤销给本机的令牌。" : "请在对方的设备页确认令牌是否已撤销。";
    const name = /^[a-z0-9][a-z0-9-]*$/.test(id) ? id : "<设备名>";
    throw new HttpError(409, `本机已移除设备「${id}」。${token}本机的 Agent 配置还没清理。检查 config.json 的格式和写入权限，修好后再运行 omem peer remove ${name}。`);
  }
  return { removed: !!p, revoked };
}

/**
 * Stop using some devices' agents here: their profiles go, and roles, the default and the
 * fallback list that named them go back to choosing on their own.
 */
export async function dropPeerAgents(app: App, which: (peer: { id: string; agent: string }) => boolean) {
  const { saveConfigSections } = await import("../../core/config.ts");
  const { agents } = app.config;
  const gone = new Set(agents.profiles.filter((x) => x.peer && which(x.peer)).map((x) => x.id));
  if (!gone.size) return;
  const a = { ...agents, roles: { ...agents.roles } };
  a.profiles = a.profiles.filter((x) => !gone.has(x.id));
  for (const [role, profile] of Object.entries(a.roles)) if (gone.has(profile)) delete a.roles[role];
  if (a.default && gone.has(a.default)) a.default = undefined;
  a.fallback = a.fallback.filter((x) => !gone.has(x.profile));
  await saveConfigSections(app, { agents: a });
}

/**
 * Request a path on a peer. A peer reached `via` another one goes through that peer's
 * forwarding endpoint with that peer's token (any depth, at most a few hops).
 */
export async function peerFetch(app: App, id: string, path: string, init: RequestInit & { timeoutMs?: number } = {}, hops = 0): Promise<Response> {
  if (hops > 4) throw new Error("设备转发层数过多");
  const p = findPeer(app, id);
  if (!p) throw new Error(`没有名为 ${id} 的设备（omem peer list 查看）`);
  if (p.pin) {
    const { deviceFetch } = await import("./secure/request.ts");
    return deviceFetch(app, { ...p, pin: p.pin }, path, init, hops);
  }
  if (/^\/api\/(?:peer\/(?:snapshot|files)|fed\/(?:changes|source))(?:[/?]|$)/.test(path))
    throw new Error("加密同步需要用 omem2. 配对码重新添加设备 " + id);
  if (p.via) return peerFetch(app, p.via, `/api/peers/${encodeURIComponent(p.id)}${path}`, init, hops + 1);
  if (backOnly(p)) return backFetch(app, p, path, init, hops);
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${p.token}`);
  headers.set("x-omem-hops", String(hops));
  const go = (url: string) => fetch(url + path, { ...init, headers, signal: AbortSignal.timeout(init.timeoutMs ?? 120_000) });
  try {
    return await go(p.url);
  } catch (e) {
    // A connection kept from an earlier request can be gone by the time it is used again (a long
    // download, then minutes of unpacking): a read is asked once more before the address is doubted.
    const read = !init.method || /^(get|head)$/i.test(init.method);
    if (read && !/^(TimeoutError|AbortError)$/.test((e as Error).name)) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        return await go(p.url);
      } catch {
        // falls through to the other addresses
      }
    }
    // The address in use stopped answering: try the others from the code once, and
    // remember the one that works.
    for (const u of (p.urls ?? []).filter((u) => u !== p.url)) {
      if (!(await answers(u, p.token))) continue;
      const peers = listPeers(app);
      const q = peers.find((x) => x.id === p.id);
      if (q) {
        q.url = u;
        savePeers(app, peers);
      }
      return go(u);
    }
    // It also keeps a connection open to this machine: go that way.
    if (p.back)
      return backFetch(app, p, path, init, hops).catch(() => {
        throw new Error(`连不上设备 ${p.id}（${p.url}），它也没有反向连过来：${(e as Error).message}`);
      });
    throw new Error(`连不上设备 ${p.id}（${p.url}）：${(e as Error).message}`);
  }
}

/**
 * `peerFetch` over the connection a device keeps to this machine (peer-back.ts): an HTTP request on
 * a stream it opens for it, made into a `Response` like `fetch` gives.
 */
async function backFetch(app: App, p: Peer, path: string, init: RequestInit & { timeoutMs?: number }, hops: number): Promise<Response> {
  const { openBack } = await import("./peer-back.ts");
  const { request } = await import("node:http");
  const { Readable } = await import("node:stream");
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => (headers[k] = v));
  headers.authorization = `Bearer ${p.back!.token}`;
  headers["x-omem-hops"] = String(hops);
  headers.host = `${p.id}.back`;
  let body = init.body == null ? null : typeof init.body === "string" ? init.body : Buffer.from(await new Response(init.body).arrayBuffer());
  if (p.url && path === "/api/peer/exec" && typeof body === "string") {
    const { reverseWorkBody } = await import("../../context/work/peer-work.ts");
    body = reverseWorkBody(body,p.token,p.back!.token);
  }
  if (body !== null) headers["content-length"] = String(Buffer.byteLength(body));
  return new Promise((ok, fail) => {
    const req = request({
      method: init.method ?? "GET",
      path,
      headers,
      // No `agent`: with one (even `false`) Node ignores createConnection.
      createConnection: ((_o: unknown, cb: (e: Error | null, s?: import("node:stream").Duplex) => void) => {
        openBack(app, p.id).then((s) => cb(null, s), (e: Error) => cb(e));
        return undefined;
      }) as never,
    });
    req.setTimeout(init.timeoutMs ?? 120_000, () => req.destroy(Object.assign(new Error("请求超时"), { name: "TimeoutError" })));
    init.signal?.addEventListener("abort", () => req.destroy(Object.assign(new Error("已取消"), { name: "AbortError" })));
    req.on("response", (res) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) for (const x of [v].flat()) h.append(k, x);
      const status = res.statusCode ?? 502;
      const empty = status === 204 || status === 304 || (init.method ?? "GET").toUpperCase() === "HEAD";
      if (empty) res.resume();
      ok(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream), { status, statusText: res.statusMessage, headers: h }));
    });
    req.on("error", (e) => fail(e));
    req.end(body ?? undefined);
  });
}

export async function peerJson<T = unknown>(app: App, id: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
  const res = await peerFetch(app, id, path, body === undefined ? { timeoutMs } : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" }, timeoutMs });
  return peerReply<T>(id, res);
}

async function peerReply<T>(id: string, res: Response): Promise<T> {
  const text = await res.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  if (!res.ok) throw new Error(`${id}：${(data as { error?: string })?.error ?? res.statusText}`);
  return data as T;
}

/** A shared service account can read its card but cannot run device diagnostics. */
export async function probePeer(app: App, id: string, timeoutMs: number): Promise<{ node: string; version: string | null; card?: NodeCard }> {
  const res = await peerFetch(app, id, "/api/diag", { timeoutMs });
  if (res.status !== 403) return peerReply(id, res);
  await res.body?.cancel();
  const card = await peerJson<NodeCard>(app, id, "/api/fed/card", undefined, timeoutMs);
  return { node: card.node, version: null, card };
}

/** The code version this instance runs (git commit of the package, if it is a checkout). */
export function codeVersion(root: string) {
  if (!existsSync(join(root, ".git"))) return null;
  const r = spawnSync("git", ["-C", root, "log", "-1", "--format=%h %cI %s"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * A built plugin page's file (`/plugins/<id>/…`, or the SDK under `/plugins/_sdk/`). Plain path
 * characters only and no dot segments: the URL is passed on as it is, and `..` (or `%2e%2e`) would
 * be resolved on the way into some other path.
 */
export function pluginPageFile(url: string) {
  const path = url.split("?")[0];
  return /^\/plugins\/[a-z_][a-z0-9_]{1,23}\/[A-Za-z0-9_.\-/]*$/.test(path) && !path.split("/").some((s) => s === "." || s === "..");
}

/**
 * A local web server that shows a peer's web UI: every request goes to the peer
 * (through its `via` chain if any) with the paired token, so the browser needs no
 * token and the peer need not be reachable from here. Listens on 127.0.0.1 only.
 * Uploads (multipart) are passed on as they come, direct or through a middle node (one that
 * runs a version from 2026-12-08 on; an older middle node sends on JSON bodies only).
 * Web VS Code (/ide, with its WebSocket) goes through the raw tunnel instead (peer-tunnel.ts).
 */
export async function openPeerUi(app: App, id: string, port = 0) {
  if (!findPeer(app, id)) throw new Error(`没有名为 ${id} 的设备（omem peer list 查看）`);
  const { createServer } = await import("node:http");
  const { Readable } = await import("node:stream");
  const { tunneled, tunnelHttp, tunnelUpgrade } = await import("./peer-tunnel.ts");
  const { trustedLocal } = await import("../http/origin.ts");
  // Everything here goes out with the owner's token: only this machine's browser, not another site's page.
  // A run artifact's file is fetched by a sandboxed report page (Origin: null); its key is the capability.
  const artifact = (req: import("node:http").IncomingMessage) => (req.method === "GET" || req.method === "HEAD") && /^\/api\/artifacts\//.test(req.url ?? "") && req.headers.origin === "null";
  // A plugin page's own files are public build output, and its sandboxed iframe (Origin: null)
  // loads its module script and stylesheet in CORS mode: let those through, with the CORS header.
  const pageFile = (req: import("node:http").IncomingMessage) => (req.method === "GET" || req.method === "HEAD") && pluginPageFile(req.url ?? "");
  const nullOrigin = (req: import("node:http").IncomingMessage) => req.headers.origin === "null" && (artifact(req) || pageFile(req));
  const refuse = (req: import("node:http").IncomingMessage) => !trustedLocal(nullOrigin(req) ? { headers: { ...req.headers, origin: undefined } } : req, req.socket.remoteAddress ?? "", { refuseProxied: app.config.auth.enabled });
  // Previews of the peer's workspaces on the same port numbers here (docs/v2/loops/coding/preview.md).
  const { PreviewForwards } = await import("../preview/preview-forward.ts");
  const forwards = new PreviewForwards(app, id);
  const local = async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    const send = (status: number, body: unknown) => void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    const path = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && path === "/api/local/forwards") return send(200, { forwarder: true, peer: id, forwards: forwards.list() });
    if (req.method === "POST" && path === "/api/local/forwards") {
      let b: { preview?: unknown; ports?: unknown } = {};
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        b = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      } catch {}
      const ports = Array.isArray(b.ports) ? b.ports.map(Number).filter((p) => Number.isInteger(p) && p > 0 && p < 65536) : [];
      if (typeof b.preview !== "string" || !/^[\w-]+$/.test(b.preview)) return send(400, { error: "preview 不对" });
      return send(200, await forwards.open(b.preview, ports));
    }
    const m = /^\/api\/local\/forwards\/([\w-]+)$/.exec(path);
    if (req.method === "DELETE" && m) return send(200, { closed: forwards.close(m[1]) });
    send(404, { error: "没有这个本机接口" });
  };
  const server = createServer(async (req, res) => {
    if (refuse(req)) return void res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("只接受本机浏览器直接打开的请求");
    if (/^\/api\/local\/forwards(\/|\?|$)/.test(req.url ?? "")) return local(req, res);
    if (tunneled(req.url ?? "/")) return tunnelHttp(app, id, req.url ?? "/", req, res);
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers: Record<string, string> = {};
      for (const h of ["content-type", "accept", "last-event-id", "range", "if-none-match", "if-modified-since"]) {
        const v = req.headers[h];
        if (typeof v === "string") headers[h] = v;
      }
      const body = chunks.length && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined;
      const up = await peerFetch(app, id, req.url ?? "/", { method: req.method, headers, body, timeoutMs: 24 * 3600_000 });
      const out: Record<string, string> = {};
      // fetch already decoded the body; length and encoding no longer apply.
      up.headers.forEach((v, k) => {
        if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) out[k] = v;
      });
      // Added here as well: a middle node older than 2026-11-07 (d25fbf62) drops the peer's own.
      if (pageFile(req)) out["access-control-allow-origin"] = "*";
      res.writeHead(up.status, out);
      if (!up.body) return void res.end();
      const stream = Readable.fromWeb(up.body as never);
      req.on("close", () => stream.destroy());
      stream.on("error", () => res.end());
      stream.pipe(res);
    } catch (e) {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json", ...(pageFile(req) ? { "access-control-allow-origin": "*" } : {}) });
      res.end(JSON.stringify({ error: (e as Error).message }));
    }
  });
  server.on("upgrade", (req, socket, head) => {
    if (refuse(req)) return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    if (tunneled(req.url ?? "/")) tunnelUpgrade(app, id, req.url ?? "/", req, socket, head);
    else socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
  });
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(port, "127.0.0.1", () => ok()));
  const addr = server.address() as { port: number };
  return { url: `http://127.0.0.1:${addr.port}`, forwards, close: () => new Promise((r) => (forwards.closeAll(), server.close(r))) };
}
