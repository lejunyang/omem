import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { adoptDirectPort, previewRecord, previewRoute, resumePreview, stopPreview, useDirectRange } from "../../../src/kernel/preview/previews.ts";
import { previewShare } from "../../../src/kernel/preview/preview-access.ts";
import { sceneLink, sceneLinkHint } from "../../../src/loops/uidesign/protos/index.ts";
import { registerPreviewHtmlHook, registerPreviewRequestHook } from "../../../src/kernel/preview/preview-hooks.ts";
import { createSession } from "../../../src/kernel/identity/login/sessions.ts";
import { settingsPatch } from "../../../src/kernel/identity/settings-sections.ts";
import { parsePortRange } from "../../../src/core/config.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { noteDirectPorts, previewSibling, sameOrigin } from "../../../src/kernel/http/origin.ts";
import { rewriteDirectLocation } from "../../../src/kernel/preview/preview-open.ts";
import { directReplacements, hostRewriter, isTextual, rewriteHosts } from "../../../src/kernel/preview/preview-rewrite.ts";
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
const canListen = (port: number) =>
  new Promise<boolean>((ok) => {
    const s = createServer();
    s.once("error", () => ok(false)).listen(port, "127.0.0.1", () => s.close(() => ok(true)));
  });
/** `n` consecutive ports nothing listens on, from the high range the system hands out (no well-known ports). */
async function freeRange(n: number): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const from = 30000 + Math.floor(Math.random() * 25000);
    let ok = true;
    for (let p = from; p < from + n && ok; p++) ok = await canListen(p);
    if (ok) return from;
  }
  throw new Error("找不到空闲的端口段");
}
const refused = (port: number) =>
  new Promise<boolean>((ok) => {
    const s = connect(port, "127.0.0.1");
    s.once("connect", () => (s.destroy(), ok(false)));
    s.once("error", () => ok(true));
  });

/** Every split of `text` into two chunks gives what the whole string gives. */
async function throughStream(parts: Buffer[], map: Map<number, string>): Promise<string> {
  const out: Buffer[] = [];
  const t = hostRewriter(map);
  t.on("data", (d: Buffer) => out.push(d));
  const done = new Promise((ok) => t.on("end", ok));
  Readable.from(parts).pipe(t);
  await done;
  return Buffer.concat(out).toString("utf8");
}

