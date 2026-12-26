import { EventEmitter, once } from "node:events";
import { existsSync, rmSync } from "node:fs";
import https from "node:https";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { run } from "../../../../src/core/db.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { localAccount, ensureAccountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { executorCwd } from "../../../../src/kernel/agent/commands/command-executor.ts";
import type { CredentialDownload } from "../../../../packages/plugin-sdk/credential.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { beginCommandTurn, revokeToolToken, toolContextForToken, trackCommandTurns } from "../../../../src/kernel/tools/tokens.ts";

vi.mock("node:dns/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:dns/promises")>(),
  lookup: async () => ({ address: "192.0.2.1", family: 4 }),
}));

let app: Awaited<ReturnType<typeof testApp>>, server: Awaited<ReturnType<typeof startServer>>, drop: () => void;
const tokens: string[] = [];
const upstream = vi.fn();
const authorize = vi.fn(async ({ userId }: { userId: string }) => "Bearer fixture-" + userId);
const modules: CredentialDownload = {
  origin: "https://proxy.example.test",
  env: { GOPROXY: "{url},direct", GONOPROXY: "direct.example.test", GOSUMDB: "sum.golang.org", GOAUTH: "netrc" },
  accepts: path => /^(code\.example\.test\/sample\/@v\/v1\.0\.0\.(mod|info|zip)|sumdb\/sum\.golang\.org\/supported)$/.test(path),
  authorization: authorize,
};
const packages: CredentialDownload = {
  origin: "https://registry.example.test", env: { NPM_CONFIG_REGISTRY: "{url}" },
  accepts: path => path === "sample" || path === "sample/-/sample-1.0.0.tgz",
  index: {
    accepts: path => path === "sample",
    rewrite(body, urlFor) {
      const data = JSON.parse(body);
      const dist = data.versions["1.0.0"].dist;
      const url = new URL(dist.tarball);
      if (url.origin !== "https://registry.example.test") throw new Error("未知下载源");
      dist.tarball = urlFor(url.pathname.slice(1));
      return JSON.stringify(data);
    },
  },
  authorization: async ctx => "Basic npm-" + ctx.userId,
};
async function prepare(userId: string, guestTurn = false) {
  const runId = (await createRun(app, { kind: "ask", title: "下载", userId, input: {} })).id;
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const sandbox = await localAccount(app, userId, profile.id);
  const member = { ...profile, ownAccount: sandbox };
  const prep = await prepareRun(app, { actor: { role: "assistant" }, userId, guestTurn, spaceId: personalSpaceId(userId),
    cwd: "/tmp", runId, profile: member });
  tokens.push(prep.token);
  return { ...prep, sandbox, env: prep.mcp.env!, url: prep.mcp.env!.GOPROXY?.split(",")[0] };
}
beforeEach(async () => {
  app = await testApp();
  app.config.token = "server-login";
  app.config.security.egress.default = "allow";
  server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  drop = await registerCredential("demo", { id: "modules", name: "示例", provides: { downloads: [modules, packages] }, login: async () => ({ user: "fixture" }) });
  for (const id of ["first", "second"]) {
    await createUser(app, { id, name: id });
    await ensureAccountHome(app, id);
    await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in','{}')", id, "demo:modules");
  }
  authorize.mockClear();
  upstream.mockReset().mockReturnValue(200);
  vi.spyOn(https, "get").mockImplementation(((url: URL, opts: https.RequestOptions) => {
    const request = new EventEmitter();
    const statusCode = upstream(url.href, opts.headers);
    const data = url.pathname === "/sample" ? JSON.stringify({ name: "sample", "dist-tags": { latest: "1.0.0" },
      versions: { "1.0.0": { name: "sample", version: "1.0.0",
        dist: { tarball: "https://registry.example.test/sample/-/sample-1.0.0.tgz" } } } }) : url.pathname.endsWith(".info") ? '{"Version":"v1.0.0","Time":"2025-01-01T00:00:00Z"}' : "module code.example.test/sample\n";
    const headers = { "content-type": url.pathname.startsWith("/simple/") ? "text/html" : "application/json", "set-cookie": "bad" };
    queueMicrotask(() => request.emit("response", Object.assign(Readable.from([Buffer.from(data)]), { statusCode, headers })));
    return request;
  }) as unknown as typeof https.get);
});
afterEach(async () => {
  for (const t of tokens.splice(0)) await revokeToolToken(t);
  drop();
  vi.restoreAllMocks();
  await server.close();
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});
const mod = "code.example.test/sample/@v/v1.0.0.mod";
it("一个登录能供给两个下载源，每个票据只访问自己的源和路径", async () => {
  const { env, url } = await prepare("first");
  const registry = env.NPM_CONFIG_REGISTRY;
  expect(registry).not.toEqual(url);
  const response = await fetch(registry + "sample");
  const data = await response.json() as { versions: Record<string, { dist: { tarball: string } }> };
  const tarball = data.versions["1.0.0"].dist.tarball;
  expect(tarball).toBe(registry + "sample/-/sample-1.0.0.tgz");
  expect(upstream).toHaveBeenCalledWith("https://registry.example.test/sample", { authorization: "Basic npm-first" });
  expect((await fetch(registry + mod)).status).toBe(400);
  expect((await fetch(url + "sample")).status).toBe(400);
  const otherTicket = new URL(url!).pathname.split("/").at(-2)!;
  expect((await fetch(registry.replace(/[a-f0-9]{64}\/$/, otherTicket + "/") + "sample")).status).toBe(403);
  expect(upstream).toHaveBeenCalledTimes(1);
  expect((await fetch(tarball)).status).toBe(200);
  expect(upstream).toHaveBeenLastCalledWith("https://registry.example.test/sample/-/sample-1.0.0.tgz", { authorization: "Basic npm-first" });
  expect(authorize).not.toHaveBeenCalled();
});

