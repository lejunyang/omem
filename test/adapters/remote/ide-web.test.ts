import { spawn, spawnSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import { decryptVsda, detachIdeWeb, ideFolder, stopIdeWeb, updateIdeServer, withPlainContext } from "../../../src/adapters/remote/ide/ide-web.ts";
import { ideProcessFile, readIdeProcess, stopIdeProcess, writeIdeProcess } from "../../../src/adapters/remote/ide/ide-process.ts";
import { serverFiles, serverPlatform } from "../../../src/adapters/remote/ide/ide-download.ts";
import { addPeer, invite, openPeerUi } from "../../../src/kernel/peers/peers.ts";
import { createUser, OWNER } from "../../../src/core/users.ts";
import { createSession } from "../../../src/kernel/identity/login/sessions.ts";
import { testApp } from "../../helpers.ts";

/**
 * A stand-in for `code serve-web`: answers only with the connection token cookie, echoes what it
 * got (path, cookies) over HTTP, and echoes frames after a WebSocket-style upgrade.
 */
const dir = mkdtempSync(join(tmpdir(), "omem-ide-"));
writeFileSync(join(dir, "fake-serve-web.mjs"), `
import { createServer } from "node:http";
const a = process.argv.slice(2);
const at = (k) => a[a.indexOf(k) + 1];
const token = at("--connection-token");
const ok = (req) => (req.headers.cookie ?? "").includes("vscode-tkn=" + token);
let hits = 0;
const s = createServer((req, res) => {
  if (!ok(req)) { res.writeHead(403); return res.end("forbidden"); }
  if (req.url.includes("waiting=1")) {
    res.writeHead(202, { "content-type": "text/html", "set-cookie": "vscode-test=kept; Path=/" });
    return res.end("downloading");
  }
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    // The workbench page, as serve-web writes it for a Chinese browser.
    if ((req.headers.accept ?? "").includes("text/html")) {
      res.writeHead(200, { "content-type": "text/html", "transfer-encoding": "chunked" });
      res.write('<!-- ae:' + (req.headers["accept-encoding"] ?? "none") + ' --><script type="module" src="/ide/stable-x/static/out/nls.messages.js"></script>');
      return res.end('<script type="module" src="https://www.vscode-unpkg.net/nls/' + "c".repeat(40) + '/1.144.0/zh-cn/nls.messages.js"></script>');
    }
    // A build's static file: counted, to see whether omem asked again.
    if (req.url.includes("/static/out/big.js")) {
      hits++;
      res.writeHead(200, { "content-type": "text/javascript", "cache-control": "public, max-age=31536000" });
      return res.end("x".repeat(100000) + " ae:" + (req.headers["accept-encoding"] ?? "none") + " hit " + hits);
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ path: req.url, method: req.method, cookie: req.headers.cookie, auth: req.headers.authorization ?? null, fwd: req.headers["x-forwarded-host"] ?? null, base: at("--server-base-path"), commit: a.includes("--commit-id") ? at("--commit-id") : null, body, omemUrl: process.env.OMEM_URL ?? null, omemToken: process.env.OMEM_TOKEN ?? null }));
  });
});
s.on("upgrade", (req, socket) => {
  if (!ok(req)) return socket.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\n");
  socket.on("data", (d) => socket.write("echo:" + d));
});
s.listen(Number(at("--port")), at("--host"));
`);
const fake = process.platform === "win32" ? join(dir, "fake.cmd") : join(dir, "fake.sh");
writeFileSync(fake, process.platform === "win32" ? `@"${process.execPath}" "${join(dir, "fake-serve-web.mjs")}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fake-serve-web.mjs")}" "$@"\n`);
if (process.platform !== "win32") chmodSync(fake, 0o755);

const app = await testApp();
// Settings and extensions from this machine's real VS Code stay out of tests.
// Server builds: serve-web's own download (the fake has none) unless a test sets the update service.
app.config.ide = { web: { command: fake, reuseSettings: false, updateUrl: "off" } };
app.config.token = "owner-secret";
const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
afterAll(async () => {
  // serve-web outlives omem's close on purpose; a test stops it itself.
  stopIdeWeb();
  await server.close();
  app.db.close();
});

// Members never get it: /api/ide/open is outside the member routes (http.ts MEMBER_ROUTES).
describe("web VS Code under /ide", () => {
  it("lets only the owner in, through a session cookie, and adds serve-web's token on the way", async () => {
    // A configured token: loopback alone is not enough.
    expect((await fetch(`${base}/ide/`)).status).toBe(401);
    expect((await fetch(`${base}/api/ide/open`, { redirect: "manual" })).status).toBe(401);

    // A link from the page: the token as a query, like downloads.
    const s = await fetch(`${base}/api/ide/open?folder=${encodeURIComponent("/srv/work/shop web")}&token=owner-secret`, { redirect: "manual" });
    expect(s.status).toBe(302);
    expect(s.headers.get("location")).toBe("/ide/?folder=%2Fsrv%2Fwork%2Fshop%20web");
    expect(ideFolder("E:\\work\\shop")).toBe("/e:/work/shop");
    const cookie = s.headers.get("set-cookie")!.split(";")[0];
    expect(s.headers.get("set-cookie")).toMatch(/Path=\/ide; HttpOnly/);

    const r = await fetch(`${base}/ide/static/x.js?folder=a`, { headers: { cookie: `${cookie}; other=1` } });
    expect(r.status).toBe(200);
    const seen = await r.json();
    expect(seen.path).toBe("/ide/static/x.js?folder=a");
    expect(seen.base).toBe("/ide");
    expect(seen.cookie).toMatch(/vscode-tkn=[0-9a-f]{48}/);
    expect(seen.cookie).toContain("other=1");
    expect(seen.cookie).not.toContain("omem_ide");
    // serve-web addresses its WebSocket from this: the host the browser used, not its own port.
    expect(seen.fwd).toBe(new URL(base).host);

    // Bodies pass through unparsed.
    const posted = await fetch(`${base}/ide/api/x`, { method: "POST", headers: { cookie, "content-type": "application/octet-stream" }, body: "raw-bytes" });
    expect((await posted.json()).body).toBe("raw-bytes");

    // A made-up cookie is not a session.
    expect((await fetch(`${base}/ide/`, { headers: { cookie: "omem_ide=nope" } })).status).toBe(401);
  }, 30000);

  it("gives the page omem's translated strings instead of the CDN's, the omem extension and omem's address", async () => {
    stopIdeWeb();
    // A downloaded build and an older Chinese language pack in this omem's data directory.
    const commit = "c".repeat(40);
    const ide = join(app.home, "ide");
    mkdirSync(join(ide, "cli", "serve-web", commit, "out"), { recursive: true });
    writeFileSync(join(ide, "cli", "serve-web", commit, "out", "nls.keys.json"), JSON.stringify([["vs/a", ["copy", "newer"]]]));
    writeFileSync(join(ide, "cli", "serve-web", commit, "out", "nls.messages.json"), JSON.stringify(["Copy", "Newer"]));
    const packDir = join(ide, "server", "extensions", "ms-ceintl.vscode-language-pack-zh-hans-1.131.0");
    mkdirSync(join(packDir, "translations"), { recursive: true });
    writeFileSync(join(packDir, "package.json"), JSON.stringify({ name: "vscode-language-pack-zh-hans", publisher: "MS-CEINTL", version: "1.131.0", contributes: { localizations: [{ languageId: "zh-cn", translations: [{ id: "vscode", path: "./translations/main.i18n.json" }] }] } }));
    writeFileSync(join(packDir, "translations", "main.i18n.json"), JSON.stringify({ contents: { "vs/a": { copy: "复制" } } }));
    // Listed the way VS Code records an install (an earlier test's start already wrote the list).
    const list = join(ide, "server", "extensions", "extensions.json");
    const before = existsSync(list) ? JSON.parse(readFileSync(list, "utf8")) : [];
    writeFileSync(list, JSON.stringify([...before, { identifier: { id: "ms-ceintl.vscode-language-pack-zh-hans" }, version: "1.131.0", relativeLocation: "ms-ceintl.vscode-language-pack-zh-hans-1.131.0" }]));

    const s = await fetch(`${base}/api/ide/open?token=owner-secret`, { redirect: "manual" });
    const cookie = s.headers.get("set-cookie")!.split(";")[0];
    // omem's own extension went in before serve-web started, next to the pack.
    const listed = JSON.parse(readFileSync(join(ide, "server", "extensions", "extensions.json"), "utf8")) as { identifier: { id: string } }[];
    expect(listed.map((e) => e.identifier.id)).toContain("omem.omem-vscode");
    expect(existsSync(join(ide, "server", "extensions", "omem.omem-vscode-0.1.0", "out", "extension.js"))).toBe(true);

    const page = await (await fetch(`${base}/ide/`, { headers: { cookie, accept: "text/html", "accept-encoding": "gzip, br" } })).text();
    expect(page).toContain("<!-- ae:none -->");
    expect(page).not.toContain("vscode-unpkg.net");
    expect(page).toContain(`<script type="module" src="/ide/_omem/nls/${commit}/zh-cn.js"></script>`);
    const strings = await fetch(`${base}/ide/_omem/nls/${commit}/zh-cn.js`, { headers: { cookie } });
    expect(strings.headers.get("content-type")).toMatch(/javascript/);
    expect(await strings.text()).toContain('_VSCODE_NLS_MESSAGES=["复制","Newer"]');
    const plain = await fetch(strings.url, { headers: { cookie, "accept-encoding": "gzip;q=0" } });
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await plain.text()).toContain('_VSCODE_NLS_MESSAGES=["复制","Newer"]');
    // Asked again on each load; sent again only when the strings changed.
    expect(strings.headers.get("etag")).toBeTruthy();
    expect((await fetch(`${base}/ide/_omem/nls/${commit}/zh-cn.js`, { headers: { cookie, "if-none-match": strings.headers.get("etag")! } })).status).toBe(304);
    // Not without the session; not for a build or language it has nothing for.
    expect((await fetch(`${base}/ide/_omem/nls/${commit}/zh-cn.js`)).status).toBe(401);
    expect((await fetch(`${base}/ide/_omem/nls/${"d".repeat(40)}/zh-cn.js`, { headers: { cookie } })).status).toBe(404);

    // The extension host inherits serve-web's environment: this omem's address and token.
    const seen = await (await fetch(`${base}/ide/x`, { headers: { cookie } })).json();
    expect(seen.omemUrl).toBe(base);
    expect(seen.omemToken).toBe("owner-secret");
  }, 60000);

  it("gzips a build's static files once and keeps them, for a browser that takes gzip", async () => {
    const s = await fetch(`${base}/api/ide/open?token=owner-secret`, { redirect: "manual" });
    const cookie = s.headers.get("set-cookie")!.split(";")[0];
    const url = `${base}/ide/stable-${"e".repeat(40)}/static/out/big.js`;
    const first = await fetch(url, { headers: { cookie, "accept-encoding": "gzip, deflate, br" } });
    expect(first.headers.get("content-encoding")).toBe("gzip");
    expect(Number(first.headers.get("content-length"))).toBeLessThan(10000);
    expect(first.headers.get("cache-control")).toContain("immutable");
    const body = await first.text();
    // serve-web was asked for it uncompressed, once.
    expect(body).toMatch(/^x{100000} ae:none hit 1$/);
    const again = await fetch(url, { headers: { cookie, "accept-encoding": "gzip" } });
    expect(again.headers.get("content-encoding")).toBe("gzip");
    expect(await again.text()).toBe(body);
    // Without gzip it comes from serve-web as it was; without the session not at all.
    const plain = await fetch(url, { headers: { cookie, "accept-encoding": "identity" } });
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await plain.text()).toMatch(/hit 2$/);
    for (const encoding of ["br, gzip;q=0", "*;q=1, gzip; q=0.000", "gzip-alt", "identity, gzip;q=0.5"]) {
      const res = await fetch(url, { headers: { cookie, "accept-encoding": encoding } });
      expect(res.headers.get("content-encoding"), encoding).toBeNull();
      expect(await res.text()).toContain("ae:" + encoding);
    }
    for (const encoding of ["br, GZip; q=0.8", "*;q=0.5", "gzip, *;q=0"]) {
      const res = await fetch(url, { headers: { cookie, "accept-encoding": encoding } });
      expect(res.headers.get("content-encoding"), encoding).toBe("gzip");
      expect(await res.text()).toBe(body);
    }
    expect((await fetch(url, { headers: { "accept-encoding": "gzip" } })).status).toBe(401);
  }, 30000);

  it("passes WebSocket upgrades through with the same check", async () => {
    const s = await fetch(`${base}/api/ide/open?token=owner-secret`, { redirect: "manual" });
    const cookie = s.headers.get("set-cookie")!.split(";")[0];
    const upgrade = (headers: Record<string, string>) =>
      new Promise<{ status: number; echo?: string }>((ok, fail) => {
        const req = request(`${base}/ide/remote`, { headers: { connection: "Upgrade", upgrade: "websocket", ...headers } });
        req.on("upgrade", (res, socket) => {
          socket.once("data", (d) => (ok({ status: res.statusCode!, echo: String(d) }), socket.destroy()));
          socket.write("ping");
        });
        req.on("response", (res) => ok({ status: res.statusCode! }));
        req.on("error", fail);
        req.end();
      });
    expect(await upgrade({ cookie })).toEqual({ status: 101, echo: "echo:ping" });
    expect((await upgrade({})).status).toBe(401);
  }, 30000);

  it("reuses a complete cached build across folders and restarts, skipping incomplete downloads", async () => {
    stopIdeWeb();
    const root = join(app.home, "ide", "cli", "serve-web");
    const commit = "a".repeat(40);
    const good = join(root, commit);
    for (const file of [process.platform === "win32" ? "node.exe" : "node", "out/server-main.js", process.platform === "win32" ? "bin/code-server.cmd" : "bin/code-server", "product.json"]) {
      const path = join(good, file);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, file === "product.json" ? JSON.stringify({ version: "1.144.0" }) : "fake");
    }
    // Newer-looking directories left by interrupted downloads are not complete builds.
    for (const name of ["b".repeat(40), "d".repeat(40) + ".staging"]) {
      mkdirSync(join(root, name), { recursive: true });
      utimesSync(join(root, name), new Date(), new Date(Date.now() + 60000));
    }
    for (const folder of ["/srv/work/shop", "/srv/work/docs"]) {
      const s = await fetch(`${base}/api/ide/open?folder=${encodeURIComponent(folder)}&token=owner-secret`, { redirect: "manual" });
      expect(s.status).toBe(302);
      const cookie = s.headers.get("set-cookie")!.split(";")[0];
      const seen = await (await fetch(`${base}${s.headers.get("location")}`, { headers: { cookie } })).json();
      expect(seen.commit).toBe(commit);
      expect(seen.path).toContain(encodeURIComponent(folder));
      stopIdeWeb();
    }
  }, 30000);

  it("keeps download waits in one page and preserves serve-web's cookies", async () => {
    const s = await fetch(`${base}/api/ide/open?token=owner-secret`, { redirect: "manual" });
    const cookie = s.headers.get("set-cookie")!.split(";")[0];
    const waiting = await fetch(`${base}/ide/?waiting=1`, { headers: { cookie, accept: "text/html" } });
    expect(waiting.status).toBe(202);
    expect(waiting.headers.get("cache-control")).toBe("no-store");
    expect(waiting.headers.get("set-cookie")).toContain("vscode-test=kept");
    const page = await waiting.text();
    expect(page).toContain("所有项目共用");
    expect(page).not.toContain('http-equiv="refresh"');
    expect(page).not.toContain("第一次打开，正在下载这一版");
  }, 30000);

  it("downloads the first server build itself, showing its progress, and fetches newer ones in the background", async () => {
    stopIdeWeb();
    const root = join(app.home, "ide", "cli", "serve-web");
    rmSync(root, { recursive: true, force: true });
    // A stand-in for the update service: announces a build and serves it as an archive, slowly.
    const builds: Record<string, Buffer> = {};
    const build = (commit: string, version: string) => {
      const work = mkdtempSync(join(tmpdir(), "omem-build-"));
      for (const file of serverFiles()) {
        const path = join(work, "vscode-server-web", file);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, file === "product.json" ? JSON.stringify({ version, commit }) : "fake");
      }
      // tar preserves directory times at second precision; distinct builds must have distinct ages.
      const builtAt = new Date(1_700_000_000_000 + Object.keys(builds).length * 1000);
      utimesSync(join(work, "vscode-server-web"), builtAt, builtAt);
      expect(spawnSync("tar", ["-czf", "build.tar.gz", "vscode-server-web"], { cwd: work }).status).toBe(0);
      builds[commit] = readFileSync(join(work, "build.tar.gz"));
      rmSync(work, { recursive: true, force: true });
    };
    // Commit ids that look like real ones. On Windows, Defender can hold up starting tar for one or
    // two seconds when its arguments carry a run of one character (`.omem-eeee….tar.gz`), longer
    // than the waits below.
    const commitOf = (version: string) => createHash("sha1").update(version).digest("hex");
    let latest = { commit: commitOf("1.150.0"), version: "1.150.0" };
    build(latest.commit, latest.version);
    let release!: () => void;
    let gate = new Promise<void>((ok) => (release = ok));
    const updates: HttpServer = createServer(async (req, res) => {
      if (req.url === `/api/update/${serverPlatform()}/stable/latest`) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ version: latest.commit, productVersion: latest.version, url: `http://127.0.0.1:${(updates.address() as { port: number }).port}/dl/${latest.commit}.tar.gz`, sha256hash: createHash("sha256").update(builds[latest.commit]).digest("hex") }));
      }
      const body = builds[/\/dl\/([0-9a-f]{40})/.exec(req.url ?? "")?.[1] ?? ""];
      if (!body) return void res.writeHead(404).end();
      res.writeHead(200, { "content-length": String(body.length) });
      res.write(body.subarray(0, 10));
      await gate;
      res.end(body.subarray(10));
    });
    await new Promise<void>((ok) => updates.listen(0, "127.0.0.1", ok));
    app.config.ide.web.updateUrl = `http://127.0.0.1:${(updates.address() as { port: number }).port}`;
    try {
      // The link still opens the page; the page shows the download while it goes.
      const s = await fetch(`${base}/api/ide/open?token=owner-secret`, { redirect: "manual" });
      expect(s.status).toBe(302);
      const cookie = s.headers.get("set-cookie")!.split(";")[0];
      const page = await fetch(`${base}/ide/`, { headers: { cookie, accept: "text/html" } });
      expect(page.status).toBe(202);
      expect(await page.text()).toContain("/ide/__omem/server-download");
      const progress = async () => (await fetch(`${base}/ide/__omem/server-download`, { headers: { cookie } })).json();
      await expect.poll(async () => (await progress()).download?.received).toBe(10);
      const during = await progress();
      expect(during).toMatchObject({ ready: false, download: { purpose: "first", state: "downloading", commit: latest.commit, version: "1.150.0", total: builds[latest.commit].length } });
      // Without a build nothing else opens yet.
      expect((await fetch(`${base}/ide/static/x.js`, { headers: { cookie } })).status).toBe(503);
      release();
      await expect.poll(async () => (await progress()).ready).toBe(true);
      expect((await progress()).download.state).toBe("ready");
      const seen = await (await fetch(`${base}/ide/x`, { headers: { cookie } })).json();
      expect(seen.commit).toBe(latest.commit);

      // A newer build comes out: the running one stays until the next start, then the new one runs.
      const old = latest.commit;
      latest = { commit: commitOf("1.151.0"), version: "1.151.0" };
      build(latest.commit, latest.version);
      gate = Promise.resolve();
      await updateIdeServer(app);
      expect((await (await fetch(`${base}/ide/x`, { headers: { cookie } })).json()).commit).toBe(old);
      expect(readdirSync(root).filter((d) => !d.startsWith(".")).sort()).toEqual([old, latest.commit].sort());
      stopIdeWeb();
      const again = await fetch(`${base}/api/ide/open?token=owner-secret`, { redirect: "manual" });
      const cookie2 = again.headers.get("set-cookie")!.split(";")[0];
      expect((await (await fetch(`${base}/ide/x`, { headers: { cookie: cookie2 } })).json()).commit).toBe(latest.commit);
      // Older builds go once a newer one is there and the old one no longer runs.
      latest = { commit: commitOf("1.152.0"), version: "1.152.0" };
      build(latest.commit, latest.version);
      await updateIdeServer(app);
      expect(readdirSync(root).filter((d) => !d.startsWith(".")).sort()).toEqual([commitOf("1.151.0"), latest.commit].sort());
    } finally {
      release();
      app.config.ide.web.updateUrl = "off";
      stopIdeWeb();
      await new Promise((ok) => updates.close(ok));
    }
  }, 60000);

  it("says which CLI it would run, and why it cannot when the configured one is not there", async () => {
    const owner = { headers: { authorization: "Bearer owner-secret" } };
    expect(await (await fetch(`${base}/api/ide/cli`, owner)).json()).toEqual({ command: fake, found: fake });
    stopIdeWeb();
    app.config.ide.web.command = join(dir, "no-such-code");
    expect((await (await fetch(`${base}/api/ide/cli`, owner)).json()).found).toBeNull();
    const s = await fetch(`${base}/api/ide/open?token=owner-secret`, { redirect: "manual" });
    expect(s.status).toBe(503);
    expect(await s.text()).toMatch(/找不到 .*no-such-code：在运行页/);
    // The server keeps running.
    expect((await fetch(`${base}/api/me`, owner)).status).toBe(200);
    app.config.ide.web.command = fake;
  });

  it("reports a CLI that does not start instead of taking the server down", async () => {
    stopIdeWeb();
    const broken = join(dir, process.platform === "win32" ? "broken.cmd" : "broken.sh");
    writeFileSync(broken, process.platform === "win32" ? "@exit /b 3\r\n" : "#!/bin/sh\nexit 3\n");
    if (process.platform !== "win32") chmodSync(broken, 0o755);
    app.config.ide.web.command = broken;
    const s = await fetch(`${base}/api/ide/open?token=owner-secret`, { redirect: "manual" });
    expect(s.status).toBe(503);
    expect(await s.text()).toMatch(/没能启动网页版 VS Code/);
    app.config.ide.web.command = fake;
  });

  it("opens through `omem peer open`, also via a middle node, WebSocket included", async () => {
    app.config.node.id = "box";
    const middle = await testApp();
    middle.config.node.id = "mid";
    middle.config.token = "middle-secret";
    const mid = await startServer(middle, { port: 0, host: "127.0.0.1", quiet: true });
    const midUrl = `http://127.0.0.1:${(mid.server.address() as { port: number }).port}`;
    await addPeer(middle, (await invite(app, { userId: "owner", url: base })).code);
    const laptop = await testApp();
    await addPeer(laptop, (await invite(middle, { userId: "owner", url: midUrl })).code);
    await addPeer(laptop, (await invite(app, { userId: "owner", url: base })).code, { via: "mid" });
    // "box" is reached through "mid": laptop → mid (/api/peers/box/…) → box.
    {
      const ui = await openPeerUi(laptop, "box");
      try {
        const s = await fetch(`${ui.url}/api/ide/open?folder=${encodeURIComponent("/srv/work/shop")}`, { redirect: "manual" });
        expect(s.status).toBe(302);
        expect(s.headers.get("location")).toBe("/ide/?folder=%2Fsrv%2Fwork%2Fshop");
        // The browser can load VS Code's HTTP compatibility script through both TLS links.
        const compat = await fetch(ui.url + "/ide/__omem/plain-context.js");
        expect(compat.status).toBe(200);
        expect(await compat.text()).toContain("isSecureContext");
        // No browser-side credentials needed here: the paired device authenticates the tunnel.
        const seen = await (await fetch(`${ui.url}/ide/static/x.js`)).json();
        expect(seen.path).toBe("/ide/static/x.js");
        expect(seen.auth).toBeNull();
        expect(seen.fwd).toBe(new URL(ui.url).host);
        const posted = await fetch(`${ui.url}/ide/api/x`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: "raw-bytes" });
        expect((await posted.json()).body).toBe("raw-bytes");
        // Plugin pages load their modules in CORS mode from a sandboxed frame: the middle node keeps the header.
        const sdk = await fetch(`${ui.url}/plugins/_sdk/omem.js`);
        if (sdk.status === 200) expect(sdk.headers.get("access-control-allow-origin")).toBe("*");
        const echo = await new Promise<string>((ok, fail) => {
          const req = request(`${ui.url}/ide/remote`, { headers: { connection: "Upgrade", upgrade: "websocket" } });
          req.on("upgrade", (_res, socket) => {
            socket.once("data", (d) => (ok(String(d)), socket.destroy()));
            socket.write("ping");
          });
          req.on("response", (res) => fail(new Error(`status ${res.statusCode}`)));
          req.on("error", fail);
          req.end();
        });
        expect(echo).toBe("echo:ping");
      } finally {
        await ui.close();
      }
    }
    // The middle node relays only for its owner.
    expect((await fetch(`${midUrl}/api/peers/box/ide/`)).status).toBe(401);
    await mid.close();
    middle.db.close();
    laptop.db.close();
  }, 30000);

  it("lets a plain http:// page sign its connection: vsda decrypted here, VS Code's own decryption left out", async () => {
    const commit = "e".repeat(40);
    const serverDir = join(app.home, "ide", "cli", "serve-web", commit);
    mkdirSync(join(serverDir, "node_modules", "vsda", "rust", "web"), { recursive: true });
    const license = ["MICROSOFT SOFTWARE LICENSE TERMS, a stand-in long enough for a few rounds of keys", "second line of the stand-in license text", "third"];
    writeFileSync(join(serverDir, "product.json"), JSON.stringify({ serverLicense: license }));
    const wasm = Buffer.concat([Buffer.from("0061736d01000000", "hex"), randomBytes(100)]);
    // Shipped encrypted round after round; VS Code decrypts in order, so encrypt in reverse.
    const key = Buffer.from(license.join("\n"));
    const rounds: number[] = [];
    for (let n = 0; n + 48 < key.length; n += 48) rounds.push(n);
    expect(rounds.length).toBeGreaterThan(1);
    let data = wasm;
    for (const n of rounds.reverse()) {
      const c = createCipheriv("aes-256-cbc", key.subarray(n + 16, n + 48), key.subarray(n, n + 16));
      data = Buffer.concat([c.update(data), c.final()]);
    }
    writeFileSync(join(serverDir, "node_modules", "vsda", "rust", "web", "vsda_bg.wasm"), data);
    expect(decryptVsda(serverDir).equals(wasm)).toBe(true);

    const auth = { authorization: "Bearer owner-secret" };
    const got = await fetch(`${base}/ide/__omem/vsda.wasm?commit=${commit}`, { headers: auth });
    expect(got.headers.get("content-type")).toBe("application/wasm");
    expect(Buffer.from(await got.arrayBuffer()).equals(wasm)).toBe(true);
    expect((await fetch(`${base}/ide/__omem/vsda.wasm?commit=${commit}`)).status).toBe(401);
    expect((await fetch(`${base}/ide/__omem/vsda.wasm?commit=../x`, { headers: auth })).status).toBe(400);
    expect((await fetch(`${base}/ide/__omem/vsda.wasm?commit=${"f".repeat(40)}`, { headers: auth })).status).toBe(404);

    // The page carries the script right after the metas it edits and reads.
    const page = `<meta id="vscode-workbench-web-configuration" data-settings="{&quot;productConfiguration&quot;:{&quot;a&quot;:1}}">\n<meta id="vscode-workbench-web-base-url" data-settings="/ide/stable-${commit}/static">\n<body>`;
    expect(withPlainContext(page)).toContain(`/static"><script src="/ide/__omem/plain-context.js"></script>\n<body>`);
    const script = await (await fetch(`${base}/ide/__omem/plain-context.js`, { headers: auth })).text();
    // In a page without a secure context: the license key goes, the module comes from omem.
    const attrs: Record<string, string> = { config: JSON.stringify({ productConfiguration: { a: 1 } }), base: `/ide/stable-${commit}/static` };
    const el = (k: string) => ({ getAttribute: () => attrs[k], setAttribute: (_: string, v: string) => (attrs[k] = v) });
    const fetched: { url: string; init?: unknown }[] = [];
    const window: Record<string, unknown> = { isSecureContext: false, fetch: (url: string, init?: unknown) => (fetched.push({ url, init }), Promise.resolve("ok")) };
    const document = { getElementById: (id: string) => (id === "vscode-workbench-web-configuration" ? el("config") : id === "vscode-workbench-web-base-url" ? el("base") : null) };
    runInNewContext(script, { window, document, URL, console });
    expect(JSON.parse(attrs.config)).toEqual({ productConfiguration: { a: 1, serverLicense: [] } });
    await (window.fetch as (u: string) => Promise<unknown>)(`http://10.0.0.7:4317/ide/stable-${commit}/static/node_modules/vsda/rust/web/vsda_bg.wasm`);
    await (window.fetch as (u: string) => Promise<unknown>)("http://10.0.0.7:4317/ide/stable-x/static/out/other.js");
    expect(fetched.map((f) => f.url)).toEqual([`/ide/__omem/vsda.wasm?commit=${commit}`, "http://10.0.0.7:4317/ide/stable-x/static/out/other.js"]);
    // https or localhost: the page is left alone.
    expect(() => runInNewContext(script, { window: { isSecureContext: true, fetch: () => null }, document: { getElementById: () => { throw new Error("must not touch the page"); } }, URL, console })).not.toThrow();
  });

  it("opens at the configured web address (an IP over http) for the owner's login, also with no /ide session yet", async () => {
    // Logging in on, no token configured, the page reached by IP from another machine: the browser
    // sends that address as Host and Origin, so loopback trust does not apply.
    stopIdeWeb();
    const saved = { token: app.config.token, auth: app.config.auth.enabled, webUrl: app.config.webUrl };
    app.config.token = undefined;
    app.config.auth.enabled = true;
    app.config.webUrl = "http://10.0.0.7:4317";
    const at = "10.0.0.7:4317";
    const page = { host: at, accept: "text/html" };
    const owner = (await createSession(app, OWNER, { via: "lark" })).token;
    await createUser(app, { id: "xiaowang", name: "小王" });
    const member = (await createSession(app, "xiaowang", { via: "lark" })).token;
    const restricted = (await createSession(app, OWNER, { via: "lark", restricted: true })).token;
    const send = (path: string, headers: Record<string, string>) =>
      new Promise<{ status: number; location?: string; cookie?: string; body: string }>((ok, fail) => {
        const req = request(`${base}${path}`, { headers }, (res) => {
          let body = "";
          res.on("data", (d) => (body += d)).on("end", () => ok({ status: res.statusCode!, location: res.headers.location, cookie: res.headers["set-cookie"]?.[0], body }));
        });
        req.on("error", fail);
        req.end();
      });
    const upgrade = (headers: Record<string, string>) =>
      new Promise<number>((ok, fail) => {
        const req = request(`${base}/ide/remote`, { headers: { connection: "Upgrade", upgrade: "websocket", ...headers } });
        req.on("upgrade", (res, socket) => (ok(res.statusCode!), socket.destroy()));
        req.on("response", (res) => ok(res.statusCode!));
        req.on("error", fail);
        req.end();
      });
    try {
      // The run page's button: the login cookie opens it, the /ide session comes along.
      const open = await send(`/api/ide/open?folder=${encodeURIComponent("/srv/work/shop")}`, { host: at, cookie: `omem_sid=${owner}` });
      expect(open.status).toBe(302);
      const ide = open.cookie!.split(";")[0];
      expect((await send("/ide/?folder=%2Fsrv%2Fwork%2Fshop", { ...page, cookie: `${ide}; omem_sid=${owner}` })).status).toBe(200);
      expect(await upgrade({ host: at, origin: `http://${at}`, cookie: `${ide}; omem_sid=${owner}` })).toBe(101);

      // Opened again later, from a bookmark or after omem restarted (the /ide session lives in
      // memory): the owner's login is enough, page and WebSocket alike.
      const seen = JSON.parse((await send("/ide/x", { host: at, cookie: `omem_ide=gone; omem_sid=${owner}` })).body);
      expect(seen.cookie).not.toContain("omem_sid");
      expect(seen.cookie).toMatch(/vscode-tkn=/);
      expect((await send("/ide/?folder=%2Fsrv%2Fwork%2Fshop", { ...page, cookie: `omem_sid=${owner}` })).status).toBe(200);
      expect(await upgrade({ host: at, origin: `http://${at}`, cookie: `omem_sid=${owner}` })).toBe(101);

      // Not for another site's WebSocket carrying the cookie, a member, a restricted login, nobody.
      expect(await upgrade({ host: at, origin: "http://evil.example", cookie: `omem_sid=${owner}` })).toBe(401);
      expect((await send("/ide/", { ...page, cookie: `omem_sid=${member}` })).status).toBe(401);
      expect(await upgrade({ host: at, origin: `http://${at}`, cookie: `omem_sid=${member}` })).toBe(401);
      expect((await send("/ide/", { ...page, cookie: `omem_sid=${restricted}` })).status).toBe(401);
      expect((await send("/ide/", page)).status).toBe(401);
      expect(await upgrade({ host: at, origin: `http://${at}` })).toBe(401);
      expect((await send("/api/ide/open", { host: at, cookie: `omem_sid=${member}` })).status).toBe(403);
      // A browser page without a session is sent to log in and come back, not left on a bare 401.
      const anon = await send("/ide/?folder=%2Fsrv%2Fwork%2Fshop", page);
      expect(anon.body).toContain("#/login");

      // On this machine (no token configured), loopback still opens it without a login; a reverse
      // proxy on this machine does not count as this machine once logging in is on.
      expect((await send("/ide/x", { host: `127.0.0.1:${new URL(base).port}` })).status).toBe(200);
      expect((await send("/ide/x", { host: `127.0.0.1:${new URL(base).port}`, "x-forwarded-for": "10.0.0.9" })).status).toBe(401);
    } finally {
      Object.assign(app.config, { token: saved.token, webUrl: saved.webUrl });
      app.config.auth.enabled = saved.auth;
      stopIdeWeb();
    }
  }, 30000);
});

