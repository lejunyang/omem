import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { revokeToolToken } from "../../../src/agents/tools.ts";
import { createRun, runEvents } from "../../../src/kernel/agent/run/runs.ts";
import { once } from "node:events";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createSession } from "../../../src/kernel/identity/login/sessions.ts";
import { all, run } from "../../../src/core/db.ts";
import { createApiToken, createUser, personalSpaceId, updateUser } from "../../../src/core/users.ts";
import { setToolResolverForTests } from "../../../src/core/tools.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

describe("browser session grants", async () => {
  const app = await testApp();
  app.config.token = "test-owner";
  let server: Awaited<ReturnType<typeof startServer>>;
  const member = "visitor";
  let token: string;
  beforeAll(async () => {
    process.env.FAKE_AAD_TARGET_DIR = app.home;
    await createUser(app, { id: member, name: "成员" });
    await createSession(app, member, { via: "link" });
    token = await createApiToken(app, member);
    setToolResolverForTests(name => name === "aad" ? [process.execPath, join(import.meta.dirname, "../../fake-aad.ts")] : null);
    server = await startServer(app, { port: 0, quiet: true });
  });
  afterAll(async () => { await server.close(); delete process.env.FAKE_AAD_TARGET_DIR; setToolResolverForTests(null); app.db.close(); });

  const api = (path: string, method = "GET", body?: object, as = "test-owner") =>
    fetch(app.baseUrl + "/api/remote" + path, { method, headers: { authorization: "Bearer " + as,
      ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body) });
  async function open(extra: object = {}) {
    const r = await api("/sessions", "POST", { kind: "browser", ...extra });
    expect(r.status).toBe(200);
    return (await r.json()).id as string;
  }
  async function cap(mode: string) {
    await run(app.db, "insert or replace into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'global','','allow','','owner')", member, "remote." + mode);
  }
  async function connect(id: string, as = token) {
    const r = await api(`/sessions/${id}/view`, "POST", undefined, as);
    expect(r.status).toBe(200);
    const cookie = r.headers.get("set-cookie")!.split(";")[0];
    const { src } = await r.json();
    const url = app.baseUrl + src;
    expect((await fetch(url, { headers: { cookie } })).status).toBe(200);
    const ws = new WebSocket(url.replace(/^http/, "ws").replace("/?token", "/ws?token"), { headers: { cookie } });
    const frames: string[] = [];
    ws.on("message", data => frames.push(data.toString()));
    await expect.poll(() => frames).toContain(Buffer.from([1, 2, 3]).toString());
    return { ws, frames, cookie, url };
  }

  it("requires the capability and grant, isolates cookies, and filters viewer input before aad", async () => {
    const id = await open({ forMembers: true }), other = await open();
    const path = `/sessions/${id}`;
    // A browser that can reach this machine is only ever shown to someone else.
    const refused = await api(`/sessions/${other}/grants`, "POST", { userId: member, mode: "operate" });
    expect([refused.status, (await refused.json()).error]).toEqual([400, expect.stringContaining("给成员用")]);
    expect((await api(path + "/view", "POST", undefined, token)).ok).toBe(false);
    await cap("view");
    expect((await fetch(app.baseUrl + "/remote/" + id + "/?token=viewer", { headers: { authorization: "Bearer " + token } })).ok).toBe(false);
    expect((await (await api("", "GET", undefined, token)).json()).sessions).toEqual([]);
    expect((await api(path + "/view", "POST", undefined, token)).ok).toBe(false);
    const grant = await (await api(path + "/grants", "POST", { userId: member, mode: "view" })).json();
    const view = await connect(id);
    expect((await fetch(view.url.replace(id, other), { headers: { cookie: view.cookie } })).ok).toBe(false);
    const listed = await (await api("")).json();
    expect(listed.sessions.find((s: { id: string }) => s.id === id).grants[0]).toMatchObject({ userId: member, connected: true });
    for (const type of ["mouse","key","text","paste","clipboard","navigate","script","viewport","take","release","unknown"]) view.ws.send(JSON.stringify({ type }));
    view.ws.send(Buffer.from([4, 5]));
    view.ws.send('{"type":"keyframe"}');
    await expect.poll(() => view.frames.at(-1)).toBe('{"type":"keyframe"}');
    expect(view.frames).toHaveLength(3);
    for (const [suffix, method, body] of [
      ["/sessions", "POST", { kind: "desktop" }], ["/screens", "GET"], [path, "DELETE"],
      [path + "/recording", "POST", {}], ["/settings", "PUT", {}], [path + "/viewer", "POST"],
      [path + "/navigate", "POST", { url: "https://example.test/" }],
      [path + "/grants", "POST", { userId: member, mode: "view" }], [path + "/grants/" + grant.id, "DELETE"],
    ] as const) expect((await api(suffix, method, body, token)).ok).toBe(false);
    const closed = once(view.ws, "close");
    await api(path + "/grants/" + grant.id, "PATCH", { mode: "operate" });
    await closed;
    expect((await api(path + "/view", "POST", undefined, token)).ok).toBe(false);
    await cap("operate");
    const operator = await connect(id);
    expect((await fetch(view.url, { headers: { cookie: view.cookie } })).ok).toBe(false);
    expect((await api(path + "/navigate", "POST", { url: "https://example.test/" }, token)).status).toBe(200);
    const ownerView = await connect(id, "test-owner");
    const ownersList = await (await api("")).json();
    expect(ownersList.sessions.find((s: {id:string}) => s.id === id).connections).toEqual(expect.arrayContaining([
      { userId: member, mode: "operate" }, { userId: "owner", mode: "operate" }
    ]));
    const stream = await fetch(operator.url, { headers: { cookie: operator.cookie, accept: "application/x-test-stream" } });
    const reader = stream.body!.getReader();
    await reader.read();
    const streamEnded = expect(reader.read()).rejects.toThrow();
    const target = join(app.home, "9333-PAGE1");
    writeFileSync(target, "");
    for (const [ws, text, expected] of [
      [ownerView.ws, "A", "A"], [operator.ws, "B", "AB"], [ownerView.ws, "C", "ABC"],
    ] as const) {
      ws.send(JSON.stringify({ type: "text", text }));
      await expect.poll(() => readFileSync(target, "utf8")).toBe(expected);
    }
    operator.ws.send('{"type":"clipboard"}');
    await expect.poll(() => operator.frames.at(-1)).toContain('"fileId"');
    const { fileId } = JSON.parse(operator.frames.at(-1)!);
    expect((await fetch(operator.url.replace("/?token", "/clipboard/" + fileId + "?token"), { headers: { cookie: operator.cookie } })).status).toBe(200);
    const ended = once(operator.ws, "close");
    await api(path + "/grants/" + grant.id, "DELETE");
    const [code, reason] = await ended;
    expect([code, reason.toString()]).toEqual([1008, "revoked"]);
    await streamEnded;
    expect(ownerView.ws.readyState).toBe(WebSocket.OPEN);
    ownerView.ws.close();
    expect((await fetch(operator.url, { headers: { cookie: operator.cookie } })).ok).toBe(false);
    expect((await all<{ action: string }>(app.db, "select action from audit_events where target=? order by id", id)).map(r => r.action)).toEqual(["remote.grant","remote.grant","remote.revoke"]);
  });

  it("opens HTTP and WS after upgrading with a legacy /remote cookie", async () => {
    const id = await open();
    const legacy = "omem_remote=before-upgrade";
    const opened = await fetch(app.baseUrl + `/api/remote/sessions/${id}/view`, {
      method: "POST", headers: { authorization: "Bearer test-owner" },
    });
    expect(opened.status).toBe(200);
    const current = opened.headers.get("set-cookie")!.split(";")[0];
    // Browsers send the more specific session path first, then the old /remote path.
    const cookie = current + "; " + legacy;
    const url = app.baseUrl + (await opened.json()).src;
    expect((await fetch(url, { headers: { cookie: legacy } })).status).toBe(401);
    expect((await fetch(url, { headers: { cookie } })).status).toBe(200);
    const ws = new WebSocket(url.replace(/^http/, "ws").replace("/?token", "/ws?token"), { headers: { cookie } });
    try {
      const [frame] = await once(ws, "message");
      expect(frame.toString()).toContain("ready assist");
    } finally {
      ws.close();
      await api("/sessions/" + id, "DELETE");
    }
  });

  it("limits grant duration, recipients and targets", async () => {
    const id = await open(), path = "/sessions/" + id + "/grants";
    const recipient = { userId: member, mode: "view" };
    expect((await api(path, "POST", { ...recipient, hours: 25 })).status).toBe(400);
    await createUser(app, { id: "offline", name: "未登录成员" });
    await run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by)
      values('offline','remote.view','global','','allow','','owner')`);
    await cap("view");
    expect((await api("/grant-candidates", "GET", undefined, token)).status).toBe(403);
    const candidates = await (await api("/grant-candidates")).json();
    expect(candidates.map((c: {id:string}) => c.id)).toEqual([member]);
    expect(Object.keys(candidates[0]).sort()).toEqual(["caps", "id", "name"]);
    expect(candidates[0].caps).toContain("remote.view");
    expect((await api(path, "POST", { ...recipient, userId: "offline" })).status).toBe(400);
    await updateUser(app, member, { disabled: true });
    expect(await (await api("/grant-candidates")).json()).toEqual([]);
    expect((await api(path, "POST", recipient)).status).toBe(400);
    await updateUser(app, member, { disabled: false });
    const start = Date.now();
    const grant = await (await api(path, "POST", recipient)).json();
    expect(Date.parse(grant.expiresAt)).toBeGreaterThanOrEqual(start + 2 * 3600_000);
    expect(Date.parse(grant.expiresAt)).toBeLessThanOrEqual(Date.now() + 2 * 3600_000);
    expect((await api(path, "POST", recipient)).status).toBe(409);
    const desk = await (await api("/sessions", "POST", { kind: "desktop" })).json();
    expect((await api("/sessions/" + desk.id + "/grants", "POST", recipient)).status).toBe(400);
    expect((await api("/sessions/" + desk.id + "/view", "POST", undefined, token)).ok).toBe(false);
    expect((await api("/sessions/" + desk.id + "/grants/" + grant.id, "PATCH", { hours: 1 })).ok).toBe(false);
  });

  it("registers the skill's opened tab with the run identity and detaches when the page closes; a member's run outside a sandbox has no browser", async () => {
    // A member's run outside any sandbox runs as omem's own system user: no browser, nothing to register.
    const memberJob = await createRun(app, { kind: "agent", title: "浏览器", spaceId: personalSpaceId(member), userId: member });
    const memberPrep = await prepareRun(app, { actor: { role: "assistant" }, runId: memberJob.id, spaceId: personalSpaceId(member), userId: member, profileId: "codex" });
    const script = join(import.meta.dirname, "../../../skills/library/desktop-control/scripts/browser.mjs");
    try {
      expect(memberPrep.mcp.env).not.toHaveProperty("OMEM_BROWSER_PROFILES");
      expect(memberPrep.mcp.env?.OMEM_DESKTOP_TOOLS).toBe("off");
      expect((await api("/agent-browser", "POST", { profile: "demo", pageId: "PAGE1" }, memberPrep.token)).status).toBe(403);
      await expect(promisify(execFile)(process.execPath, [script, "open", "demo"], { env: { ...process.env, ...memberPrep.mcp.env } }))
        .rejects.toThrow(/这一轮没有浏览器/);
    } finally { await revokeToolToken(memberPrep.token); }

    const spaceId = personalSpaceId("owner");
    const job = await createRun(app, { kind: "agent", title: "浏览器", spaceId, userId: "owner" });
    const prep = await prepareRun(app, { actor: { role: "assistant" }, runId: job.id, spaceId, userId: "owner", profileId: "codex" });
    const root = join(app.home, "remote", "profiles"), dir = join(root, "demo");
    const launched = ["--user-data-dir=" + dir];
    mkdirSync(dir, { recursive: true });
    expect(prep.mcp.env?.OMEM_BROWSER_PROFILES).toBe(root);
    const pageId = "PAGE1";
    const cdp = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url === "/json/version" ? {} : { id: pageId }));
    });
    const ws = new WebSocketServer({ server: cdp, path: "/devtools/page/" + pageId });
    ws.on("connection", client => client.on("message", () => client.send(JSON.stringify({ id: 1, result: { arguments: launched } }))));
    cdp.listen(0, "127.0.0.1");
    await once(cdp, "listening");
    const port = (cdp.address() as { port: number }).port;
    writeFileSync(join(dir, "DevToolsActivePort"), port + "\n/devtools/browser/demo");
    const env = { ...process.env, ...prep.mcp.env, OMEM_CHROME: join(app.home, "unused-chrome") };
    const launch = () => promisify(execFile)(process.execPath, [script, "open", "demo", "--url", "https://example.test/"], { env });
    try {
      // Only a run's own token registers a tab.
      expect((await api("/agent-browser", "POST", { profile: "demo", pageId })).ok).toBe(false);
      const log = join(app.home, "registration.jsonl");
      process.env.FAKE_AAD_LOG = log;
      const { sessionId } = JSON.parse((await launch()).stdout);
      expect(JSON.parse((await launch()).stdout).sessionId).toBe(sessionId);
      const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      // One viewer for the page; the first page with no video check yet also checks once.
      expect(calls.filter(args => args[0] === "assist" && !args.includes("--probe-video"))).toHaveLength(1);
      expect(calls.filter(args => args.includes("--probe-video")).length).toBeLessThanOrEqual(1);
      const list = await (await api("")).json();
      expect(list.sessions).toContainEqual(expect.objectContaining({ id: sessionId, runId: job.id, mine: true }));
      expect((await runEvents(app, job.id)).filter(e => "link" in e.data && e.data.link === "#/remote/" + sessionId)).toHaveLength(1);
      await cap("view");
      expect((await (await api("", "GET", undefined, token)).json()).sessions.map((s: {id:string}) => s.id)).not.toContain(sessionId);
      // The owner's own browser reaches this machine: a member may watch it, never operate it.
      expect((await api("/sessions/" + sessionId + "/grants", "POST", { userId: member, mode: "operate" })).status).toBe(400);
      expect((await api("/sessions/" + sessionId + "/grants", "POST", { userId: member, mode: "view" })).ok).toBe(true);
      const viewer = await connect(sessionId);
      const ended = once(viewer.ws, "close");
      for (const client of ws.clients) client.terminate();
      await ended;
      expect((await fetch(viewer.url, { headers: { cookie: viewer.cookie } })).ok).toBe(false);
    } finally {
      delete process.env.FAKE_AAD_LOG;
      for (const client of ws.clients) client.terminate();
      await revokeToolToken(prep.token);
      ws.close();
      cdp.close();
    }
  });

  it.each(["expiry", "disable", "close"])("disconnects a silent viewer on %s", async reason => {
    await cap("view");
    const id = await open(), path = "/sessions/" + id;
    const grant = await (await api(path + "/grants", "POST", { userId: member, mode: "view" })).json();
    const view = await connect(id);
    const ended = once(view.ws, "close");
    if (reason === "expiry") await api(path + "/grants/" + grant.id, "PATCH", { hours: 0.00005 });
    if (reason === "disable") await updateUser(app, member, { disabled: true });
    if (reason === "close") await api(path, "DELETE");
    const [code, closeReason] = await ended;
    if (reason !== "disable") {
      const expected = reason === "close" ? "closed" : "expired";
      expect([code, closeReason.toString()]).toEqual([1008, expected]);
      const sessions = (await (await api("", "GET", undefined, token)).json()).sessions;
      expect(sessions).toContainEqual(expect.objectContaining({ id, grantId: grant.id, ended: expected }));
    }
    expect((await fetch(view.url, { headers: { cookie: view.cookie } })).ok).toBe(false);
    if (reason === "disable") await updateUser(app, member, { disabled: false });
    if (reason === "close") {
      const rows = await all<{detail: string}>(app.db, "select detail from audit_events where target=? and action='remote.revoke'", id);
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0].detail)).toMatchObject({ sessionId: id, userId: member, mode: "view", reason: "session-ended" });
    }
  });

  it("delivers expiry on SSE only to the grantee even without a viewer and retains the reason for ten minutes", async () => {
    await createUser(app, { id: "unrelated", name: "其他成员" });
    const unrelated = await createApiToken(app, "unrelated");
    const controller = new AbortController();
    const streams = await Promise.all([token, unrelated, "test-owner"].map(async as => {
      const res = await fetch(app.baseUrl + "/api/events", { headers: { authorization: "Bearer " + as }, signal: controller.signal });
      return res.body!.pipeThrough(new TextDecoderStream()).getReader();
    }));
    try {
      const id = await open();
      await cap("view");
      const path = "/sessions/" + id + "/grants";
      const grant = await (await api(path, "POST", { userId: member, mode: "view", hours: 0.00005 })).json();
      const events: string[] = [];
      while (!events.join("").includes(grant.id)) events.push((await streams[0].read()).value!);
      expect(events.join("")).toContain('"ended":"expired"');
      // A public change marks the end of the segment on every other connection.
      await app.emit({ type: "changed", entity: "rule", id: "after-expiry" });
      for (const stream of streams.slice(1)) {
        let body = "";
        while (!body.includes("after-expiry")) body += (await stream.read()).value;
        expect(body).not.toContain(grant.id);
      }
      const memberSessions = async () => (await (await api("", "GET", undefined, token)).json()).sessions;
      const setAge = (ms: number) => run(app.db, "update remote_grants set revoked_at=? where id=?", new Date(Date.now()-ms).toISOString(), grant.id);
      await setAge(599_000);
      expect(await memberSessions()).toContainEqual(expect.objectContaining({ id, ended: "expired" }));
      await setAge(600_000);
      expect(await memberSessions()).not.toContainEqual(expect.objectContaining({ id }));
    } finally {
      controller.abort();
    }
  });
});