it("索引不能为未批准的路径签发链接，超出大小限制时不执行插件回调", async () => {
  const { env } = await prepare("first");
  const registry = env.NPM_CONFIG_REGISTRY;
  for (const body of [JSON.stringify({ versions: { "1.0.0": { dist: { tarball: "https://registry.example.test/admin" } } } }),
    "x".repeat(8 * 1024 ** 2 + 1)]) {
    vi.mocked(https.get).mockImplementationOnce((() => {
      const request = new EventEmitter();
      queueMicrotask(() => request.emit("response", Object.assign(Readable.from([Buffer.from(body)]),
        { statusCode: 200, headers: { "content-type": "application/json" } })));
      return request;
    }) as unknown as typeof https.get);
    const res = await fetch(registry + "sample");
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("admin");
  }
});

it("不同凭据的索引各自验证登录，保留索引类型，禁止浏览器执行页面和写 Cookie", async () => {
  const remove = await registerCredential("demo", { id: "index", name: "索引", login: async () => ({ user: "test" }),
    provides: { downloads: [{ origin: "https://index.example.test", env: { PIP_INDEX_URL: "{url}simple/" },
      accepts: path => path === "simple/sample/", authorization: async ctx => "Bearer index-" + ctx.userId }] } });
  try {
    const { env } = await prepare("first");
    expect(env.PIP_INDEX_URL).toMatch(/\/simple\/$/);
    const address = env.PIP_INDEX_URL + "sample/";
    expect((await fetch(address)).status).toBe(401);
    await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in','{}')", "first", "demo:index");
    const res = await fetch(address);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(res.headers.get("content-disposition")).toBe("attachment");
    expect(res.headers.has("set-cookie")).toBe(false);
    expect(upstream).toHaveBeenCalledWith("https://index.example.test/simple/sample/", { authorization: "Bearer index-first" });
    remove();
    expect((await fetch(address)).status).toBe(403);
    expect((await fetch(env.NPM_CONFIG_REGISTRY + "sample")).status).toBe(200);
  } finally { remove(); }
});

it("登记时拒绝变量冲突、任意环境注入和带路径或凭据的源", async () => {
  const add = (...downloads: CredentialDownload[]) => registerCredential("other", {
    id: "extra", name: "示例", login: async () => ({ user: "test" }), provides: { downloads },
  });
  const index = { ...packages, env: { PIP_INDEX_URL: "{url}simple/" } };
  await expect(() => add(packages)).rejects.toThrow(/重复/);
  await expect(() => add(index, index)).rejects.toThrow(/重复/);
  for (const origin of ["http://test.invalid", "https://example.test/path", "https://x@y.test", "bad"])
    await expect(() => add({ ...index, origin })).rejects.toThrow();
  for (const key of ["PATH", "NODE_OPTIONS", "OMEM_TOKEN", "HTTP_PROXY", "GOAUTH"])
    await expect(() => add({ ...index, env: { ...index.env, [key]: "unsafe" } })).rejects.toThrow();
});

