import { afterEach, expect, it, vi } from "vitest";
import * as http from "node:http";
import * as https from "node:https";
import * as tls from "node:tls";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { egressStatus, runDenials } from "../../../../src/kernel/agent/egress/egress-run.ts";
import { addRunEvent, createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { inspection } from "../../../../src/kernel/agent/egress/egress-ca.ts";
import { browserRefusalText, egressPolicy, egressVerdict, PRIVATE_RULE, refusedBrowserUrl } from "../../../../src/kernel/agent/egress/egress-policy.ts";
import { downloadPath, privateAddress, startProxy, type HostUsage, type Refusal } from "../../../../src/kernel/agent/egress/egress-proxy.ts";
import { navigationUrl } from "../../../../src/kernel/agent/commands/desktop-executor.ts";
import { auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { createUser, updateUser } from "../../../../src/core/users.ts";
import { testApp } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function socketPath() {
  return process.platform === "win32" ? "\\\\.\\pipe\\omem-" + randomUUID() : "/tmp/omem-" + randomUUID() + ".sock";
}
async function listen(server: http.Server | https.Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(() => server.close());
  return (server.address() as { port: number }).port;
}
function request(socketPath: string, url: string, method = "GET") {
  return new Promise<{ code?: number; text: string }>((resolve, reject) => {
    const req = http.request({ socketPath, path: url, method, agent: false }, res => {
      let text = ""; res.on("data", b => text += b); res.on("end", () => resolve({ code: res.statusCode, text }));
    });
    req.on("error", reject); req.end();
  });
}
function tunnel(socketPath: string, authority: string) {
  const req = http.request({ socketPath, path: authority, method: "CONNECT", agent: false });
  const done = once(req, "connect");
  req.end();
  return done as Promise<[http.IncomingMessage, import("node:net").Socket, Buffer]>;
}
async function fixture() {
  const app = await testApp();
  cleanup.push(() => app.db.close());
  const policy = await egressPolicy({ app, runId: null, userId: "member", spaceId: "personal", spaces: [], actor: "agent", tools: null }, new Set(["model.example"]));
  return { app, policy };
}
it("按主机汇总转发、拒绝、只记录；运行结束后关闭入口", async () => {
  const { app, policy } = await fixture();
  const port = await listen(http.createServer((_req, res) => res.end("ok")));
  const path = socketPath();
  const proxy = await startProxy(path, { ...policy, resolve: async () => "127.0.0.1" });
  cleanup.push(() => proxy.close());
  const url = "http://sample.example:" + port;
  expect((await request(path, url + "/")).code).toBe(403);
  app.config.security.operationRules = [{ id: "read", enabled: true, revision: 1, action: "allow", match: { kind: "http", host: "sample.example", pathRegex: "^/ok$" } }];
  expect(await request(path, url + "/ok")).toEqual({ code: 200, text: "ok" });
  expect([...proxy.usage.values()]).toMatchObject([{ host: "sample.example:" + port, count: 2, denied: 1, bytes: 2, backend: false }]);
  app.config.security.operationRules[0].action = "log";
  const d = { url: new URL(url + "/ok"), method: "GET", private: false, tunnel: false };
  expect(await policy.check(d)).toMatchObject({ allowed: true });
  app.config.security.egress.default = "deny";
  expect(await policy.check({ ...d, url: new URL("https://model.example/") })).toMatchObject({ allowed: true, backend: true });
  for (const ip of ["::1", "::ffff:127.0.0.1", "fe80::1", "100.64.0.1", "192.168.2.1"]) expect(privateAddress(ip)).toBe(true);
  proxy.close();
  await expect(request(path, url)).rejects.toThrow();
});
it.each([false, true])("使用后端的上游代理转发已批准的固定地址（Basic 认证 %s）", async authenticated => {
  const port = await listen(http.createServer((_req, res) => res.end("proxied")));
  const targets: string[] = [];
  const relay = http.createServer();
  const basic = "Basic " + Buffer.from("user@example:p%:@ss").toString("base64");
  relay.on("connect", (req, client) => {
    if (req.headers.authorization !== undefined || req.headers["proxy-authorization"] !== (authenticated ? basic : undefined)) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
      return;
    }
    targets.push(req.url!);
    const peer = connect(port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      client.pipe(peer).pipe(client);
    });
    client.on("close", () => peer.destroy());
    peer.on("error", () => client.destroy());
  });
  const relayPort = await listen(relay);
  const userinfo = authenticated ? "user%40example:p%25%3A%40ss@" : "";
  const path = socketPath();
  const proxy = await startProxy(path, { check: async () => ({ allowed: true }), needsBody: () => false, resolve: async () => "127.0.0.1", upstreamProxy: () => new URL("http://" + userinfo + "127.0.0.1:" + relayPort) });
  cleanup.push(() => proxy.close());
  expect(await request(path, "http://unit.example:" + port + "/")).toEqual({ code: 200, text: "proxied" });
  expect(targets).toEqual(["127.0.0.1:" + port]);
});
it("同一主机并发审批共用一张卡，拒绝及超时都返回 403", async () => {
  const { app, policy } = await fixture();
  const port = await listen(http.createServer((_req, res) => res.end("ok")));
  const path = socketPath();
  const check = vi.fn(policy.check);
  const proxy = await startProxy(path, { ...policy, check });
  cleanup.push(() => proxy.close());
  app.config.security.operationRules = [{ id: "ask", enabled: true, revision: 1, action: "approve", match: { kind: "http", host: "127.0.0.1" } }];
  const url = "http://127.0.0.1:" + port + "/";
  async function answer(approved: boolean) {
    await vi.waitFor(async () => expect(await listAsks(app, { status: "pending" })).toHaveLength(1), { timeout: 5000 });
    await answerAsk(app, (await listAsks(app, { status: "pending" }))[0].id, { by: "owner", approved, choice: 0 });
  }
  const pair = Promise.all([request(path, url), request(path, url)]);
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2), { timeout: 10000 });
  await answer(true); expect((await pair).map(r => r.code)).toEqual([200, 200]);
  const denied = request(path, url); await answer(false);
  expect((await denied).code).toBe(403);
  app.config.security.egress.waitSeconds = 1;
  expect(await request(path, url)).toMatchObject({ code: 403, text: expect.stringContaining("超时") });
});
it("隧道上看不见的条件按配置处理", async () => {
  const { app, policy } = await fixture();
  app.config.security.operationRules = [{ id: "path", enabled: true, revision: 1, action: "deny", match: { kind: "http", host: "*.example", pathRegex: "^/money" } }];
  const d = { url: new URL("https://test.example/"), method: "CONNECT", private: false, tunnel: true };
  expect((await policy.check(d)).allowed).toBe(true);
  app.config.security.egress.tunnelWhenUnsure = "deny";
  expect((await policy.check(d)).allowed).toBe(false);
  app.config.security.egress.tunnelWhenUnsure = "approve";
  const decision = policy.check(d);
  await vi.waitFor(async () => expect(await listAsks(app, { status: "pending" })).toHaveLength(1));
  await answerAsk(app, (await listAsks(app, { status: "pending" }))[0].id, { by: "owner", approved: true, choice: 0 });
  expect((await decision).allowed).toBe(true);
  const permanent = policy.check(d);
  await vi.waitFor(async () => expect(await listAsks(app, { status: "pending" })).toHaveLength(1));
  await answerAsk(app, (await listAsks(app, { status: "pending" }))[0].id, { by: "owner", approved: true, choice: 2 });
  expect((await permanent).allowed).toBe(true);
  expect((await policy.check(d)).allowed).toBe(true);
  expect(app.config.security.operationRules[0].action).toBe("deny");
});
const ssl = spawnSync("openssl", ["version"], { windowsHide: true }).status === 0;
it.skipIf(!ssl)("解密名单内按路径审批并验证上游证书，名单外保留上游证书" + (ssl ? "" : "（缺少 openssl）"), async () => {
  const { app, policy } = await fixture();
  const host = "inspect.example";
  const outside = "other.example";
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=upstream", "-addext", "subjectAltName=DNS:" + host + ",DNS:" + outside, "-days", "1", "-keyout", "key", "-out", "cert"], { cwd: app.home, stdio: "ignore" });
  const cert = readFileSync(join(app.home, "cert"));
  const port = await listen(https.createServer({ cert, key: readFileSync(join(app.home, "key")) }, (_req, res) => res.end("done")));
  const inspector = await inspection(app.home, app.home, [host]);
  app.config.security.operationRules = [
    { id: "ask", enabled: true, revision: 1, action: "approve", match: { kind: "http", host, pathRegex: "^/pay$" } },
    { id: "permit", enabled: true, revision: 1, action: "allow", match: { kind: "http", host: "*.example" } },
  ];
  async function open(trust: boolean, domain: string, route: string) {
    const path = socketPath();
    const proxy = await startProxy(path, { ...policy, ...inspector, ca: trust ? cert : undefined, resolve: async () => "127.0.0.1" });
    cleanup.push(() => proxy.close());
    const [res, socket] = await tunnel(path, domain + ":" + port);
    expect(res.statusCode).toBe(200);
    const client = tls.connect({ socket, servername: domain, ca: [cert, readFileSync(inspector.bundle)] });
    await once(client, "secureConnect");
    const subject = client.getPeerCertificate().subject.CN;
    client.write("GET " + route + " HTTP/1.1\r\nHost: " + domain + ":" + port + "\r\nConnection: close\r\n\r\n");
    let output = "";
    for await (const chunk of client) output += chunk;
    return { subject, output };
  }
  const waiting = open(true, host, "/pay");
  await vi.waitFor(async () => expect(await listAsks(app, { status: "pending" })).toHaveLength(1), { timeout: 5000 });
  await answerAsk(app, (await listAsks(app, { status: "pending" }))[0].id, { by: "owner", approved: true, choice: 0 });
  expect(await waiting).toMatchObject({ subject: "omem inspected host", output: expect.stringContaining("done") });
  expect(await open(false, host, "/read")).toMatchObject({ output: expect.stringContaining("502") });
  expect(await open(true, outside, "/read")).toMatchObject({ subject: "upstream", output: expect.stringContaining("done") });
}, 20000);