describe("rewriting a preview's own addresses", () => {
  const map = directReplacements([5555, 5556], 5555, "omem.example.com", 4401);

  it("replaces only this preview's ports, as host:port", () => {
    expect(rewriteHosts(`<script src="http://localhost:5555/app.js"></script>`, map)).toBe(`<script src="http://omem.example.com:4401/app.js"></script>`);
    expect(rewriteHosts(`fetch("http://127.0.0.1:5556/page")`, map)).toBe(`fetch("http://omem.example.com:4401/~5556/page")`);
    expect(rewriteHosts(`ws://[::1]:5555/hmr`, map)).toBe(`ws://omem.example.com:4401/hmr`);
    // Not this preview's, inside a longer name, or a longer port: untouched.
    for (const s of ["http://localhost:9/x", "mylocalhost:5555", "localhost:55550", "localhost:5557", "a.localhost:5555"]) expect(rewriteHosts(s, map)).toBe(s);
  });

  it("keeps a JSON-escaped address valid JSON", () => {
    const raw = `{"sub":"http:\\/\\/localhost:5556\\/entry.js","api":"http:\\/\\/localhost:5555\\/api"}`;
    expect(JSON.parse(raw).sub).toBe("http://localhost:5556/entry.js");
    expect(JSON.parse(rewriteHosts(raw, map))).toEqual({ sub: "http://omem.example.com:4401/~5556/entry.js", api: "http://omem.example.com:4401/api" });
  });

  it("finds an address cut between two chunks, wherever the cut is", async () => {
    const text = `头部 const a = "http://localhost:5555/x"; const b = 'http://127.0.0.1:5556/y'; 尾部 localhost:5557 [::1]:5555`;
    const whole = rewriteHosts(text, map);
    expect(whole).toContain("omem.example.com:4401/~5556/y");
    const bytes = Buffer.from(text);
    for (let cut = 0; cut <= bytes.length; cut++) expect(await throughStream([bytes.subarray(0, cut), bytes.subarray(cut)], map)).toBe(whole);
    // One byte at a time, and the UTF-8 around it intact.
    expect(await throughStream([...bytes].map((b) => Buffer.from([b])), map)).toBe(whole);
  });

  it("keeps redirects on the preview's port", () => {
    expect(rewriteDirectLocation("http://localhost:5555/login", "/", map)).toBe("http://omem.example.com:4401/login");
    expect(rewriteDirectLocation("http://localhost:5556/a", "/", map)).toBe("http://omem.example.com:4401/~5556/a");
    expect(rewriteDirectLocation("/inner", "/~5556/", map)).toBe("/~5556/inner");
    expect(rewriteDirectLocation("/inner", "/", map)).toBe("/inner");
    expect(rewriteDirectLocation("https://login.example.com/x", "/", map)).toBe("https://login.example.com/x");
  });

  it("rewrites text answers only", () => {
    for (const t of ["text/html; charset=utf-8", "text/javascript", "application/javascript", "text/css", "application/json", "application/manifest+json", "text/plain"]) expect(isTextual(t)).toBe(true);
    for (const t of ["image/png", "font/woff2", "application/octet-stream", "application/wasm", ""]) expect(isTextual(t)).toBe(false);
  });

  it("reads the port range", async () => {
    expect(parsePortRange("4400-4419")).toEqual({ from: 4400, to: 4419 });
    expect(parsePortRange(" 4400 - 4401 ")).toEqual({ from: 4400, to: 4401 });
    expect(parsePortRange("4400")).toEqual({ from: 4400, to: 4400 });
    for (const bad of ["80-90", "4419-4400", "4000-5000", "x", "", undefined]) expect(parsePortRange(bad)).toBeNull();
    // The settings card turns a way off with null or an empty value; the other keys stay.
    const box = await testApp();
    box.config.preview = { ...box.config.preview, port: 4320, ports: "4400-4419", host: "omem.example.com" };
    const next = settingsPatch(box.config, { preview: { ...box.config.preview, ports: null, host: "" } }) as { preview: Record<string, unknown> };
    expect(next.preview).toEqual({ idleMinutes: 30, port: 4320 });
  });

  it("does not take a preview's own port for omem's origin, and gives its same-site requests no login", () => {
    const req = (h: Record<string, string>) => ({ headers: h });
    try {
      expect(previewSibling(req({ "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" }))).toBe(false);
      noteDirectPorts({ from: 4400, to: 4419 });
      expect(sameOrigin(req({ host: "localhost:4317", origin: "http://localhost:4405" }))).toBe(false);
      expect(sameOrigin(req({ host: "omem.example.com:4317", origin: "http://omem.example.com:4419" }))).toBe(false);
      expect(sameOrigin(req({ host: "localhost:4317", origin: "http://localhost:4317" }))).toBe(true);
      expect(previewSibling(req({ "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" }))).toBe(true);
    } finally {
      noteDirectPorts(null);
    }
  });
});

describe("prototype scene links", () => {
  it("open on the preview's own port when its command sets no base path, by path when it does", async () => {
    const box = await testApp();
    const at = new Date().toISOString();
    await run(box.db, "insert into preview_records(id, run_id, space_id, name, base, started_at, direct_port) values(?,?,?,?,?,?,?)", "pvdirect00001", "r1", "shop-web", "原型", "", at, 4401);
    await run(box.db, "insert into preview_records(id, run_id, space_id, name, base, started_at) values(?,?,?,?,?,?)", "pvpath0000001", "r1", "shop-web", "原型", "/pv/pvpath0000001/", at);
    await run(box.db, "insert into preview_records(id, run_id, space_id, name, base, started_at) values(?,?,?,?,?,?)", "pvnone0000001", "r1", "shop-web", "原型", "", at);
    const link = async (id: string) => sceneLink(await previewShare(box, id), "/refund/1", "pending", "__mock=preset:{scene}");
    try {
      // Both ways on.
      box.config.preview = { ...box.config.preview, port: 4320, host: "omem.example.com", ports: "4400-4419" };
      useDirectRange(box, parsePortRange(box.config.preview.ports));
      expect(await link("pvdirect00001")).toBe("http://omem.example.com:4401/refund/1?__mock=preset:pending");
      expect(await link("pvpath0000001")).toBe("http://omem.example.com:4320/pv/pvpath0000001/refund/1?__mock=preset:pending");
      expect(sceneLinkHint(box, true)).toMatch(/要登录 omem/);
      // Only the preview port: a command without the base path has no link, and the hint says so as before.
      box.config.preview = { ...box.config.preview, ports: undefined };
      useDirectRange(box, null);
      expect(await link("pvdirect00001")).toBeNull();
      expect(await link("pvnone0000001")).toBeNull();
      expect(sceneLinkHint(box, false)).toMatch(/场景链接只能本人经 omem peer open 打开/);
      // Neither: as before.
      box.config.preview = { ...box.config.preview, port: undefined };
      expect(await previewShare(box, "pvpath0000001")).toBeNull();
      expect(sceneLinkHint(box, false)).toBe("这台 omem 没有开预览端口（preview.port），场景链接只能本人经 omem peer open 打开。");
    } finally {
      useDirectRange(box, null);
    }
  });
});

