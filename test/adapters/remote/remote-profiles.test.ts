import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { clearStaleLock, profilesRoot, readAliases, readMeta, resolveName, sweepExpired } from "../../../src/adapters/remote/profiles.ts";
import { profileDir } from "../../../src/adapters/remote/sessions.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

// Long-lived browser profiles on the 远程 page (src/adapters/remote/profiles.ts): what each holds, delete, rename with
// an alias, temporary ones that expire, and Chromium locks left by browsers that are gone.

const script = join(import.meta.dirname, "../../..", "skills", "library", "desktop-control", "scripts", "browser.mjs");
const linux = process.platform === "linux";
const initialPidNamespace = (() => { try { return statSync("/proc/self/ns/pid").ino === 0xeffffffc; } catch { return false; } })();

/** A stand-in for a browser's DevTools endpoint, announced in the profile like Chromium does. */
async function fakeDevTools(dir: string) {
  const server: Server = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/x" })));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  writeFileSync(join(dir, "DevToolsActivePort"), `${port}\n/devtools/browser/x`);
  return server;
}

describe("browser profiles", () => {
  let app: App;
  let server: Awaited<ReturnType<typeof startServer>>;
  beforeAll(async () => {
    app = await testApp();
    server = await startServer(app, { port: 0, quiet: true });
  });
  afterAll(async () => { await server.close(); });
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(app.baseUrl + path, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const make = (name: string, meta?: object, userId = "owner") => {
    const dir = join(profilesRoot(app, userId), name);
    mkdirSync(join(dir, "Default"), { recursive: true });
    writeFileSync(join(dir, "Default", "Cookies"), "x".repeat(2048));
    if (meta) writeFileSync(join(dir, ".omem-profile.json"), JSON.stringify(meta));
    return dir;
  };

  it("lists each profile with its size, temporary date and whether a browser has it open", async () => {
    make("shop-buyer");
    make("order-check", { createdAt: "2026-12-01T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z" });
    const open = make("admin");
    const devtools = await fakeDevTools(open);
    try {
      const { status, body } = await api("GET", "/api/remote/profiles");
      expect(status).toBe(200);
      const by = Object.fromEntries((body as any[]).map((p) => [p.name, p]));
      expect(by["shop-buyer"]).toMatchObject({ open: false, expiresAt: null });
      expect(by["shop-buyer"].size).toBeGreaterThanOrEqual(2048);
      expect(by["order-check"].expiresAt).toBe("2099-01-01T00:00:00Z");
      expect(by.admin.open).toBe(true);
      // Open: neither deleted nor renamed.
      expect((await api("DELETE", "/api/remote/profiles/admin")).status).toBe(409);
      expect((await api("PATCH", "/api/remote/profiles/admin", { name: "admin-2" })).status).toBe(409);
    } finally {
      devtools.close();
    }
  });

  it("renames a profile, keeps the old name as an alias and says where the old name still appears", async () => {
    make("shop-test-1234");
    mkdirSync(join(app.home, "library", "_skills", "order-flow"), { recursive: true });
    writeFileSync(join(app.home, "library", "_skills", "order-flow", "SKILL.md"), "用 browser.mjs open shop-test-1234 打开测试环境");
    await remember(app, { spaceId: "personal", kind: "experience", subject: "测试环境登录", content: "测试环境用资料 shop-test-1234，已登录", createdBy: "user" });
    const r = await api("PATCH", "/api/remote/profiles/shop-test-1234", { name: "shop-test" });
    expect(r.status).toBe(200);
    expect(r.body.name).toBe("shop-test");
    expect(r.body.mentions.files).toEqual(["_skills/order-flow/SKILL.md"]);
    expect(r.body.mentions.memories.map((m: any) => m.subject)).toEqual(["测试环境登录"]);
    const root = profilesRoot(app, "owner");
    expect(existsSync(join(root, "shop-test-1234"))).toBe(false);
    expect(existsSync(join(root, "shop-test", "Default", "Cookies"))).toBe(true);
    expect(readAliases(root)).toEqual({ "shop-test-1234": "shop-test" });
    expect(resolveName(root, "shop-test-1234")).toBe("shop-test");
    // A second rename carries the first alias along.
    await api("PATCH", "/api/remote/profiles/shop-test", { name: "shop-checkout" });
    expect(readAliases(root)).toEqual({ "shop-test-1234": "shop-checkout", "shop-test": "shop-checkout" });
    const listed = (await api("GET", "/api/remote/profiles")).body.find((p: any) => p.name === "shop-checkout");
    expect(listed.aliases.sort()).toEqual(["shop-test", "shop-test-1234"]);
    // A name already taken is refused.
    make("taken");
    expect((await api("PATCH", "/api/remote/profiles/shop-checkout", { name: "taken" })).status).toBe(409);
  });

  it("the skill's browser.mjs opens a renamed profile under its old name and lists temporary ones", () => {
    const root = profilesRoot(app, "owner");
    const env = { ...process.env, OMEM_BROWSER_PROFILES: root, OMEM_HOME: app.home };
    const closed = JSON.parse(execFileSync(process.execPath, [script, "close", "shop-test-1234"], { env, encoding: "utf8" }));
    expect(closed).toEqual({ profile: "shop-checkout", renamedFrom: "shop-test-1234", closed: false });
    const list = JSON.parse(execFileSync(process.execPath, [script, "list"], { env, encoding: "utf8" })) as { profile: string; expiresAt?: string }[];
    expect(list.find((p) => p.profile === "order-check")?.expiresAt).toBe("2099-01-01T00:00:00Z");
    expect(list.find((p) => p.profile === "shop-checkout")?.expiresAt).toBeUndefined();
  });

  it("deletes a profile and the aliases that led to it", async () => {
    expect((await api("DELETE", "/api/remote/profiles/shop-checkout")).status).toBe(200);
    expect(existsSync(join(profilesRoot(app, "owner"), "shop-checkout"))).toBe(false);
    expect(readAliases(profilesRoot(app, "owner"))).toEqual({});
    expect((await api("DELETE", "/api/remote/profiles/shop-checkout")).status).toBe(404);
    expect((await api("DELETE", "/api/remote/profiles/..%2Fx")).status).toBe(400);
  });

  it("keeps a profile for a while or for good, and deletes temporary ones past their date that nothing uses", async () => {
    const r = await api("PATCH", "/api/remote/profiles/shop-buyer", { keepDays: 7 });
    expect(r.status).toBe(200);
    const days = (Date.parse(r.body.expiresAt) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);
    await api("PATCH", "/api/remote/profiles/shop-buyer", { keepDays: null });
    expect(readMeta(join(profilesRoot(app, "owner"), "shop-buyer")).expiresAt).toBeUndefined();

    const past = { createdAt: "2026-11-01T00:00:00Z", expiresAt: "2026-11-02T00:00:00Z" };
    make("old-check", past);
    make("old-but-open", past);
    make("wang-check", past, "wang");
    const devtools = await fakeDevTools(join(profilesRoot(app, "owner"), "old-but-open"));
    try {
      const gone = await sweepExpired(app, () => new Set());
      expect(gone.sort()).toEqual(["@wang/wang-check", "old-check"]);
      expect(existsSync(join(profilesRoot(app, "owner"), "old-but-open"))).toBe(true);
      expect(existsSync(join(profilesRoot(app, "owner"), "order-check"))).toBe(true);
    } finally {
      devtools.close();
    }
    // Open on the 远程 page: kept as well.
    make("old-in-session", past);
    expect(await sweepExpired(app, () => new Set(["old-in-session", "old-but-open"]))).toEqual([]);
  });

  it("keeps profile names inside a person's own directory", () => {
    expect(profileDir(app, "工作", "wang")).toBe(join(app.home, "remote", "profiles", "@wang", "工作"));
    expect(() => profileDir(app, "../x", "owner")).toThrow();
  });
});

describe.skipIf(!linux || !initialPidNamespace)("Chromium locks left by browsers that are gone", () => {
  const profile = () => {
    const dir = join(tmpdir(), `omem-lock-${process.pid}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir);
    return dir;
  };
  const linked = (path: string) => { try { return !!lstatSync(path); } catch { return false; } };
  const exited = () => {
    const child = spawn("true");
    return new Promise<number>((ok) => child.on("exit", () => ok(child.pid!)));
  };

  it("clears a lock whose browser was killed and left its socket file behind", async () => {
    const dir = profile();
    const sockets = profile();
    const socket = join(sockets, "SingletonSocket");
    // A socket file nobody listens on any more, as a killed Chromium leaves it.
    const server = createSocketServer();
    await new Promise<void>((ok) => server.listen(socket, ok));
    await new Promise<void>((ok) => server.close(() => ok()));
    writeFileSync(socket, "");
    symlinkSync(`${hostname()}-${await exited()}`, join(dir, "SingletonLock"));
    symlinkSync(socket, join(dir, "SingletonSocket"));
    symlinkSync("12345", join(dir, "SingletonCookie"));
    expect(await clearStaleLock(dir)).toBeNull();
    expect(linked(join(dir, "SingletonLock")) || linked(join(dir, "SingletonSocket")) || linked(join(dir, "SingletonCookie"))).toBe(false);
  });

  it("clears a lock naming a PID that is now some other program (a sandbox's own PID numbers)", async () => {
    const dir = profile();
    const other = spawn("sleep", ["30"]);
    try {
      symlinkSync(`${hostname()}-${other.pid}`, join(dir, "SingletonLock"));
      symlinkSync(join(tmpdir(), "omem-gone", "SingletonSocket"), join(dir, "SingletonSocket"));
      expect(await clearStaleLock(dir)).toBeNull();
      expect(linked(join(dir, "SingletonLock"))).toBe(false);
    } finally {
      other.kill();
    }
  });

  it("keeps a lock whose socket still answers, one from another machine, and one a running process holds", async () => {
    const dir = profile();
    const socket = join(profile(), "SingletonSocket");
    const server = createSocketServer();
    await new Promise<void>((ok) => server.listen(socket, ok));
    try {
      symlinkSync(`${hostname()}-${await exited()}`, join(dir, "SingletonLock"));
      symlinkSync(socket, join(dir, "SingletonSocket"));
      expect(await clearStaleLock(dir)).toMatch(/套接字/);
      expect(readlinkSync(join(dir, "SingletonLock"))).toContain(hostname());
    } finally {
      server.close();
    }
    const away = profile();
    symlinkSync("another-machine-42", join(away, "SingletonLock"));
    expect(await clearStaleLock(away)).toMatch(/另一台机器/);

    const held = profile();
    const browser = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "--", `--user-data-dir=${held}`]);
    try {
      await new Promise((r) => setTimeout(r, 200));
      symlinkSync(`${hostname()}-${await exited()}`, join(held, "SingletonLock"));
      expect(await clearStaleLock(held)).toMatch(new RegExp(String(browser.pid)));
      expect(linked(join(held, "SingletonLock"))).toBe(true);
    } finally {
      browser.kill();
    }
  });
});