it("出网状态按运行列出标题", async () => {
  const app = await testApp();
  cleanup.push(() => app.db.close());
  const r = await createRun(app, { userId: "owner", kind: "ask", title: "核对材料" });
  await run(app.db, "insert into run_events(run_id,seq,at,type,data) values(?,17,?,'status',?)", r.id, r.createdAt, JSON.stringify({ hosts: [{ host: "example.com", denied: 1, count: 1, bytes: 0 }] }));
  await run(app.db, "insert into egress_runs values(?,17,?)", r.id, r.createdAt);
  const status = await egressStatus(app);
  for (const rows of [status.runs, status.denied]) expect(rows[0]).toMatchObject({ runId: r.id, title: r.title });
});

it("隔离网络只为当前运行和下载源的票据转发 GET", async () => {
  const port = await listen(http.createServer((_req, res) => res.end("module")));
  const origin = "http://127.0.0.1:" + port;
  const path = socketPath();
  const proxy = await startProxy(path, { callback: { origin, token: "this-run" },
    needsBody: () => false, check: async () => ({ allowed: false }) });
  cleanup.push(() => proxy.close());
  const mod = "example.test/pkg/@v/list";
  const source = "a".repeat(64);
  const url = origin + downloadPath("this-run", source) + mod;
  expect((await request(path, url.replace(source, "b".repeat(64)))).code).toBe(403);
  expect((await request(path, url)).text).toBe("module");
  expect((await request(path, url, "POST")).code).toBe(403);
  expect((await request(path, origin + downloadPath("another-run", source) + mod)).code).toBe(403);
});

