import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { stopPreview } from "../../../src/kernel/preview/previews.ts";
import { insertAt, registerPreviewHtmlHook, registerPreviewRequestHook } from "../../../src/kernel/preview/preview-hooks.ts";
import { createSession } from "../../../src/kernel/identity/login/sessions.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { notePreviewListener, previewSibling, sameOrigin } from "../../../src/kernel/http/origin.ts";
import { rewriteLocation, rewriteSetCookie, upstreamHeaders } from "../../../src/kernel/preview/preview-open.ts";
import { testApp } from "../../helpers.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => Promise<T | null | undefined | false>, ms = 45_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error("等不到");
    await sleep(300);
  }
}
const freePort = () =>
  new Promise<number>((ok, fail) => {
    const s = createServer();
    s.once("error", fail).listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });

describe("preview port helpers", () => {
  it("keeps the dev server's cookies under the preview's path and drops ones named like omem's", () => {
    const base = "/pv/pvab12/";
    expect(rewriteSetCookie("sid=1; Path=/; Domain=localhost; HttpOnly", base)).toBe("sid=1; Path=/pv/pvab12/; HttpOnly");
    expect(rewriteSetCookie("sid=1", base)).toBe("sid=1; Path=/pv/pvab12/");
    expect(rewriteSetCookie("sid=1; path=/pv/pvab12/admin", base)).toBe("sid=1; Path=/pv/pvab12/admin");
    expect(rewriteSetCookie("sid=1; Path=/admin", base)).toBe("sid=1; Path=/pv/pvab12/admin");
    expect(rewriteSetCookie("omem_sid=forged; Path=/", base)).toBeNull();
    expect(rewriteSetCookie("omem_pv_pvab12=forged", base)).toBeNull();
  });

  it("keeps redirects on the preview", () => {
    const base = "/pv/pvab12/";
    expect(rewriteLocation("/login", base, [5173])).toBe("/pv/pvab12/login");
    expect(rewriteLocation("/pv/pvab12/login", base, [5173])).toBe("/pv/pvab12/login");
    expect(rewriteLocation("http://localhost:5173/pv/pvab12/x", base, [5173])).toBe("/pv/pvab12/x");
    expect(rewriteLocation("http://127.0.0.1:5173/x", base, [5173])).toBe("/pv/pvab12/x");
    expect(rewriteLocation("https://login.example.com/x", base, [5173])).toBe("https://login.example.com/x");
    expect(rewriteLocation("sub/page", base, [5173])).toBe("sub/page");
  });

  it("sends the dev server no omem cookie, no authorization, and its own host and origin", () => {
    const h = upstreamHeaders({ host: "omem.example.com:4320", cookie: "omem_sid=s; app=1; omem_pv_pvab12=c; theme=dark", authorization: "Bearer t", origin: "http://omem.example.com:4320", "x-forwarded-for": "1.2.3.4", accept: "text/html", connection: "keep-alive" }, 5173, "/pv/pvab12/");
    expect(h).toEqual({ host: "localhost:5173", origin: "http://localhost:5173", cookie: "app=1; theme=dark", accept: "text/html", "x-forwarded-proto": "http", "x-forwarded-prefix": "/pv/pvab12" });
    const ws = upstreamHeaders({ host: "h", connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "k" }, 5173, "/pv/pvab12/", { upgrade: true });
    expect(ws).toMatchObject({ connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "k" });
  });

  it("inserts after <head>, holding only the start of the page", () => {
    const at = (s: string, final = false) => insertAt(Buffer.from(s), final);
    expect(at("<!doctype html><html><head lang=x><title>")).toBe("<!doctype html><html><head lang=x>".length);
    expect(at("<!doctype html><html>")).toBeNull();
    expect(at("<!doctype html><html>", true)).toBe("<!doctype html><html>".length);
    expect(at("<html><body>hi")).toBe("<html>".length);
    expect(at("<p>bare</p>", true)).toBe(0);
    // <header> is not <head>.
    expect(at("<html><header>", true)).toBe("<html>".length);
  });

  it("does not take the preview port's origin for omem's own, and gives no login to its same-site requests", () => {
    const req = (h: Record<string, string>) => ({ headers: h });
    try {
      expect(sameOrigin(req({ host: "localhost:4317", origin: "http://localhost:4320" }))).toBe(true);
      expect(previewSibling(req({ "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" }))).toBe(false);
      notePreviewListener(4320);
      expect(sameOrigin(req({ host: "localhost:4317", origin: "http://localhost:4320" }))).toBe(false);
      expect(sameOrigin(req({ host: "omem.example.com:4317", origin: "http://omem.example.com:4320" }))).toBe(false);
      expect(sameOrigin(req({ host: "localhost:4317", origin: "http://localhost:4317" }))).toBe(true);
      expect(previewSibling(req({ "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" }))).toBe(true);
      expect(previewSibling(req({ "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" }))).toBe(false);
      expect(previewSibling(req({ "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" }))).toBe(false);
      notePreviewListener(4320, "https://pv.example.com");
      expect(sameOrigin(req({ host: "omem.example.com", origin: "https://pv.example.com" }))).toBe(false);
      expect(sameOrigin(req({ host: "omem.example.com", origin: "https://omem.example.com" }))).toBe(true);
    } finally {
      notePreviewListener(null);
    }
  });
});

