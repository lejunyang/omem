import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import JSZip from "jszip";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startServer } from "../../../../src/app/http/server.ts";
import { callTool, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { createApiToken, createUser, personalSpaceId, setUserRole } from "../../../../src/core/users.ts";
import { createSession } from "../../../../src/kernel/identity/login/sessions.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { runEvents } from "../../../../src/kernel/agent/runs/events.ts";
import * as bundle from "../../../../src/adapters/remote/emulator/bundle.ts";
import { base, createOptions, createPhone, phones, stop } from "../../../../src/adapters/remote/emulator/sessions.ts";
import { image } from "../../../../src/adapters/remote/emulator/release.ts";
import { testApp } from "../../../helpers.ts";

describe("personal Android phones", async () => {
  const app = await testApp(), userId = "sam", spaceId = personalSpaceId(userId);
  app.config.token = "test-owner";
  let server: Awaited<ReturnType<typeof startServer>>, token: string;
  const tokens = new Set<string>();
  const api = (path: string, method = "GET", body?: object, auth = token) =>
    fetch(app.baseUrl + "/api/" + path, { method, headers: { authorization: "Bearer " + auth,
      ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body) });
  const create = (opts: object = {}) => api("emulator/phones", "POST", { mode: "browser", ...opts });
  const at = (id: string) => "emulator/phones/" + id;
  const access = (id: string, access: string) => api(at(id) + "/access", "POST", { access });
  async function permit(capability: string) {
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'global','','allow','','owner')", userId, capability);
  }
  beforeAll(async () => {
    await createUser(app, { id: userId, name: "成员" });
    await createSession(app, userId, { via: "link" });
    token = await createApiToken(app, userId);
    const disk = join(app.home, "test.img");
    await writeFile(disk, "abcdefgh");
    const files = new JSZip().file("index.html", "<head></head><body></body>");
    vi.spyOn(bundle, "loadRelease").mockResolvedValue({ disk, files });
    server = await startServer(app, { port: 0, quiet: true });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const t of tokens) await revokeToolToken(t);
    tokens.clear();
    for (const p of phones(app).values()) await stop(app, p);
    await run(app.db, "delete from member_capability_overrides where user_id = ?", userId);
    await setUserRole(app, userId, "member");
  });
  afterAll(async () => { vi.restoreAllMocks(); await server.close(); app.db.close(); });

  async function open(name = "Android", network = false) {
    const res = await create({ name, network });
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")!;
    const phone = await res.json();
    expect(cookie).toContain("HttpOnly; SameSite=Strict");
    expect(cookie).toContain("Path=" + phone.src);
    expect(phone).not.toHaveProperty("clientKey");
    return { id: phone.id as string, url: app.baseUrl + phone.src, cookie: cookie.split(";")[0] };
  }
  type Open = Awaited<ReturnType<typeof open>>;
  function connect(p: Open, path = "control", origin = app.baseUrl) {
    return new WebSocket(p.url.replace(/^http/, "ws") + path, { headers: { cookie: p.cookie, origin } });
  }
  async function ready(p: Open) {
    const ws = connect(p);
    await once(ws, "open");
    ws.send(JSON.stringify({ state: { phase: "ready", width: 1080, height: 1920, saved: false } }));
    await vi.waitFor(() => expect(phones(app).get(p.id)?.state.phase).toBe("ready"));
    return ws;
  }
  async function toolRun(runId: string) {
    await run(app.db, "update runs set status='running' where id=?", runId);
    const prep = await prepareRun(app, { actor: { role: "assistant" }, runId, spaceId, userId, profileId: "codex" });
    tokens.add(prep.token);
    return (await toolContextForToken(app, prep.token))!;
  }
  async function web(conversationId?: string) {
    const r = await api("ask", "POST", { conversationId, text: "查看当前手机", space: spaceId });
    expect(r.status).toBe(200);
    return toolRun((await r.json()).runId);
  }
  async function chat(chatId: string, isGroup: boolean, extra = {}) {
    const r = await receive(app, { userId, channel: "lark", chatId, isGroup, externalMessageId: chatId + "-test",
      text: "查看手机", mergeMs: 0, ...extra });
    return toolRun(r.runId!);
  }

  it("checks the person, browser grant and optional networking separately from hosting and adb", async () => {
    expect((await create()).status).toBe(403);
    await permit("remote.browser");
    expect((await api("emulator/status")).status).toBe(403);
    expect((await create()).status).toBe(403);
    await permit("emulator.browser");
    for (const role of ["viewer", "observer"]) {
      await setUserRole(app, userId, role);
      expect((await create()).status).toBe(403);
    }
    await setUserRole(app, userId, "member");
    expect((await create({ mode: "host" })).status).toBe(403);
    expect((await create({ adb: true })).status).toBe(403);
    expect((await create({ network: true })).status).toBe(403);
    for (const bad of [{ memory: 8192 }, { name: "../other" }, { userId: "owner" }, { exec: true }])
      expect((await create(bad)).status).toBe(400);
    const p = await open();
    expect((await create()).status).toBe(409);
    expect((await access(p.id, "chat")).status).toBe(409);
    expect((await api(at(p.id), "DELETE", undefined, "test-owner")).status).toBe(404);
    expect((await (await api("emulator/status", "GET", undefined, "test-owner")).json()).phones).toEqual([]);
    expect(await (await api("emulator/status")).json()).toMatchObject({
      browser: true, host: false, network: false, adb: false, phones: [{ id: p.id, spaceId, access: "off" }],
    });
    for (const memory of [2048, 4096]) expect((await create({ memory })).status).toBe(200);
    await open("four");
    expect((await create({ name: "five" })).status).toBe(409);
  });

  it("a host-only member can view their own frames without browser, ADB or network privileges", async () => {
    await permit("emulator.host");
    expect(await (await api("remote")).json()).toMatchObject({ mayBrowse: false, desktop: false, profiles: [] });
    expect((await api("remote/devices")).status).toBe(403);
    expect((await create()).status).toBe(403);
    expect((await create({ mode: "host", adb: true })).status).toBe(403);
    expect((await create({ mode: "host", network: true })).status).toBe(403);
    const phone = await createPhone(app, userId, createOptions.parse({ mode: "host" }));
    const other = await createPhone(app, "owner", createOptions.parse({ mode: "host" }));
    expect(phone.scope).not.toEqual(other.scope);
    expect(await (await api("emulator/status")).json()).toMatchObject({
      browser: false, host: true, network: false, adb: false, phones: [{ id: phone.id, spaceId }],
    });
    const url = app.baseUrl + base(phone);
    const start = await fetch(url + "?launch=" + phone.ticket);
    const ws = await ready({ id: phone.id, url, cookie: start.headers.get("set-cookie")!.split(";")[0] });
    ws.once("message", data => {
      const req = JSON.parse(data.toString());
      ws.send(JSON.stringify({ id: req.id, result: { jpeg: "/9j/AA==" } }));
    });
    expect(await (await api(at(phone.id) + "/frame")).json()).toEqual({ jpeg: "/9j/AA==" });
    expect((await api(at(other.id) + "/frame")).status).toBe(404);
    expect((await api(at(phone.id) + "/frame", "GET", undefined, "test-owner")).status).toBe(404);
    await permit("emulator.browser");
    const local = await open();
    await run(app.db, "update member_capability_overrides set revoked=1 where user_id=? and capability='emulator.host'", userId);
    await app.events.emit("member-access", userId);
    await expect.poll(() => ws.readyState).toBe(WebSocket.CLOSED);
    expect([...phones(app).keys()]).toEqual([other.id, local.id]);
    expect((await api(at(phone.id) + "/frame")).status).toBe(404);
  });

  it("exchanges exactly one hosted launch ticket and waits for a control connection before reporting success", async () => {
    const phone = await createPhone(app, "owner", createOptions.parse({ mode: "host" }));
    const url = app.baseUrl + base(phone);
    const launch = url + "?launch=" + phone.ticket;
    expect((await fetch(url + "?launch=wrong")).status).toBe(404);
    const start = await fetch(launch);
    expect(start.status).toBe(200);
    expect(await start.text()).not.toContain(phone.clientKey);
    expect((await fetch(launch)).status).toBe(404);
    const opened = vi.fn();
    phone.onConnect = opened;
    const cookie = start.headers.get("set-cookie")!.split(";")[0];
    await ready({ id: phone.id, url, cookie });
    expect(opened).toHaveBeenCalledOnce();
    await stop(app, phone);
    // A real executable, but exits on Chromium's arguments without opening the page.
    vi.stubEnv("OMEM_EMULATOR_CHROME", process.execPath);
    const failed = await api("emulator/phones", "POST", { mode: "host" }, "test-owner");
    expect(failed.status).toBe(409);
    expect(await failed.text()).not.toContain("launch=");
    expect(phones(app).size).toBe(0);
  });

  it("returns control without stopping the phone when only the permission to ask is revoked", async () => {
    await permit("emulator.browser");
    const p = await open();
    const ws = await ready(p);
    expect((await access(p.id, "chat")).status).toBe(200);
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'ask.send','global','','deny','','owner')", userId);
    await app.events.emit("member-access", userId);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(await (await api("emulator/status")).json()).toMatchObject({ chat: false, phones: [{ id: p.id, access: "off" }] });
    expect((await access(p.id, "chat")).status).toBe(403);
  });

  it("isolates the page, ranges and sockets from other tabs and origins", async () => {
    await permit("emulator.browser");
    const p = await open(), other = await open("other");
    const headers = { cookie: p.cookie }, url = p.url + "files/distros/" + image.name;
    expect((await fetch(url)).status).toBe(404);
    expect((await fetch(url, { headers: { cookie: other.cookie } })).status).toBe(404);
    expect((await fetch(p.url, { headers: { ...headers, origin: "https://example.org" } })).status).toBe(404);
    const page = await fetch(p.url, { headers });
    expect(page.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
    expect(page.headers.get("cache-control")).toContain("no-store");
    expect(await page.text()).toContain(phones(app).get(p.id)!.scope);
    expect((await fetch(p.url + "invalid", { headers })).status).toBe(404);
    const head = await fetch(url, { method: "HEAD", headers });
    expect(head.headers.get("content-length")).toBe(String(image.bytes));
    const chunk = await fetch(url, { headers: { ...headers, range: "bytes=3-6" } });
    expect(chunk.status).toBe(206);
    expect(chunk.headers.get("content-range")).toBe(`bytes 3-6/${image.bytes}`);
    expect(await chunk.text()).toBe("defg");
    expect((await fetch(url, { headers: { ...headers, range: "bytes=10-4" } })).status).toBe(416);
    for (const invalid of [() => connect(p, "wisp"), () => connect(p, "control", "http://127.0.0.1:1"), () => connect({ ...p, cookie: other.cookie })])
      await expect(once(invalid(), "open")).rejects.toThrow();
    const ws = await ready(p);
    const closed = once(ws, "close");
    expect((await api(at(p.id), "DELETE")).status).toBe(200);
    await closed;
    expect((await fetch(p.url, { headers })).status).toBe(404);
  });

  it("binds the two tools to a real web turn and a separately enabled private channel only", async () => {
    await permit("emulator.browser");
    const p = await open(), ws = await ready(p);
    const authorized = await (await access(p.id, "chat")).json();
    const status = (ctx: Awaited<ReturnType<typeof toolRun>>) => callTool(ctx, "emulator_status", {});
    expect((await web()).tools?.has("emulator_control")).toBe(false);
    const selected = await web(authorized.conversationId);
    expect(selected.tools?.has("emulator_control")).toBe(true);
    expect((await status(selected)).isError).toBe(false);
    for (const other of [{ spaces: [] }, { spaceId: "elsewhere" }, { writable: [] }, { userId: "owner" }, { boardAccess: "read" as const }])
      expect((await status({ ...selected, ...other })).isError).toBe(true);
    const screen = callTool(selected, "omem_call", { tool: "emulator_control", args: { action: { kind: "screen" } } });
    const [message] = await once(ws, "message");
    const request = JSON.parse(message.toString());
    expect(request.action).toEqual({ kind: "screen" });
    ws.send(JSON.stringify({ id: request.id, result: { png: "iVBORw0KGgo=" } }));
    expect(await screen).toMatchObject({ isError: false, image: { mimeType: "image/png" } });
    expect((await runEvents(app, selected.runId!)).some(e => e.type === "emulator")).toBe(true);
    const early = await chat("early", false);
    expect(early.tools?.has("emulator_status")).toBe(false);
    expect((await access(p.id, "direct")).status).toBe(200);
    expect((await status(selected)).isError).toBe(true);
    expect((await status(early)).isError).toBe(true);
    const privateChat = await chat("direct", false);
    expect((await status(privateChat)).isError).toBe(false);
    const group = await chat("group", true, { spaceId });
    expect(group.tools?.has("emulator_status")).toBe(false);
    expect((await status({ ...privateChat, runId: group.runId })).isError).toBe(true);
    const other = await open("second");
    await ready(other);
    expect((await access(other.id, "direct")).status).toBe(409);
    const manual = api(at(p.id) + "/act", "POST", { kind: "key", key: "home" });
    const manualRequest = JSON.parse((await once(ws, "message"))[0].toString());
    ws.send(JSON.stringify({ id: manualRequest.id, result: {} }));
    expect((await manual).status).toBe(200);
    expect((await status(privateChat)).isError).toBe(true);
    expect(phones(app).get(p.id)?.access).toBe("off");
  });

  it("drops a stale response on takeover, rejects arbitrary actions and disconnects on close", async () => {
    await permit("emulator.browser");
    const p = await open(), ws = await ready(p);
    const grant = await (await access(p.id, "chat")).json();
    const ctx = await web(grant.conversationId);
    const use = (action: object) => callTool(ctx, "emulator_control", { action });
    expect((await use({ kind: "shell" })).isError).toBe(true);
    expect((await use({ kind: "tap", x: 1080, y: 0 })).isError).toBe(true);
    const pending = use({ kind: "screen" });
    const request = JSON.parse((await once(ws, "message"))[0].toString());
    expect((await use({ kind: "key", key: "home" })).isError).toBe(true);
    ws.send(JSON.stringify({ id: "stale", result: { png: "iVBORw0KGgo=" } }));
    await access(p.id, "off");
    ws.send(JSON.stringify({ id: request.id, result: { png: "iVBORw0KGgo=" } }));
    expect(await pending).toMatchObject({ isError: true });
    await access(p.id, "chat");
    expect((await use({ kind: "key", key: "back" })).isError).toBe(true);
    await run(app.db, "delete from member_capability_overrides where user_id = ?", userId);
    expect((await api(at(p.id) + "/act", "POST", { kind: "screen" })).status).toBe(403);
    expect((await fetch(p.url, { headers: { cookie: p.cookie } })).status).toBe(404);
    ws.close();
    await vi.waitFor(() => expect(phones(app).size).toBe(0));
  });

  it("refuses a loopback, non-web port and UDP on the network relay without opening a connection", async () => {
    await permit("emulator.browser");
    await permit("emulator.network");
    const p = await open("online", true);
    await ready(p);
    const socket = connect(p, "wisp");
    const [credit] = await once(socket, "message");
    expect(credit[0]).toBe(3);
    await expect(once(connect(p, "wisp"), "open")).rejects.toThrow();
    for (const [protocol, port] of [[1, 80], [1, 5555], [2, 443]]) {
      const packet = Buffer.concat([Buffer.from([1, 1, 0, 0, 0, protocol, 0, 0]), Buffer.from("127.0.0.1")]);
      packet.writeUInt16LE(port, 6);
      socket.send(packet);
      const [error] = await once(socket, "message");
      expect([...error.subarray(0, 5)]).toEqual([4, 1, 0, 0, 0]);
    }
  });
});