it("临时观测只转发受管命令，其他流量在解析地址之前拒绝", async () => {
  const path = socketPath();
  const origin = "http://127.0.0.1:4321";
  const resolve = vi.fn(async () => "127.0.0.1");
  const proxy = await startProxy(path, { observationOnly: true, callback: { origin, token: "fixture" },
    resolve, needsBody: () => false, check: async () => ({ allowed: true }) });
  cleanup.push(() => proxy.close());
  expect((await request(path, "http://example.test/query")).code).toBe(403);
  expect((await request(path, origin + downloadPath("fixture", "b".repeat(64)))).code).toBe(403);
  expect((await request(path, origin + "/api/command-gate", "POST")).code).toBe(403);
  const [res, socket] = await tunnel(path, "example.test:443");
  socket.destroy();
  expect(res.statusCode).toBe(403);
  expect(resolve).not.toHaveBeenCalled();
});

it("凭据命令的宿主回调经过出网代理仍能收到预检开始的通知", async () => {
  const port = await listen(http.createServer((_req, res) => { res.writeProcessing(); res.end("done"); }));
  const origin = "http://127.0.0.1:" + port;
  const path = socketPath();
  const proxy = await startProxy(path, { callback: { origin, token: "fixture" },
    needsBody: () => false, check: async () => ({ allowed: false }) });
  cleanup.push(() => proxy.close());
  const notices: number[] = [];
  const req = http.request({ socketPath: path, method: "POST", path: origin + "/api/command-gate", agent: false,
    headers: { authorization: "Bearer fixture" } });
  const response = once(req, "response");
  req.on("information", info => notices.push(info.statusCode));
  req.end();
  const [res] = await response;
  res.resume(); await once(res, "end");
  expect(res.statusCode).toBe(200);
  expect(notices).toEqual([102]);
});