describe("a command that starts several dev servers", () => {
  const closers: (() => Promise<unknown> | void)[] = [];
  afterAll(async () => {
    for (const c of closers.reverse()) await c();
  });

  // The sub application is up at once, the main one seconds later (its first build): as in a real monorepo.
  const two = `
    import { createServer } from "node:http";
    const [main, sub] = process.argv.slice(2).map(Number);
    const page = (title) => (req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end("<!doctype html><title>" + title + "</title>"); };
    createServer(page("sub")).listen(sub, "127.0.0.1");
    setTimeout(() => createServer(page("main")).listen(main, "127.0.0.1"), 4000);
  `;
  // One omem for both cases (the previews' timer belongs to the omem that started the first one).
  let env: { box: Awaited<ReturnType<typeof testApp>>; base: string } | null = null;
  async function start(named: boolean) {
    const work = mkdtempSync(join(tmpdir(), "omem-preview-main-"));
    writeFileSync(join(work, "two.mjs"), two);
    if (!env) {
      const made = await testApp();
      made.config.token = "owner-secret";
      const server = await startServer(made, { port: 0, host: "127.0.0.1", quiet: true });
      closers.push(() => server.close());
      env = { box: made, base: `http://127.0.0.1:${(server.server.address() as { port: number }).port}` };
    }
    const { box, base } = env;
    // The sub application on the lower port: without a named port it is the first one that answers with a page.
    const sub = await freeRange(2), main = sub + 1;
    const repo = await createSpace(box, { name: named ? "示例商城前端" : "示例商城管理台", kind: "repo" });
    await updateSpace(box, repo.id, { settings: { setupCommand: "none", previewCommands: `主站${named ? `@${main}` : ""}: "${process.execPath}" two.mjs ${main} ${sub}` } });
    const r = await createRun(box, { userId: "owner", kind: "code", spaceId: repo.id, title: "退款页改版", input: { task: "退款页改版" } });
    await setRunOutput(box, r.id, { appliedTo: [{ space: repo.id, path: work, branch: "feat/refund" }] });
    const auth = { authorization: "Bearer owner-secret", "content-type": "application/json" };
    const p = (await (await fetch(`${base}/api/previews`, { method: "POST", headers: auth, body: JSON.stringify({ run: r.id, space: repo.id }) })).json()) as { id: string; name: string; mainPort: number | null };
    closers.push(() => fetch(`${base}/api/previews/${p.id}`, { method: "DELETE", headers: auth }).catch(() => null));
    return { box, p, main, sub };
  }

  it("named main port (名字@端口): nothing goes to the sub application while the main one is still coming up", async () => {
    const { box, p, main, sub } = await start(true);
    expect(p).toMatchObject({ name: "主站", mainPort: main });
    // The sub application listens first: the preview is still “starting” for whoever opens it.
    await until(async () => { const r = await previewRoute(box, p.id, sub); return r.state === "starting" && (await refused(sub)) === false; });
    expect((await previewRoute(box, p.id)).state).toBe("starting");
    const route = await until(async () => { const r = await previewRoute(box, p.id); return r.state === "running" ? r : null; });
    expect(route).toMatchObject({ port: main, main });
    expect(route.ports).toContain(sub);
    // Its other port is still reachable by number (/~port/).
    expect(await previewRoute(box, p.id, sub)).toMatchObject({ state: "running", port: sub, main });
  }, 90_000);

  it("no named port: the first one that answers with a page, as before", async () => {
    const { box, p, sub } = await start(false);
    expect(p.mainPort).toBeNull();
    const route = await until(async () => { const r = await previewRoute(box, p.id); return r.state === "running" ? r : null; });
    expect(route).toMatchObject({ port: sub, main: sub });
  }, 90_000);
});