describe("previews opened by path on the preview port", () => {
  const closers: (() => Promise<unknown> | void)[] = [];
  afterAll(async () => {
    for (const c of closers.reverse()) await c();
  });

  it("lets members and key links in, keeps omem's login away from the dev server, and starts an idle one again", async () => {
    const work = mkdtempSync(join(tmpdir(), "omem-preview-open-"));
    // A dev server serving under the base path it is given (as `vite --base` would): a page, an asset,
    // what it was sent, a cookie, a redirect, a body echo and a socket echo.
    writeFileSync(join(work, "server.mjs"), `
      import { createServer } from "node:http";
      import { gzipSync } from "node:zlib";
      const base = process.argv[2];
      let hits = 0;
      const s = createServer((req, res) => {
        hits++;
        const path = req.url.split("?")[0];
        if (!path.startsWith(base)) return void (res.writeHead(404), res.end("outside base " + req.url));
        const rest = path.slice(base.length);
        if (rest === "") {
          const html = Buffer.from("<!doctype html><html><head><title>退款</title></head><body>退款页</body></html>");
          if (/gzip/.test(req.headers["accept-encoding"] ?? "")) return void (res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip" }), res.end(gzipSync(html)));
          return void (res.writeHead(200, { "content-type": "text/html; charset=utf-8" }), res.end(html));
        }
        if (rest === "assets/app.js") return void (res.writeHead(200, { "content-type": "text/javascript" }), res.end("console.log('退款')"));
        if (rest === "echo") return void (res.writeHead(200, { "content-type": "application/json" }), res.end(JSON.stringify({ url: req.url, headers: req.headers, hits })));
        if (rest === "body") { let b = ""; req.on("data", (d) => (b += d)); return void req.on("end", () => (res.writeHead(200), res.end("got:" + b))); }
        if (rest === "cookie") return void (res.writeHead(200, { "set-cookie": ["sid=1; Path=/; Domain=localhost", "omem_sid=forged; Path=/"] }), res.end("ok"));
        if (rest === "go") return void (res.writeHead(302, { location: "/elsewhere" }), res.end());
        res.writeHead(404); res.end("no " + rest);
      });
      s.on("upgrade", (req, socket) => {
        socket.write("HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: echo\\r\\n\\r\\n");
        socket.on("data", (d) => socket.write("echo:" + d + ":" + (req.headers.cookie ?? "") + ":" + req.headers.host));
      });
      s.listen(0, "127.0.0.1", () => console.log("dev server on " + s.address().port + " under " + base));
    `);
    const node = process.execPath;
    const command = process.platform === "win32" ? `"${node}" server.mjs %OMEM_PREVIEW_BASE%` : `"${node}" server.mjs "$OMEM_PREVIEW_BASE"`;

    const box = await testApp();
    box.config.token = "owner-secret";
    const pvPort = await freePort();
    box.config.preview = { ...box.config.preview, port: pvPort };
    const repo = await createSpace(box, { name: "示例商城前端", kind: "repo" });
    await updateSpace(box, repo.id, { settings: { previewCommands: `商城: ${command}` } });
    const r = await createRun(box, { userId: "owner", kind: "code", spaceId: repo.id, title: "退款页改版", input: { task: "退款页改版" } });
    await setRunOutput(box, r.id, { appliedTo: [{ space: repo.id, path: work, branch: "feat/refund" }] });
    await createUser(box, { id: "xiaowang", name: "小王" });
    await addMember(box, repo.id, "xiaowang", "reader");
    await createUser(box, { id: "xiaolin", name: "小林" });
    const wang = (await createSession(box, "xiaowang", { via: "lark" })).token;
    const lin = (await createSession(box, "xiaolin", { via: "lark" })).token;
    const server = await startServer(box, { port: 0, host: "127.0.0.1", quiet: true });
    closers.push(() => server.close());
    const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
    const pv = `http://127.0.0.1:${pvPort}`;
    const api = async <T>(path: string, init: RequestInit & { as?: string } = {}) => {
      const auth: Record<string, string> = init.as ? { cookie: `omem_sid=${init.as}` } : { authorization: "Bearer owner-secret" };
      const res = await fetch(`${base}${path}`, { ...init, headers: { ...auth, ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers as Record<string, string>) } });
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
      return (await res.json()) as T;
    };

    const started = await api<{ id: string; base: string }>("/api/previews", { method: "POST", body: JSON.stringify({ run: r.id, space: repo.id }) });
    const id = started.id;
    expect(started.base).toBe(`/pv/${id}/`);
    const running = await until(async () => {
      const p = await api<{ status: string; ports: { page: boolean | null }[]; log: string; share: { url: string | null } }>(`/api/previews/${id}`);
      return p.status === "running" && p.ports[0]?.page !== null ? p : null;
    });
    expect(running.log).toContain(`under /pv/${id}/`);
    expect(running.ports[0].page).toBe(true);
    expect(running.share.url).toBe(`${pv}/pv/${id}/`);

    // A member of the repository sees the preview (no command, folder or log) and gets a ticket; someone else does not.
    const asWang = await api<{ command: string; log: string; share: { url: string } }>(`/api/previews/${id}`, { as: wang });
    expect(asWang).toMatchObject({ command: "", log: "", share: { url: `${pv}/pv/${id}/` } });
    await expect(api(`/api/previews/${id}`, { as: lin })).rejects.toThrow(/403/);
    await expect(api(`/api/previews/${id}/ticket`, { method: "POST", as: lin })).rejects.toThrow(/403/);
    const { url: ticketUrl } = await api<{ url: string }>(`/api/previews/${id}/ticket`, { method: "POST", as: wang });
    expect(ticketUrl).toMatch(new RegExp(`^${pv}/pv/${id}/\\?t=`));

    // Nothing but /pv/ on that port, and nothing without a cookie.
    expect((await fetch(`${pv}/api/me`, { headers: { authorization: "Bearer owner-secret" } })).status).toBe(404);
    expect((await fetch(`${pv}/pv/${id}/`)).status).toBe(403);
    expect((await fetch(`${pv}/pv/${id}`, { redirect: "manual" })).headers.get("location")).toBe(`/pv/${id}/`);

    // The ticket becomes this path's cookie, once.
    const swap = await fetch(ticketUrl, { redirect: "manual" });
    expect(swap.status).toBe(302);
    expect(swap.headers.get("location")).toBe(`/pv/${id}/`);
    const setCookie = swap.headers.get("set-cookie")!;
    expect(setCookie).toMatch(new RegExp(`^omem_pv_${id}=[^;]+; Path=/pv/${id}/; Max-Age=\\d+; HttpOnly; SameSite=Lax$`));
    const pvCookie = setCookie.split(";")[0];
    expect((await fetch(ticketUrl, { redirect: "manual" })).status).toBe(403);

    // With the cookie: omem's own cookies and the authorization header never reach the dev server; its own cookie does.
    const get = (path: string, h: Record<string, string> = {}) => fetch(`${pv}/pv/${id}/${path}`, { redirect: "manual", headers: { cookie: `${pvCookie}; omem_sid=${wang}; app=1`, ...h } });
    const echo = (await (await get("echo", { authorization: "Bearer owner-secret" })).json()) as { url: string; headers: Record<string, string> };
    expect(echo.url).toBe(`/pv/${id}/echo`);
    expect(echo.headers.cookie).toBe("app=1");
    expect(echo.headers.authorization).toBeUndefined();
    expect(echo.headers.host).toMatch(/^localhost:\d+$/);
    // Resources under the base path; the dev server's cookies and redirects stay on the preview.
    expect(await (await get("assets/app.js")).text()).toBe("console.log('退款')");
    expect((await get("cookie")).headers.getSetCookie()).toEqual([`sid=1; Path=/pv/${id}/`]);
    expect((await get("go")).headers.get("location")).toBe(`/pv/${id}/elsewhere`);
    expect(await (await fetch(`${pv}/pv/${id}/body`, { method: "POST", body: "退款单", headers: { cookie: pvCookie } })).text()).toBe("got:退款单");

    // Hot reload: a socket on the preview's path, its cookie checked, omem's cookie taken off.
    const socketEcho = (cookie: string) =>
      new Promise<string>((ok, fail) => {
        const req = request(`${pv}/pv/${id}/hmr`, { headers: { connection: "Upgrade", upgrade: "echo", cookie } });
        req.on("upgrade", (_res, socket) => {
          socket.once("data", (d) => (ok(String(d)), socket.destroy()));
          socket.write("ping");
        });
        req.on("response", (res) => ok(`status ${res.statusCode}`));
        req.on("error", fail);
        req.end();
      });
    expect(await socketEcho(`${pvCookie}; omem_sid=${wang}; app=1`)).toMatch(/^echo:ping:app=1:localhost:\d+$/);
    expect(await socketEcho(`omem_sid=${wang}`)).toBe("status 403");

    // Hooks: one snippet after <head> of a compressed page, one request answered without the dev server.
    const offHtml = registerPreviewHtmlHook("test", (ctx) => (ctx.preview === id ? `<script>window.__note=1</script>` : null));
    const offReq = registerPreviewRequestHook("test", async (req) => (req.path === "/api/orders" ? { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ mocked: true, by: "userId" in req.viewer ? req.viewer.userId : null }) } : null));
    try {
      const pageRes = await get("", { accept: "text/html", "accept-encoding": "gzip" });
      expect(pageRes.headers.get("content-encoding")).toBeNull();
      expect(await pageRes.text()).toBe("<!doctype html><html><head><script>window.__note=1</script><title>退款</title></head><body>退款页</body></html>");
      const before = ((await (await get("echo")).json()) as { hits: number }).hits;
      expect(await (await get("api/orders")).json()).toEqual({ mocked: true, by: "xiaowang" });
      expect(((await (await get("echo")).json()) as { hits: number }).hits).toBe(before + 1);
    } finally {
      offHtml();
      offReq();
    }
    expect(await (await get("", { accept: "text/html" })).text()).not.toContain("__note");

    // A key link: for this preview only, until revoked.
    const key = await api<{ id: string; key: string; url: string }>(`/api/previews/${id}/keys`, { method: "POST", as: wang, body: JSON.stringify({ hours: 24, label: "给设计看" }) });
    expect(key.url).toBe(`${pv}/pv/${id}/?k=${key.key}`);
    await run(box.db, "insert into preview_records(id, run_id, space_id, name, base, started_at, ended_at, end_kind) values(?,?,?,?,?,?,?,?)", "pvother000000", r.id, repo.id, "商城", "/pv/pvother000000/", new Date().toISOString(), new Date().toISOString(), "stopped");
    expect((await fetch(`${pv}/pv/pvother000000/?k=${key.key}`, { redirect: "manual" })).status).toBe(403);
    const keySwap = await fetch(key.url, { redirect: "manual" });
    expect(keySwap.status).toBe(302);
    const keyCookie = keySwap.headers.get("set-cookie")!.split(";")[0];
    expect((await fetch(`${pv}/pv/${id}/assets/app.js`, { headers: { cookie: keyCookie } })).status).toBe(200);
    // The same cookie name and value on another preview's path is not that preview's.
    expect((await fetch(`${pv}/pv/pvother000000/`, { headers: { cookie: keyCookie.replace(id, "pvother000000") } })).status).toBe(403);
    expect((await api<{ keys: { id: string; active: boolean; label: string }[] }>(`/api/previews/${id}/keys`, { as: wang })).keys).toMatchObject([{ id: key.id, active: true, label: "给设计看" }]);
    await expect(api(`/api/previews/${id}/keys/${key.id}`, { method: "DELETE", as: lin })).rejects.toThrow(/403/);
    await api(`/api/previews/${id}/keys/${key.id}`, { method: "DELETE", as: wang });
    expect((await fetch(`${pv}/pv/${id}/assets/app.js`, { headers: { cookie: keyCookie } })).status).toBe(403);
    expect((await fetch(key.url, { redirect: "manual" })).status).toBe(403);

    // omem's own port: a request the preview page makes with the viewer's login gets none.
    const keysBody = JSON.stringify({ hours: 1 });
    expect((await fetch(`${base}/api/previews/${id}/keys`, { method: "POST", body: keysBody, headers: { cookie: `omem_sid=${wang}`, "content-type": "application/json", origin: pv } })).status).toBe(401);
    expect((await fetch(`${base}/api/me`, { headers: { cookie: `omem_sid=${wang}`, "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" } })).status).toBe(401);
    expect((await fetch(`${base}/api/me`, { headers: { cookie: `omem_sid=${wang}`, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" } })).status).toBe(200);

    // Stopped for being idle: opening it starts it again under the same id, with a waiting page meanwhile.
    await stopPreview(box, id, "30 分钟没人看，停掉了", "idle");
    const waiting = await get("", { accept: "text/html" });
    expect(waiting.status).toBe(503);
    expect(await waiting.text()).toContain("预览正在启动");
    const back = await until(async () => {
      const res = await get("echo");
      return res.status === 200 ? ((await res.json()) as { url: string }) : null;
    });
    expect(back.url).toBe(`/pv/${id}/echo`);
    expect((await api<{ status: string; id: string }>(`/api/previews/${id}`)).status).toBe("running");

    // Stopped by its owner: the link says so instead of starting it.
    await api(`/api/previews/${id}`, { method: "DELETE" });
    const stopped = await get("", { accept: "text/html" });
    expect(stopped.status).toBe(410);
    expect(await stopped.text()).toContain("这个预览已经停了");
  }, 120_000);
});
