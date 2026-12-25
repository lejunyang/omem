import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { DeviceProvider } from "../../../../packages/plugin-sdk/server.ts";
import { auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { createSession } from "../../../../src/kernel/identity/login/sessions.ts";
import { run } from "../../../../src/core/db.ts";
import { installOptions, setToolResolverForTests } from "../../../../src/core/tools.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { forgetPlugin, loadPlugins, manifestSchema, setPluginEnabled, trustPlugin, untrustPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { DEFAULT_SETTINGS, deviceViewerArgs } from "../../../../src/adapters/remote/settings.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

const fake = join(import.meta.dirname, "fake-aactl.ts");
const ownerToken = "test-owner";
const address = "handset.example.test:5555";
const defaultViewer = ["--codecs", "h264,jpeg", "--quality", "70", "--max-size", "1600"];

it("maps device picture settings and chooses the full osdk archive for each supported platform", () => {
  expect(deviceViewerArgs(DEFAULT_SETTINGS)).toEqual(defaultViewer);
  expect(deviceViewerArgs({ ...DEFAULT_SETTINGS, format: "jpeg", fps: 8, maxWidth: 720, quality: 99, clipboard: false, cursor: false }))
    .toEqual(["--codecs", "jpeg", "--quality", "99", "--max-size", "720", "--fps", "8"]);
  for (const format of ["auto", "h264", "tiles", "webp", "vp9", "av1"] as const)
    expect(deviceViewerArgs({ ...DEFAULT_SETTINGS, format })).toEqual(defaultViewer);
  expect(deviceViewerArgs({ ...DEFAULT_SETTINGS, maxWidth: 0 })).toContain("2147483647");
  expect(deviceViewerArgs({ ...DEFAULT_SETTINGS, maxWidth: 1 })).toContain("2");
  for (const [platform, arch, asset] of [
    ["linux", "x64", "linux_amd64.tar.gz"], ["darwin", "x64", "darwin_amd64.tar.gz"],
    ["darwin", "arm64", "darwin_arm64.tar.gz"], ["win32", "x64", "windows_amd64.zip"],
  ]) expect(installOptions("aactl", platform, arch)).toEqual(["-o", `asset-template=aactl_{version}_${asset}`]);
  expect(installOptions("aactl", "linux", "arm64")).toEqual([]);
});

describe("remote Android device sessions", async () => {
  const app = await testApp();
  const log = join(app.home, "aactl.jsonl");
  const member = "member-demo";
  const undo: (() => void)[] = [];
  const providerCalls: { action: string; key?: string; minutes?: number; userId: string; idempotencyKey?: string; commands: string[][] }[] = [];
  const sockets = new Set<WebSocket>();
  let available = true;
  let token: string;
  let server: Awaited<ReturnType<typeof startServer>>;
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [])
    .map(line => JSON.parse(line) as { args: string[]; event: string; pid: number });
  const commands = () => calls().filter(c => c.event === "start").map(c => c.args);
  const provider = {
    id: "pool", label: "示例设备池",
    async list(ctx) {
      providerCalls.push({ action: "list", userId: ctx.userId, commands: commands() });
      return [{ key: "available", label: "示例手机", detail: "测试用", held: false }];
    },
    async acquire(ctx, req) {
      const key = req.key ?? "available";
      providerCalls.push({ action: "acquire", key, minutes: req.minutes, userId: ctx.userId, idempotencyKey: ctx.idempotencyKey, commands: commands() });
      return { key, label: "池里的手机", held: key === "kept" || undefined,
        adb: key === "connect-failure" ? "unreachable.example.test:5555" : key === "assist-failure" ? "failed.example.test:5555" : address,
        expiresAt: new Date(Date.now() + (key === "renew" || key === "expires" ? 45_000 : 900_000)).toISOString() };
    },
    async release(ctx, { key }) {
      providerCalls.push({ action: "release", key, userId: ctx.userId, idempotencyKey: ctx.idempotencyKey, commands: commands() });
    },
    async renew(ctx, req) {
      providerCalls.push({ action: "renew", ...req, userId: ctx.userId, idempotencyKey: ctx.idempotencyKey, commands: commands() });
      return { expiresAt: new Date(Date.now() + 900_000).toISOString() };
    },
  } satisfies DeviceProvider;
  beforeAll(async () => {
    app.config.token = ownerToken;
    await createUser(app, { id: member, name: "示例成员" });
    await createSession(app, member, { via: "link" });
    token = await createApiToken(app, member);
    for (const capability of ["desktop.control", "remote.view", "remote.operate"])
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'global','','allow','','owner')", member, capability);
    process.env.FAKE_AACTL_LOG = log;
    setToolResolverForTests(name => available && name === "aactl" ? [process.execPath, fake] : null);
    const manifest = manifestSchema.parse({ id: "demo", name: "示例", permissions: { deviceProvider: true } });
    const api = registerProcessHooks(manifest, undo);
    api.deviceProvider(provider);
    api.deviceProvider({ ...provider, id: "broken", label: "另一个设备池", async list() { throw new Error("暂时不可用"); } });
    server = await startServer(app, { port: 0, quiet: true });
  });
  afterAll(async () => {
    for (const socket of sockets) socket.terminate();
    await server?.close();
    for (const fn of undo.reverse()) fn();
    delete process.env.FAKE_AACTL_LOG;
    delete process.env.FAKE_AACTL_ADB;
    setToolResolverForTests(null);
    app.db.close();
  });

  const request = (path: string, method = "GET", body?: object, as = ownerToken) =>
    fetch(app.baseUrl + path, { method, headers: { authorization: "Bearer " + as,
      ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body) });
  const api = (path: string, method?: string, body?: object, as?: string) => request("/api/remote" + path, method, body, as);
  const open = (fields: object, as?: string) => api("/sessions", "POST", { kind: "device", ...fields }, as);

  async function viewer(id: string, as = ownerToken) {
    const r = await api(`/sessions/${id}/view`, "POST", undefined, as);
    expect(r.status).toBe(200);
    const cookie = r.headers.get("set-cookie")!.split(";")[0];
    const { src } = await r.json();
    const url = app.baseUrl + src;
    expect(await (await fetch(url, { headers: { cookie } })).text()).toBe("示例设备画面");
    const ws = new WebSocket(url.replace(/^http/, "ws").replace("/?token", "/ws?token"), { headers: { cookie } });
    const frames: string[] = [];
    sockets.add(ws);
    ws.on("message", data => frames.push(data.toString())).once("close", () => sockets.delete(ws));
    await expect.poll(() => frames[0]).toContain('"type":"ready"');
    return { ws, frames, pid: JSON.parse(frames[0]).pid };
  }

  it("reports status, lists devices and sources, and checks connection addresses", async () => {
    expect(await (await api("")).json()).toMatchObject({ available: false, version: null, device: { available: true, version: "0.0.1" } });
    expect(await (await request("/api/device")).json()).toMatchObject({ installed: true, version: "0.0.1", spec: "github:lejunyang/ai-auto-android" });
    expect(await (await api("/devices")).json()).toEqual({
      devices: [{ serial: "demo-usb", model: "示例手机", session: null, state: "device" },
        { serial: "demo-offline", model: null, session: null, state: "offline" }],
      providers: [{ id: "demo:pool", label: "示例设备池", offers: [{ key: "available", label: "示例手机", detail: "测试用", held: false }] },
        { id: "demo:broken", label: "另一个设备池", offers: [], error: expect.stringContaining("暂时不可用") }],
    });
    expect(providerCalls[0]).toMatchObject({ action: "list", userId: "owner" });
    for (const bad of ["host", "https://example.test:5555", "example.test:0", "example.test:65536", "-flag:5555", "bad host:5555"])
      expect((await api("/devices/connect", "POST", { address: bad })).status).toBe(400);
    expect(await (await api("/devices/connect", "POST", { address })).json()).toEqual({ serial: address });
    expect(commands()).toContainEqual(["devices", "connect", address, "--json"]);
  });

  it("refuses non-owner device starts, listing, connecting and installing", async () => {
    expect((await open({ serial: "demo-usb" }, token)).status).toBe(403);
    expect((await open({ provider: "demo:pool" }, token)).status).toBe(403);
    expect((await api("/devices", "GET", undefined, token)).status).toBe(403);
    expect((await api("/devices/connect", "POST", { address }, token)).status).toBe(403);
    expect((await request("/api/device/install", "POST", undefined, token)).status).toBe(403);
  });

  it("prompts for installation before attempting a session or reserving a device", async () => {
    const before = providerCalls.length;
    available = false;
    try {
      for (const r of [await open({ serial: "demo-usb" }), await open({ provider: "demo:pool" }),
        await api("/devices"), await api("/devices/connect", "POST", { address })]) {
        expect(r.status).toBe(409);
        expect((await r.json()).error).toContain("omem setup device");
      }
      expect(providerCalls).toHaveLength(before);
    } finally { available = true; }
  });

  it("opens once for concurrent requests, refreshes the viewer, and stops aactl on close", async () => {
    const responses = await Promise.all([open({ serial: "demo-usb" }), open({ serial: "demo-usb" })]);
    expect(responses.map(r => r.status)).toEqual([200, 200]);
    const [one, two] = await Promise.all(responses.map(r => r.json()));
    expect(one).toMatchObject({ kind: "device", title: "示例手机", browser: null, window: null,
      device: { serial: "demo-usb", model: "示例手机", provider: null, expiresAt: null } });
    expect(one.id).toBe(two.id);
    expect(commands().filter(args => args[0] === "assist" && args[2] === "demo-usb"))
      .toEqual([["assist", "--device", "demo-usb", "--until-stdin-closes", ...defaultViewer]]);
    expect((await (await api("/devices")).json()).devices[0].session).toBe(one.id);
    const path = `/sessions/${one.id}`;
    const watched = await viewer(one.id);
    expect((await api(path + "/recording", "POST", {})).status).toBe(400);
    expect((await api(path + "/recording", "DELETE")).status).toBe(400);
    expect((await api(path + "/navigate", "POST", { url: "https://example.test/" })).status).toBe(400);
    await api("/settings", "PUT", { format: "jpeg", fps: 12 });
    const refreshed = await api(path + "/viewer", "POST");
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).id).toBe(one.id);
    expect(commands()).toContainEqual(["assist", "--device", "demo-usb", "--until-stdin-closes",
      "--codecs", "jpeg", "--quality", "70", "--max-size", "1600", "--fps", "12"]);
    const newer = await viewer(one.id);
    expect(newer.pid).not.toBe(watched.pid);
    expect((await api(path, "DELETE")).status).toBe(200);
    for (const pid of [watched.pid, newer.pid]) expect(calls().some(c => c.pid === pid && c.event === "stdin-closed")).toBe(true);
    expect((await api("/settings", "PUT", { format: DEFAULT_SETTINGS.format, fps: DEFAULT_SETTINGS.fps })).status).toBe(200);
  });

  it("shows aactl's startup error and rejects ambiguous input", async () => {
    for (const body of [{}, { provider: "demo:pool", serial: "demo-usb" }, { serial: "demo-usb", minutes: 1 }])
      expect((await open(body)).status).toBe(400);
    const r = await open({ serial: "failed-device" });
    expect(r.status).toBe(502);
    expect((await r.json()).error).toContain("aactl assist：设备还没有授权调试");
    expect((await (await api("")).json()).sessions).toEqual([]);
  });

  it("filters input for readers and starts a separate aactl for operating grants", async () => {
    const { id } = await (await open({ serial: "demo-usb" })).json();
    const path = `/sessions/${id}`;
    expect((await api(path + "/view", "POST", undefined, token)).status).toBe(403);
    const granted = await api(path + "/grants", "POST", { userId: member, mode: "view" });
    expect(granted.status).toBe(200);
    const grant = await granted.json();
    const read = await viewer(id, token);
    const own = await viewer(id);
    expect(read.pid).toBe(own.pid);
    await expect.poll(() => own.frames).toContain('{"type":"take"}');
    expect((await (await api("", "GET", undefined, token)).json()).sessions)
      .toMatchObject([{ id, kind: "device", grant: { mode: "view" } }]);
    read.ws.send('{"type":"text","text":"x"}');
    read.ws.send('{"type":"hello","accept":["jpeg"],"extra":true}');
    read.ws.send('{"type":"keyframe"}');
    await expect.poll(() => read.frames.slice(1)).toEqual(['{"type":"hello","accept":["jpeg"]}', '{"type":"keyframe"}']);
    const closed = once(read.ws, "close");
    expect((await api(path + "/grants/" + grant.id, "PATCH", { mode: "operate" })).status).toBe(200);
    await closed;
    const operator = await viewer(id, token);
    expect(operator.pid).not.toBe(own.pid);
    operator.ws.send('{"type":"text","text":"x"}');
    await expect.poll(() => operator.frames).toContain('{"type":"text","text":"x"}');
    expect((await api(path, "DELETE")).status).toBe(200);
    await expect.poll(() => calls().some(c => c.pid === operator.pid && c.event === "stdin-closed")).toBe(true);
  });

  it("reserves, connects, opens, and releases the same device with caller-scoped auditing", async () => {
    const before = commands().length;
    const response = await open({ provider: "demo:pool", key: "available", minutes: 20 });
    expect(response.status).toBe(200);
    const s = await response.json();
    expect(s).toMatchObject({ title: "池里的手机", device: { serial: address, provider: "demo:pool", expiresAt: expect.any(String) } });
    expect((await (await open({ provider: "demo:pool", key: "available" })).json()).id).toBe(s.id);
    expect((await (await open({ serial: address })).json()).id).toBe(s.id);
    expect(providerCalls.filter(c => c.action === "acquire" && c.key === "available"))
      .toEqual([expect.objectContaining({ minutes: 20, userId: "owner", idempotencyKey: expect.any(String) })]);
    expect((await api(`/sessions/${s.id}`, "DELETE")).status).toBe(200);
    expect(commands().slice(before)).toEqual([
      ["devices", "list", "--json"],
      ["devices", "connect", address, "--json"],
      ["assist", "--device", address, "--until-stdin-closes", ...defaultViewer],
      ["devices", "disconnect", address, "--json"],
    ]);
    expect(providerCalls.at(-1)).toMatchObject({ action: "release", userId: "owner", key: "available", idempotencyKey: expect.any(String) });
    expect(providerCalls.at(-1)?.commands.at(-1)).toEqual(["devices", "disconnect", address, "--json"]);
    expect((await auditLog(app)).slice(0, 2)).toMatchObject([
      { action: "remote.device.release", actor: "owner", target: "demo:pool", detail: { key: "available", ok: true } },
      { action: "remote.device.acquire", actor: "owner", target: "demo:pool", detail: { key: "available" } },
    ]);
  });

  it("leaves a device the person already held as it was: not returned, and its existing connection kept", async () => {
    process.env.FAKE_AACTL_ATTACHED = address;
    try {
      const before = commands().length;
      const acquired = (await auditLog(app)).filter(a => a.action.startsWith("remote.device.")).length;
      const s = await (await open({ provider: "demo:pool", key: "kept" })).json();
      expect(s.device).toMatchObject({ serial: address, provider: "demo:pool" });
      expect((await api(`/sessions/${s.id}`, "DELETE")).status).toBe(200);
      expect(commands().slice(before).map(c => c.slice(0, 2))).toEqual([["devices", "list"], ["assist", "--device"]]);
      expect(providerCalls.some(c => c.action === "release" && c.key === "kept")).toBe(false);
      expect((await auditLog(app)).filter(a => a.action.startsWith("remote.device.")).length).toBe(acquired);
    } finally { delete process.env.FAKE_AACTL_ATTACHED; }
  });

  it("returns a lease after either connect or assist fails", async () => {
    for (const key of ["connect-failure", "assist-failure"]) {
      const r = await open({ provider: "demo:pool", key });
      expect(r.status).toBe(502);
      expect(providerCalls.at(-1)).toMatchObject({ action: "release", key });
      expect(providerCalls.at(-1)?.commands.at(-1)?.slice(0, 2)).toEqual(["devices", "disconnect"]);
    }
  });

  it("cuts off every viewer at expiry even while renewal and another acquisition are pending", async () => {
    let finishRenew!: (result: { expiresAt: string }) => void;
    let unblock!: () => void;
    const renewing = new Promise<{ expiresAt: string }>(resolve => { finishRenew = resolve; });
    const blocked = new Promise<void>(resolve => { unblock = resolve; });
    const renew = vi.spyOn(provider, "renew").mockReturnValueOnce(renewing);
    const acquire = vi.spyOn(provider, "acquire");
    const releases = () => providerCalls.filter(c => c.action === "release" && c.key === "expires");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      const { id, device } = await (await open({ provider: "demo:pool", key: "expires" })).json();
      const path = `/sessions/${id}`;
      expect((await api(path + "/grants", "POST", { userId: member, mode: "view" })).status).toBe(200);
      const own = await viewer(id);
      const read = await viewer(id, token);
      expect(renew).toHaveBeenCalledTimes(1);
      // An unnamed acquisition may resolve to this same device while teardown waits behind it.
      acquire.mockImplementationOnce(async () => {
        await blocked;
        return { key: "expires", label: "池里的手机", adb: address, held: true, expiresAt: device.expiresAt };
      });
      const busy = open({ provider: "demo:pool" });
      await expect.poll(() => acquire.mock.calls.length).toBe(2);
      await vi.advanceTimersByTimeAsync(Date.parse(device.expiresAt) - Date.now() + 1);
      vi.useRealTimers();

      await expect.poll(() => [own.ws.readyState, read.ws.readyState]).toEqual([WebSocket.CLOSED, WebSocket.CLOSED]);
      for (const user of [ownerToken, token]) {
        expect((await api(path + "/view", "POST", undefined, user)).status).toBe(404);
        expect((await (await api("", "GET", undefined, user)).json()).sessions.some((s: { id: string }) => s.id === id)).toBe(false);
      }
      finishRenew({ expiresAt: new Date(Date.now() + 900_000).toISOString() });
      expect((await api(path + "/view", "POST")).status).toBe(404);
      expect(releases()).toHaveLength(0);
      unblock();
      expect((await busy).status).toBe(404);
      await expect.poll(() => releases().length).toBe(1);
    } finally {
      vi.useRealTimers();
      finishRenew({ expiresAt: new Date().toISOString() });
      unblock();
      renew.mockRestore();
      acquire.mockRestore();
    }
  });

  it("renews while watched and returns the lease on an unexpected device exit", async () => {
    const { id, device } = await (await open({ provider: "demo:pool", key: "renew" })).json();
    expect(providerCalls.some(c => c.action === "renew" && c.key === "renew")).toBe(false);
    const watched = await viewer(id);
    await expect.poll(async () => (await (await api("")).json()).sessions[0].device.expiresAt).not.toBe(device.expiresAt);
    expect(providerCalls.at(-1)).toMatchObject({ action: "renew", key: "renew", minutes: 15, userId: "owner" });
    watched.ws.send('{"type":"demo-drop"}');
    await expect.poll(() => providerCalls.at(-1)).toMatchObject({ action: "release", key: "renew" });
    expect((await api(`/sessions/${id}/view`, "POST")).status).toBe(404);
  });

  it.skipIf(process.platform === "win32")("uses the same ADB as aactl 0.0.1 when disconnect is unavailable", async () => {
    const adb = join(app.home, "fake-adb");
    const adbLog = join(app.home, "adb.json");
    writeFileSync(adb, '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(' + JSON.stringify(adbLog) + ', JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
    process.env.FAKE_AACTL_ADB = adb;
    try {
      const { id } = await (await open({ provider: "demo:pool" })).json();
      expect((await api(`/sessions/${id}`, "DELETE")).status).toBe(200);
      expect(JSON.parse(readFileSync(adbLog, "utf8"))).toEqual(["disconnect", address]);
    } finally { delete process.env.FAKE_AACTL_ADB; }
  });

  it("releases the pool device before disabling its isolated plugin and stops access on trust withdrawal", async () => {
    const root = join(app.home, "plugins");
    const dir = join(root, "isolateddemo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plugin.yaml"), "id: isolateddemo\nname: 隔离设备池\npermissions: { deviceProvider: true }\n");
    writeFileSync(join(dir, "server.mjs"), `
      import { writeFileSync } from "node:fs";
      export default api => api.deviceProvider({
        id: "pool", label: "隔离设备池", access: "members",
        async list(ctx) { return [{ key: "usb", label: ctx.userId }]; },
        async acquire(ctx, { key }) { return { key, label: ctx.userId, adb: "demo-usb" }; },
        async release(ctx, { key }) {
          writeFileSync(api.dataDir + "/released.json", JSON.stringify({ userId: ctx.userId, key, id: ctx.idempotencyKey }));
        },
      });
    `);
    try {
      await loadPlugins(app, [{ dir: root, source: "data" }]);
      expect((await trustPlugin(app, "isolateddemo", "isolated")).runMode).toBe("isolated");
      const { providers } = await (await api("/devices")).json();
      expect(providers).toContainEqual({ id: "isolateddemo:pool", label: "隔离设备池", offers: [{ key: "usb", label: "owner" }] });
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'remote.devices','global','','allow','','owner')", member);
      expect(await (await api("/devices", "GET", undefined, token)).json()).toEqual({
        devices: [], providers: [{ id: "isolateddemo:pool", label: "隔离设备池", offers: [{ key: "usb", label: member }] }],
      });
      const before = commands().length;
      const s = await (await open({ provider: "isolateddemo:pool", key: "usb" })).json();
      expect(s.device).toEqual({ serial: "demo-usb", model: "示例手机", provider: "isolateddemo:pool", expiresAt: null });
      await setPluginEnabled(app, "isolateddemo", false);
      expect((await api(`/sessions/${s.id}/view`, "POST")).status).toBe(404);
      expect(commands().slice(before).map(a => a[0])).toEqual(["assist"]);
      expect(JSON.parse(readFileSync(join(app.home, "plugin-data", "isolateddemo", "released.json"), "utf8")))
        .toEqual({ userId: "owner", key: "usb", id: expect.any(String) });

      await setPluginEnabled(app, "isolateddemo", true);
      const reopened = await (await open({ provider: "isolateddemo:pool", key: "usb" })).json();
      expect(reopened.device?.serial).toBe("demo-usb");
      await untrustPlugin(app, "isolateddemo");
      expect((await api(`/sessions/${reopened.id}/view`, "POST")).status).toBe(404);
    } finally {
      await run(app.db, "delete from member_capability_overrides where user_id=? and capability='remote.devices'", member);
      forgetPlugin("isolateddemo");
    }
  });
});