describe("a preview made before the previews' own ports were switched on", () => {
  it("gets a port when its link is asked for, and starts again by it; one that was stopped does not", async () => {
    const box = await testApp();
    const at = new Date().toISOString();
    const from = await freeRange(3);
    // Ended with omem (a restart) and for being idle: may start again. Stopped by a person: not.
    await run(box.db, "insert into preview_records(id, run_id, space_id, name, base, started_at, ended_at, end_kind) values(?,?,?,?,?,?,?,?)", "pvold00000001", "r1", "shop-web", "原型", "", at, at, "omem");
    await run(box.db, "insert into preview_records(id, run_id, space_id, name, base, started_at, ended_at, end_kind) values(?,?,?,?,?,?,?,?)", "pvold00000002", "r1", "shop-web", "原型", "", at, at, "stopped");
    await run(box.db, "insert into preview_records(id, run_id, space_id, name, base, started_at, ended_at, end_kind) values(?,?,?,?,?,?,?,?)", "pvold00000003", "r1", "shop-web", "原型", "/pv/pvold00000003/", at, at, "idle");
    try {
      // The range off: nothing to give.
      expect(await adoptDirectPort(box, "pvold00000001")).toBeNull();
      box.config.preview = { ...box.config.preview, host: "omem.example.com", ports: `${from}-${from + 2}` };
      useDirectRange(box, parsePortRange(box.config.preview.ports));
      expect(await previewShare(box, "pvold00000001")).toMatchObject({ url: null, reason: expect.stringContaining("之前开的") });
      expect(await adoptDirectPort(box, "pvold00000001")).toBe(from);
      expect((await previewRecord(box, "pvold00000001"))!.direct_port).toBe(from);
      expect(await previewShare(box, "pvold00000001")).toMatchObject({ url: `http://omem.example.com:${from}/`, via: "direct" });
      // Asked again: the same port.
      expect(await adoptDirectPort(box, "pvold00000001")).toBe(from);
      // Stopped by a person, or opened by path: none.
      expect(await adoptDirectPort(box, "pvold00000002")).toBeNull();
      expect(await adoptDirectPort(box, "pvold00000003")).toBeNull();
      expect((await previewRecord(box, "pvold00000002"))!.direct_port).toBeNull();
      // Its link no longer says “made before the ports”: what stands in the way now is its workspace (gone here).
      expect(await resumePreview(box, "pvold00000001")).toMatchObject({ ok: false, reason: expect.stringContaining("工作区") });
    } finally {
      useDirectRange(box, null);
    }
  });
});