it("执行器里的远端内网按默认出网策略（成员的执行器只有他自己的浏览器资料）；Agent 直连、本机地址和规则仍受限", async () => {
  const { app } = await fixture();
  const ctx = { app, runId: null, userId: "owner", spaceId: "personal", spaces: [], actor: "agent" as const, tools: null };
  const d = { url: new URL("https://internal.example/"), method: "CONNECT", private: true, tunnel: true, ip: "10.0.0.2", local: false };
  const exec = await egressPolicy(ctx, new Set(), undefined, "executor");
  expect((await exec.check(d)).allowed).toBe(true);
  expect((await exec.check({ ...d, local: true })).allowed).toBe(false);
  expect((await (await egressPolicy(ctx, new Set())).check(d)).allowed).toBe(false);
  expect((await (await egressPolicy({ ...ctx, userId: "member" }, new Set(), undefined, "executor")).check(d)).allowed).toBe(true);
  expect((await (await egressPolicy({ ...ctx, userId: "member" }, new Set(), undefined, "executor")).check({ ...d, local: true })).allowed).toBe(false);
  expect((await (await egressPolicy({ ...ctx, userId: "member" }, new Set())).check(d)).allowed).toBe(false);
  app.config.security.operationRules = [{ id: "all", enabled: true, revision: 1, action: "deny", match: { kind: "http", host: d.url.hostname } }];
  expect((await exec.check(d)).allowed).toBe(false);
});

it("拒绝的原因和规则留在主机那一行，并交给 onRefused", async () => {
  const port = await listen(http.createServer((_req, res) => res.end("ok")));
  const path = socketPath();
  const refused: [HostUsage, Refusal][] = [];
  const proxy = await startProxy(path, { needsBody: () => false, resolve: async () => "10.0.0.7",
    check: async () => ({ allowed: false, reason: "内网不行", rule: PRIVATE_RULE }), onRefused: (r, why) => refused.push([{ ...r }, why]) });
  cleanup.push(() => proxy.close());
  expect(await request(path, "http://admin.example.test:" + port + "/")).toMatchObject({ code: 403, text: "内网不行" });
  expect(proxy.usage.get("admin.example.test:" + port)).toMatchObject({ denied: 1, error: "内网不行", rule: PRIVATE_RULE });
  expect(refused.map(([r, why]) => [r.host, why])).toEqual([["admin.example.test:" + port, { reason: "内网不行", rule: PRIVATE_RULE, private: true, local: false }]]);
});

it("不审批、不记审计的判定：成员和本人经执行器访问远端内网都放行，本机地址拒绝，规则照样生效", async () => {
  const { app } = await fixture();
  await createUser(app, { id: "member", name: "小林" });
  const member = { app, runId: null, userId: "member", spaceId: "personal", spaces: [], actor: "agent" as const, tools: null };
  const owner = { ...member, userId: "owner" };
  const d = { url: new URL("https://admin.example.test/"), method: "CONNECT", private: true, tunnel: true, ip: "10.0.0.7", local: false };
  const audited = (await auditLog(app)).length;
  expect(await egressVerdict(member, d, "executor")).toMatchObject({ action: "allow" });
  expect(await egressVerdict(owner, d, "executor")).toMatchObject({ action: "allow" });
  expect(await egressVerdict(member, { ...d, ip: "127.0.0.1", local: true }, "executor")).toEqual({ action: "deny", rule: PRIVATE_RULE, unsure: false });
  expect((await auditLog(app)).length).toBe(audited);
  app.config.security.operationRules = [{ id: "shut", enabled: true, revision: 1, title: "不访问后台", action: "deny", match: { kind: "http", source: "executor", host: "admin.example.test" } }];
  expect(await egressVerdict(member, d, "executor")).toEqual({ action: "deny", rule: "不访问后台", unsure: false });
  expect((await auditLog(app)).length).toBe(audited);
  // The proxy itself agrees, and does write its audit row.
  expect(await (await egressPolicy(member, new Set(), undefined, "executor")).check(d)).toMatchObject({ allowed: false, rule: "不访问后台" });
  expect((await auditLog(app)).length).toBeGreaterThan(audited);
  expect(await listAsks(app, { status: "pending" })).toHaveLength(0);
});