it("按发起人下载，访客没有入口，撤销运行或注销登录后旧地址失效", async () => {
  const a = await prepare("first"), b = await prepare("second");
  expect((await prepare("first", true)).url).toBeUndefined();
  expect(a.env.GOPROXY).not.toContain(a.token);
  expect(a.env.GONOPROXY).toBe("direct.example.test");
  expect(a.env.GOSUMDB).toBe("sum.golang.org");
  expect(a.env.GOAUTH).toBe("netrc");
  for (const [turn, id] of [[a, "first"], [b, "second"]] as const) {
    const res = await fetch(turn.url + mod, { headers: { authorization: "Bearer unrelated" } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("module code.example.test/sample");
    expect(upstream).toHaveBeenLastCalledWith("https://proxy.example.test/" + mod, { authorization: "Bearer fixture-" + id });
  }
  await revokeToolToken(a.token);
  expect((await fetch(a.url + mod)).status).toBe(403);
  await run(app.db, "update credential_holds set state='expired' where user_id='second'");
  expect((await fetch(b.url + mod)).status).toBe(401);
  expect(upstream).toHaveBeenCalledTimes(2);
  expect((await fetch(b.url + "sumdb/sum.golang.org/supported")).status).toBe(401);
});
it("只收本轮模块请求，拒绝转发和路径穿越，不把上游错误或登录内容交给 Agent", async () => {
  const a = await prepare("first");
  trackCommandTurns(a.token);
  expect((await fetch(a.url + mod)).status).toBe(403);
  const end = beginCommandTurn(a.token);
  for (const path of ["arbitrary", "https://other.test/" + mod, "a%2f../" + mod, mod + "?x=1", "sumdb/test/admin"])
    expect((await fetch(a.url + path)).ok, path).toBe(false);
  expect((await fetch(a.url + mod, { headers: { "x-forwarded-for": "192.0.2.3" } })).status).toBe(403);
  expect(authorize).not.toHaveBeenCalled();
  for (const [status, expected] of [[401, 401], [403, 403], [404, 404], [410, 410], [302, 502]]) {
    upstream.mockReturnValueOnce(status);
    const res = await fetch(a.url + mod);
    expect(res.status).toBe(expected);
    expect(await res.text()).toBe("");
  }
  authorize.mockRejectedValueOnce(new Error("private-value"));
  const res = await fetch(a.url + mod);
  expect(res.status).toBe(401);
  expect(await res.text()).not.toContain("private-value");
  end!();
  expect((await fetch(a.url + mod)).status).toBe(403);
});

it("拒绝出网时不取凭据，插件在取凭据时被停用则不发请求", async () => {
  const a = await prepare("first");
  app.config.security.operationRules = [{ id: "deny", enabled: true, revision: 1, action: "deny", match: { kind: "http", host: "proxy.example.test" } }];
  expect((await fetch(a.url + mod)).status).toBe(403);
  expect(authorize).not.toHaveBeenCalled();
  app.config.security.operationRules = [];
  authorize.mockImplementationOnce(async () => { drop(); return "Bearer fixture"; });
  expect((await fetch(a.url + mod)).ok).toBe(false);
  expect(upstream).not.toHaveBeenCalled();
});

it("撤销令牌会中断正在传输的压缩包", async () => {
  const a = await prepare("first");
  const stream = Object.assign(new PassThrough(), { statusCode: 200 });
  vi.mocked(https.get).mockImplementationOnce(((_url: URL, opts: https.RequestOptions) => {
    const request = new EventEmitter();
    opts.signal!.addEventListener("abort", () => request.emit("error", new Error("cancelled")), { once: true });
    queueMicrotask(() => { request.emit("response", stream); stream.write("zip"); });
    return request;
  }) as unknown as typeof https.get);
  const res = await fetch(a.url + mod.replace(".mod", ".zip"));
  expect(res.status).toBe(200);
  await revokeToolToken(a.token);
  expect(stream.destroyed).toBe(true);
  await expect(res.arrayBuffer()).rejects.toThrow();
});

it.skipIf(!sandboxSupport().ok)("成员沙箱的 Go 缓存可写且 Git 执行器看得到，另一成员看不到", async () => {
  const a = await prepare("first"), b = await prepare("second");
  const scope = (await toolContextForToken(app, a.token))!.commandSandbox!;
  const script = `mkdir -p "$GOMODCACHE/cache/vcs/repo" "$GOCACHE"
    if command -v go >/dev/null; then go list -m code.example.test/sample@v1.0.0; echo ran-go; fi`;
  const child = launch("/bin/sh", ["-ec", script], { cwd: "/tmp", env: a.env, workspace: a.workspace, sandbox: a.sandbox });
  let err = "", out = "";
  child.stdout.on("data", data => out += data);
  child.stderr.on("data", data => err += data);
  expect((await once(child, "close"))[0], err).toBe(0);
  if (out.includes("ran-go")) expect(upstream).toHaveBeenCalledWith("https://proxy.example.test/code.example.test/sample/@v/v1.0.0.info", expect.anything());
  const cwd = a.env.GOMODCACHE + "/cache/vcs/repo";
  expect(executorCwd(scope, cwd)).toEqual({ cwd, shared: true });
  expect(existsSync(join(b.workspace!.privateTmp!, "go-mod/cache/vcs/repo"))).toBe(false);
});