describe("a preview on its own port", () => {
  const closers: (() => Promise<unknown> | void)[] = [];
  afterAll(async () => {
    for (const c of closers.reverse()) await c();
  });

  it("forwards from /, other ports under /~port/, rewrites the addresses and keeps omem's login away", async () => {
    const work = mkdtempSync(join(tmpdir(), "omem-preview-direct-"));
    copyFileSync(join(import.meta.dirname, "../../fixtures", "preview-direct-server.mjs"), join(work, "server.mjs"));
    const command = `"${process.execPath}" server.mjs`;

    const box = await testApp();
    box.config.token = "owner-secret";
    const from = await freeRange(2);
    box.config.preview = { ...box.config.preview, ports: `${from}-${from + 1}` };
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
    let closed = false;
    closers.push(() => (closed ? undefined : server.close()));
    const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
    const api = async <T>(path: string, init: RequestInit & { as?: string } = {}) => {
      const auth: Record<string, string> = init.as ? { cookie: `omem_sid=${init.as}` } : { authorization: "Bearer owner-secret" };
      const res = await fetch(`${base}${path}`, { ...init, headers: { ...auth, ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers as Record<string, string>) } });
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
      return (await res.json()) as T;
    };

    type View = { status: string; base: string; ports: { port: number; page: boolean | null }[]; direct: { port: number | null; reason: string | null } | null; share: { url: string | null; reason: string | null; via: string | null } | null };
    const started = await api<View & { id: string }>("/api/previews", { method: "POST", body: JSON.stringify({ run: r.id, space: repo.id }) });
    const id = started.id;
    expect(started.base).toBe("/");
    expect(started.direct).toEqual({ port: from, reason: null });
    const running = await until(async () => {
      const p = await api<View>(`/api/previews/${id}`);
      return p.status === "running" && p.ports.length === 2 && p.ports.every((x) => x.page !== null) ? p : null;
    });
    const main = running.ports.find((x) => x.page)!.port;
    const sub = running.ports.find((x) => !x.page)!.port;
    const pv = `http://127.0.0.1:${from}`;
    expect(running.share).toEqual({ url: `${pv}/`, reason: null, via: "direct", origin: pv, base: "/" });

    // Who may open it: the same two credentials as the preview port.
    await expect(api(`/api/previews/${id}/ticket`, { method: "POST", as: lin })).rejects.toThrow(/403/);
    const { url: ticketUrl } = await api<{ url: string; via: string }>(`/api/previews/${id}/ticket`, { method: "POST", as: wang });
    expect(ticketUrl).toMatch(new RegExp(`^${pv}/\\?t=`));
    expect((await fetch(`${pv}/`)).status).toBe(403);
    // No omem here: /api is the dev server's, and an omem login gets nobody in.
    expect((await fetch(`${pv}/api/me`, { headers: { authorization: "Bearer owner-secret", cookie: `omem_sid=${wang}` } })).status).toBe(403);
    const swap = await fetch(`${ticketUrl}&x=1`, { redirect: "manual" });
    expect(swap.status).toBe(302);
    expect(swap.headers.get("location")).toBe("/?x=1");
    const setCookie = swap.headers.get("set-cookie")!;
    expect(setCookie).toMatch(new RegExp(`^omem_pv_${id}=[^;]+; Path=/; Max-Age=\\d+; HttpOnly; SameSite=Lax$`));
    const pvCookie = setCookie.split(";")[0];
    const get = (path: string, h: Record<string, string> = {}) => fetch(`${pv}${path}`, { redirect: "manual", headers: { cookie: `${pvCookie}; omem_sid=${wang}; app=1`, ...h } });

    // The page: its own addresses become this port's, another port's under /~port/, others untouched.
    const page = await get("/", { accept: "text/html", "accept-encoding": "gzip" });
    const html = await page.text();
    expect(html).toContain(`<script src="${pv}/assets/app.js">`);
    expect(html).toContain(`data-sub="${pv}/~${sub}/entry.js"`);
    expect(html).toContain(`data-other="http://localhost:9/x"`);
    expect(html).toContain("退款");
    const length = page.headers.get("content-length");
    if (length !== null) expect(Number(length)).toBe(Buffer.byteLength(html));
    const js = await (await get("/assets/app.js")).text();
    expect(js).toBe(`fetch("${pv}/~${sub}/page");const self="127.0.0.1:${from}";const far="mylocalhost:${main}";const longer="localhost:${main}0";`);
    expect((await get("/assets/app.js")).headers.get("etag")).toBeNull();
    expect(JSON.parse(await (await get("/config.json")).text())).toEqual({ sub: `${pv}/~${sub}/entry.js`, api: `${pv}/api` });
    expect(await (await get("/split.js")).text()).toBe(`const a = "${pv}/~${sub}/chunk.js";`);
    // Binary answers pass untouched.
    const png = Buffer.from(await (await get("/logo.png")).arrayBuffer());
    expect(png.subarray(4, -2).toString()).toBe(`localhost:${main}`);
    expect(png.at(-1)).toBe(255);

    // What the dev server is sent: its own path and host, no omem cookie or authorization, nothing compressed.
    const echo = JSON.parse(await (await get("/api/me?q=1", { authorization: "Bearer owner-secret", "accept-encoding": "gzip, br" })).text()) as { url: string; headers: Record<string, string> };
    expect(echo.url).toBe("/api/me?q=1");
    expect(echo.headers.cookie).toBe("app=1");
    expect(echo.headers.authorization).toBeUndefined();
    expect(echo.headers["accept-encoding"]).toBeUndefined();
    expect(echo.headers.host).toBe(`localhost:${main}`);
    expect(echo.headers["x-forwarded-prefix"]).toBeUndefined();
    // Another port of the preview under /~port/, the same origin for the page.
    const subEcho = JSON.parse(await (await get(`/~${sub}/data?x=2`)).text()) as { url: string; headers: Record<string, string> };
    expect(subEcho.url).toBe("/data?x=2");
    expect(subEcho.headers.host).toBe(`localhost:${sub}`);
    expect(await (await get(`/~${sub}/entry.js`)).text()).toBe(`export const chunk = "${pv}/~${sub}/chunk.js";`);
    // Redirects and cookies stay on this port.
    expect((await get("/go")).headers.get("location")).toBe(`${pv}/login`);
    expect((await get(`/~${sub}/go`)).headers.get("location")).toBe(`/~${sub}/inner`);
    expect((await get("/cookie")).headers.getSetCookie()).toEqual(["sid=1; Path=/"]);

    // Hot reload on both ports: the cookie checked, omem's taken off.
    const socketEcho = (path: string, cookie: string) =>
      new Promise<string>((ok, fail) => {
        const req = request(`${pv}${path}`, { headers: { connection: "Upgrade", upgrade: "echo", cookie } });
        req.on("upgrade", (_res, socket) => {
          socket.once("data", (d) => (ok(String(d)), socket.destroy()));
          socket.write("ping");
        });
        req.on("response", (res) => ok(`status ${res.statusCode}`));
        req.on("error", fail);
        req.end();
      });
    expect(await socketEcho("/hmr", `${pvCookie}; omem_sid=${wang}; app=1`)).toBe(`main:ping:/hmr:app=1:localhost:${main}`);
    expect(await socketEcho(`/~${sub}/ws`, `${pvCookie}; app=1`)).toBe(`sub:ping:/ws:app=1:localhost:${sub}`);
    expect(await socketEcho("/hmr", `omem_sid=${wang}`)).toBe("status 403");

    // Hooks run here too, with the root as the browser sees it.
    const seen: { base: string; direct?: number; path: string }[] = [];
    const offHtml = registerPreviewHtmlHook("test", (ctx) => (ctx.preview === id ? `<script>window.__note=1</script>` : null));
    const offReq = registerPreviewRequestHook("test", (req) => {
      seen.push({ base: req.base, direct: req.direct, path: req.path });
      return req.path === "/api/orders" ? { status: 200, headers: { "content-type": "application/json" }, body: `{"mocked":true}` } : null;
    });
    try {
      const hooked = await (await get("/", { accept: "text/html" })).text();
      expect(hooked).toContain(`<head><script>window.__note=1</script><title>`);
      expect(hooked).toContain(`${pv}/assets/app.js`);
      expect(await (await get("/api/orders")).json()).toEqual({ mocked: true });
      expect(seen.at(-1)).toEqual({ base: "/", direct: from, path: "/api/orders" });
    } finally {
      offHtml();
      offReq();
    }

    // A key link: this preview only, until revoked.
    const key = await api<{ id: string; key: string; url: string; via: string }>(`/api/previews/${id}/keys`, { method: "POST", as: wang, body: JSON.stringify({ hours: 24 }) });
    expect(key.url).toBe(`${pv}/?k=${key.key}`);
    expect(key.via).toBe("direct");
    const keyCookie = (await fetch(key.url, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
    expect((await fetch(`${pv}/assets/app.js`, { headers: { cookie: keyCookie } })).status).toBe(200);
    await api(`/api/previews/${id}/keys/${key.id}`, { method: "DELETE", as: wang });
    expect((await fetch(`${pv}/assets/app.js`, { headers: { cookie: keyCookie } })).status).toBe(403);

    // omem's own port: a request from the preview's port with the viewer's login gets none.
    expect((await fetch(`${base}/api/previews/${id}/keys`, { method: "POST", body: "{}", headers: { cookie: `omem_sid=${wang}`, "content-type": "application/json", origin: pv } })).status).toBe(401);
    expect((await fetch(`${base}/api/me`, { headers: { cookie: `omem_sid=${wang}`, "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" } })).status).toBe(401);
    expect((await fetch(`${base}/api/me`, { headers: { cookie: `omem_sid=${wang}`, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" } })).status).toBe(200);

    // The range used up: another repository's preview runs without a port and says why.
    const other = await createSpace(box, { name: "示例商城后台", kind: "repo" });
    await updateSpace(box, other.id, { settings: { previewCommands: `后台: "${process.execPath}" -e "setInterval(function () {}, 1000)"` } });
    await setRunOutput(box, r.id, { appliedTo: [{ space: repo.id, path: work, branch: "feat/refund" }, { space: other.id, path: work, branch: "feat/refund" }] });
    await run(box.db, "insert into preview_records(id, run_id, space_id, name, base, started_at, ended_at, end_kind, direct_port) values(?,?,?,?,?,?,?,?,?)", "pvkept0000000", r.id, other.id, "后台", "", new Date().toISOString(), new Date().toISOString(), "stopped", from + 1);
    await run(box.db, "insert into preview_keys(id, preview_id, key_hash, label, created_by, created_at, expires_at) values(?,?,?,?,?,?,?)", "pkkept", "pvkept0000000", "hash-kept", "", "xiaowang", new Date().toISOString(), new Date(Date.now() + 3600_000).toISOString());
    const crowded = await api<View & { id: string }>("/api/previews", { method: "POST", body: JSON.stringify({ run: r.id, space: other.id }) });
    expect(crowded.direct?.port).toBeNull();
    expect(crowded.direct?.reason).toMatch(/都被别的预览占着/);
    expect((await api<View>(`/api/previews/${crowded.id}`)).share).toMatchObject({ url: null, reason: expect.stringMatching(/都被别的预览占着/) });
    await api(`/api/previews/${crowded.id}`, { method: "DELETE" });
    // Without a live key the ended one's port is taken back.
    await run(box.db, "delete from preview_keys where id = 'pkkept'");
    const roomy = await api<View & { id: string }>("/api/previews", { method: "POST", body: JSON.stringify({ run: r.id, space: other.id }) });
    expect(roomy.direct).toEqual({ port: from + 1, reason: null });
    expect((await previewRecord(box, "pvkept0000000"))!.direct_port).toBeNull();
    await api(`/api/previews/${roomy.id}`, { method: "DELETE" });

    // Stopped for being idle: its port keeps listening, the link starts it again under the same id and port.
    await stopPreview(box, id, "30 分钟没人看，停掉了", "idle");
    const waiting = await get("/", { accept: "text/html" });
    expect(waiting.status).toBe(503);
    expect(await waiting.text()).toContain("预览正在启动");
    const back = await until(async () => {
      const res = await get("/api/back");
      return res.status === 200 ? (JSON.parse(await res.text()) as { url: string }) : null;
    });
    expect(back.url).toBe("/api/back");
    expect((await previewRecord(box, id))!.direct_port).toBe(from);
    expect((await api<View>(`/api/previews/${id}`)).direct).toEqual({ port: from, reason: null });

    // Stopped by its owner: the link says so for a while (410).
    await api(`/api/previews/${id}`, { method: "DELETE" });
    const stopped = await get("/", { accept: "text/html" });
    expect(stopped.status).toBe(410);
    expect(await stopped.text()).toContain("这个预览已经停了");

    // omem stops: every preview port closes.
    closed = true;
    await server.close();
    expect(await refused(from)).toBe(true);
    expect(await refused(from + 1)).toBe(true);
  }, 150_000);

  it("is off without preview.ports: previews are the owner's as before", async () => {
    const work = mkdtempSync(join(tmpdir(), "omem-preview-direct-off-"));
    copyFileSync(join(import.meta.dirname, "../../fixtures", "preview-direct-server.mjs"), join(work, "server.mjs"));
    const box = await testApp();
    box.config.token = "owner-secret";
    const repo = await createSpace(box, { name: "示例商城前端", kind: "repo" });
    await updateSpace(box, repo.id, { settings: { previewCommands: `"${process.execPath}" server.mjs` } });
    const r = await createRun(box, { userId: "owner", kind: "code", spaceId: repo.id, title: "退款页改版", input: { task: "退款页改版" } });
    await setRunOutput(box, r.id, { appliedTo: [{ space: repo.id, path: work, branch: "feat/refund" }] });
    const server = await startServer(box, { port: 0, host: "127.0.0.1", quiet: true });
    closers.push(() => server.close());
    const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
    const auth = { authorization: "Bearer owner-secret", "content-type": "application/json" };
    const p = (await (await fetch(`${base}/api/previews`, { method: "POST", headers: auth, body: JSON.stringify({ run: r.id, space: repo.id }) })).json()) as { id: string; direct: unknown; base: string };
    expect(p.base).toBe("/");
    expect(p.direct).toBeNull();
    expect((await previewRecord(box, p.id))!.direct_port).toBeNull();
    expect(((await (await fetch(`${base}/api/previews/${p.id}`, { headers: auth })).json()) as { share: unknown }).share).toBeNull();
    expect((await fetch(`${base}/api/previews/${p.id}/keys`, { method: "POST", headers: auth, body: "{}" })).status).toBe(409);
    await fetch(`${base}/api/previews/${p.id}`, { method: "DELETE", headers: auth });
  }, 60_000);
});