it("成员运行打开会被拒绝的网址前就拒绝，写明替谁运行、哪条规则、找谁放行；内网、公网和解析不了的交给代理", async () => {
  const { app } = await fixture();
  await createUser(app, { id: "member", name: "小林" });
  await updateUser(app, "owner", { name: "小王" });
  const member = { app, runId: null, userId: "member", spaceId: "personal", spaces: [], actor: "agent" as const, tools: null };
  expect(navigationUrl(["omem-browser", "open", "admin", "--url", "https://admin.example.test/console"])).toBe("https://admin.example.test/console");
  expect(navigationUrl(["omem-browser", "open", "admin"])).toBeNull();
  expect(navigationUrl(["browser-record", "start", "--url=https://a.example/"])).toBe("https://a.example/");
  expect(navigationUrl(["do", "click", "--url", "x"])).toBeNull();
  // A company's site on a private address opens in the member's own profile.
  expect(await refusedBrowserUrl(member, "https://admin.example.test/console", async () => "10.0.0.7")).toBeNull();
  expect(await refusedBrowserUrl({ ...member, userId: "owner" }, "https://admin.example.test/", async () => "10.0.0.7")).toBeNull();
  expect(await refusedBrowserUrl(member, "https://www.example.com/", async () => "93.184.215.14")).toBeNull();
  expect(await refusedBrowserUrl(member, "https://nowhere.example.test/", async () => { throw new Error("ENOTFOUND"); })).toBeNull();
  expect(await refusedBrowserUrl(member, "http://127.0.0.1:4317/")).toBe("这一轮是替小林运行的：浏览器不能访问运行 omem 的这台机器上的地址（127.0.0.1），没有设置能放开。这一步请小王自己发起；不要换浏览器资料或换路径绕开。");
  expect(await refusedBrowserUrl(member, "about:blank")).toBeNull();
  // A rule the owner wrote for the host is named as it is.
  app.config.security.operationRules = [{ id: "shop", enabled: true, revision: 1, title: "不访问商城后台", action: "deny", match: { kind: "http", host: "shop.example.com" } }];
  expect(await refusedBrowserUrl(member, "https://shop.example.com/", async () => "93.184.215.14")).toContain("omem 的出网规则「不访问商城后台」不允许这一轮的浏览器访问 shop.example.com");
  expect(await browserRefusalText(app, "owner", "x.example", { reason: "出网审批超时，请求已拒绝", rule: "要批准", approval: true })).toContain("要本人批准");
});

it("运行里被拒绝的主机按事件读回，取最近一次", async () => {
  const app = await testApp();
  cleanup.push(() => app.db.close());
  const r = await createRun(app, { userId: "owner", kind: "ask", title: "后台" });
  const denial = { reason: "内网不行", rule: PRIVATE_RULE, private: true, host: "admin.example.test:443", name: "admin.example.test", member: "member", source: "executor" as const };
  await addRunEvent(app, r.id, "status", { text: "出网代理拒绝了 admin.example.test:443", egressDenied: { ...denial, at: 1 } });
  await addRunEvent(app, r.id, "status", { text: "无关" });
  await addRunEvent(app, r.id, "status", { text: "出网代理拒绝了 cdn.example.test:443", egressDenied: { ...denial, host: "cdn.example.test:443", name: "cdn.example.test", at: 2, source: "agent" } });
  expect((await runDenials(app, r.id)).map(d => d.name)).toEqual(["cdn.example.test", "admin.example.test"]);
  expect(await runDenials(app, r.id, { source: "executor" })).toEqual([{ ...denial, at: 1 }]);
  expect(await runDenials(app, r.id, { since: 0 })).toEqual([]);
});