describe("serve-web across omem restarts", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const parentOf = (pid: number) => Number(
    (process.platform === "win32"
      ? spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ParentProcessId`], { encoding: "utf8", windowsHide: true })
      : spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" })
    ).stdout.trim(),
  );
  /** Open /ide as the page does; what serve-web saw (its token in the cookie) and what omem recorded. */
  const open = async () => {
    const s = await fetch(`${base}/api/ide/open?token=owner-secret`, { redirect: "manual" });
    expect(s.status).toBe(302);
    const cookie = s.headers.get("set-cookie")!.split(";")[0];
    const seen = await (await fetch(`${base}/ide/x`, { headers: { cookie } })).json();
    return { token: /vscode-tkn=([0-9a-f]{48})/.exec(seen.cookie)![1], commit: seen.commit as string | null, recorded: readIdeProcess(app.home)! };
  };

  it("uses the serve-web an earlier omem started again, with its port and token, and starts another once it is gone", async () => {
    stopIdeWeb();
    const first = await open();
    expect(first.recorded).toMatchObject({ token: first.token, cli: fake });
    expect(alive(first.recorded.pid)).toBe(true);
    // Started through the launcher: not a child of omem, so a supervisor stopping omem's tree leaves it.
    expect(parentOf(first.recorded.pid)).not.toBe(process.pid);
    // The token is only in this file, readable by the owner alone.
    if (process.platform !== "win32") expect(statSync(ideProcessFile(app.home)).mode & 0o777).toBe(0o600);

    // A package upgrade while the server stays alive must reach new extension hosts.
    const stamp = join(app.home, "ide", "server", "extensions", "omem.omem-vscode-0.1.0", ".omem-source.json");
    const digest = JSON.parse(readFileSync(stamp, "utf8")).digest;
    writeFileSync(stamp, JSON.stringify({ digest: "previous" }));
    // omem goes away (its close only lets go) and the next one takes the same serve-web.
    detachIdeWeb();
    expect(alive(first.recorded.pid)).toBe(true);
    const again = await open();
    expect(JSON.parse(readFileSync(stamp, "utf8")).digest).toBe(digest);
    expect(again.token).toBe(first.token);
    expect(again.recorded).toEqual(first.recorded);

    // Gone (killed, the machine restarted): a new one, new port and token.
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(first.recorded.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    else process.kill(-first.recorded.pid, "SIGKILL");
    await expect.poll(() => alive(first.recorded.pid)).toBe(false);
    detachIdeWeb();
    const fresh = await open();
    expect(fresh.recorded.pid).not.toBe(first.recorded.pid);
    expect(fresh.token).not.toBe(first.token);
    stopIdeWeb();
    await expect.poll(() => alive(fresh.recorded.pid)).toBe(false);
    expect(existsSync(ideProcessFile(app.home))).toBe(false);
  }, 60000);

  it("starts another when the CLI or the server build changed, stopping the old one", async () => {
    stopIdeWeb();
    const first = await open();
    // Another CLI configured.
    const other = join(dir, process.platform === "win32" ? "fake2.cmd" : "fake2.sh");
    writeFileSync(other, readFileSync(fake));
    if (process.platform !== "win32") chmodSync(other, 0o755);
    app.config.ide.web.command = other;
    try {
      detachIdeWeb();
      const second = await open();
      expect(second.recorded).toMatchObject({ cli: other });
      expect(second.token).not.toBe(first.token);
      await expect.poll(() => alive(first.recorded.pid)).toBe(false);
    } finally {
      app.config.ide.web.command = fake;
    }
    // A newer server build downloaded meanwhile: the next omem runs it.
    const before = await (async () => (detachIdeWeb(), open()))();
    const commit = createHash("sha1").update("1.160.0").digest("hex");
    const build = join(app.home, "ide", "cli", "serve-web", commit);
    for (const file of [process.platform === "win32" ? "node.exe" : "node", "out/server-main.js", process.platform === "win32" ? "bin/code-server.cmd" : "bin/code-server", "product.json"]) {
      mkdirSync(join(build, file, ".."), { recursive: true });
      writeFileSync(join(build, file), file === "product.json" ? JSON.stringify({ version: "1.160.0" }) : "fake");
    }
    utimesSync(build, new Date(), new Date(Date.now() + 120000));
    try {
      detachIdeWeb();
      const after = await open();
      expect(after.commit).toBe(commit);
      expect(after.recorded.commit).toBe(commit);
      await expect.poll(() => alive(before.recorded.pid)).toBe(false);
    } finally {
      stopIdeWeb();
      rmSync(build, { recursive: true, force: true });
    }
  }, 60000);

  it("is stopped by `omem service stop`, and a recorded pid that is no longer serve-web is left alone", async () => {
    stopIdeWeb();
    const { recorded } = await open();
    detachIdeWeb();
    // What `omem service stop` runs after PM2 has stopped omem.
    expect(stopIdeProcess(app.home)).toBe(true);
    await expect.poll(() => alive(recorded.pid)).toBe(false);
    expect(existsSync(ideProcessFile(app.home))).toBe(false);

    // The recorded pid now belongs to something else: not stopped, the record dropped.
    const stranger = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      writeIdeProcess(app.home, { ...recorded, pid: stranger.pid! });
      expect(stopIdeProcess(app.home)).toBe(false);
      expect(alive(stranger.pid!)).toBe(true);
      expect(existsSync(ideProcessFile(app.home))).toBe(false);
    } finally {
      stranger.kill();
    }
  }, 60000);
});
