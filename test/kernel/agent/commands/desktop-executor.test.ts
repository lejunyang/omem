import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { catalogProfile } from "../../../../src/kernel/agent/backends/catalog.ts";
import { accountFor, accountHome, ensureAccountHome, localAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { credentialHold, registerCredential, setCredentialSharing, startCredentialLogin } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { launchRun } from "../../../../src/kernel/agent/egress/egress-run.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { credentialWaits } from "../../../../src/kernel/agent/credentials/credential-wait.ts";
import { myCredentials } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { decideBrowserLogin } from "../../../../src/kernel/agent/credentials/browser/requests.ts";
import { getSession, closeSession } from "../../../../src/adapters/remote/sessions.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/runner.ts";
import { accountOf, egressSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { run } from "../../../../src/core/db.ts";
import { borrowProfile, lendsFor } from "../../../../src/adapters/remote/lending.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { testApp } from "../../../helpers.ts";

it("成员的运行只在沙箱里拿到浏览器：没进沙箱的不给浏览器和桌面，也不给守卫地址", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  const member = (await createUser(app, { id: "member-c", name: "小林" })).id;
  await ensureAccountHome(app, member);
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const prepare = (p: typeof profile, userId = member) => prepareRun(app, { actor: { role: "assistant" }, spaceId: personalSpaceId(userId), runId: null, userId, profile: p });
  const plain = await prepare(profile);
  const withAccount = { ...profile, ownAccount: await localAccount(app, member, profile.id) };
  const boxed = await prepare(withAccount);
  const own = await prepare(profile, "owner");
  try {
    // Outside a sandbox a member's run is omem's own system user here: Chrome could open anyone's profile.
    expect(plain.mcp.env).not.toHaveProperty("OMEM_BROWSER_PROFILES");
    expect(plain.mcp.env).not.toHaveProperty("OMEM_BROWSER_PROXY");
    expect(plain.mcp.env?.OMEM_DESKTOP_TOOLS).toBe("off");
    expect(plain.system).toContain("这一轮没进沙箱，omem 不给浏览器和桌面");
    // Nothing to mount a lent profile in: no borrowing either.
    expect(plain.system).not.toContain("borrow_browser_profile");
    expect(boxed.system).toContain("先调 omem 工具 borrow_browser_profile 请资料的主人批准");
    // In his own sandbox the browser opens in the executor, which mounts his profiles alone.
    expect(boxed.mcp.env?.OMEM_BROWSER_PROFILES).toBe(join(accountHome(app, member), ".omem", "remote", "profiles"));
    expect(boxed.mcp.env).not.toHaveProperty("OMEM_BROWSER_PROXY");
    expect(boxed.mcp.env).not.toHaveProperty("OMEM_DESKTOP_TOOLS");
    expect(boxed.system).not.toContain("omem 不给浏览器和桌面");
    // The owner's own run on this host keeps his browser.
    expect(own.mcp.env?.OMEM_BROWSER_PROFILES).toBeTruthy();
    expect(own.mcp.env).not.toHaveProperty("OMEM_DESKTOP_TOOLS");
  } finally {
    await revokeToolToken(plain.token); await revokeToolToken(boxed.token); await revokeToolToken(own.token);
    app.db.close(); rmSync(app.home, { recursive: true, force: true });
  }
});

const support = egressSupport();
it.skipIf(!support.ok)("沙箱经执行器运行 aad，共享本轮辅助进程，Agent 无法连接其监听端口 " + (support.reason ?? ""), async () => {
  const app = await testApp(), root = mkdtempSync(join(tmpdir(), "desktop-fixture-"));
  const cwd = join(root, "work"), home = join(root, "home"), bin = join(root, "bin");
  for (const p of [cwd, bin, join(home, ".config", "google-chrome")]) mkdirSync(p, { recursive: true });
  writeFileSync(join(home, ".config", "google-chrome", "fixture"), "private");
  const profiles = join(app.home, "remote", "profiles");
  mkdirSync(profiles, { recursive: true }); writeFileSync(join(profiles, "fixture"), "managed");
  const display = createServer();
  display.listen(join(root, "wayland")); await once(display, "listening");
  const script = join(import.meta.dirname, "../../../../skills/library/desktop-control/scripts/browser.mjs");
  cpSync(script, join(cwd, "browser.mjs"));
  cpSync(dirname(createRequire(import.meta.url).resolve("ws/package.json")), join(cwd, "node_modules/ws"), { recursive: true });
  writeFileSync(join(cwd, "cdp.cjs"), `
const { createServer } = require("node:http"), { WebSocketServer } = require("ws");
const fs = require("node:fs"), path = require("node:path");
const profile = path.join(process.env.OMEM_BROWSER_PROFILES, "demo");
fs.mkdirSync(profile, {recursive:true});
const http = createServer((req,res)=>res.end(JSON.stringify(req.url === "/json/version" ? {} : [{id:"PAGE",type:"page"}])));
new WebSocketServer({server:http,path:"/devtools/page/PAGE"}).on("connection", ws => ws.on("message", data => {
  const m=JSON.parse(data); ws.send(JSON.stringify({id:m.id,result:{arguments:["--user-data-dir="+profile]}}));
}));
http.listen(0,"127.0.0.1",()=>fs.writeFileSync(path.join(profile,"DevToolsActivePort"),String(http.address().port)));
`);
  const executable = join(bin, "aad");
  writeFileSync(executable, `#!/usr/bin/env node
const fs=require("node:fs"), net=require("node:net"), cp=require("node:child_process");
(async () => {
  if(process.argv[2]==="cdp") {
    cp.spawn(process.execPath, ["cdp.cjs"], {detached:true,stdio:"ignore"}).unref(); return;
  }
  if(process.argv[2]==="assist") {
    const server=require("node:http").createServer((req,res)=>res.end("private viewer"));
    server.listen(0,"127.0.0.1",()=>console.log(JSON.stringify({websocket:"ws://127.0.0.1:"+server.address().port,token:"fake-viewer"}))); return;
  }
  if(process.argv[2]==="--version") return console.log("fixture");
  if(!fs.statSync(process.env.WAYLAND_DISPLAY).isSocket() || fs.existsSync(process.env.HOME+"/.config/google-chrome/fixture")) throw Error("mount");
  if(fs.readFileSync(process.env.OMEM_BROWSER_PROFILES+"/fixture","utf8")!=="managed") throw Error("profile");
  const r=await fetch(process.env.OMEM_URL+"/api/operation-gate/http",{headers:{authorization:"Bearer "+process.env.OMEM_TOKEN}});
  if(!r.ok || (await r.json()).watch[0]?.host!=="fixture.test") throw Error("gate");
  if(process.argv[2]==="start"){
    const child=cp.spawn(process.execPath,["-e", "const n=require('node:net').createServer(s=>s.end('alive')); n.listen(0,'127.0.0.1',()=>require('node:fs').writeFileSync('port',String(n.address().port)))"],{stdio:"ignore",detached:true});
    child.unref();
  } else { net.connect(+fs.readFileSync("port"),"127.0.0.1").pipe(process.stdout); }
})().catch(e=>{console.error(e);process.exitCode=1});
`, { mode: 0o755 });
  vi.stubEnv("HOME", home); vi.stubEnv("DISPLAY", ""); vi.stubEnv("XDG_RUNTIME_DIR", root); vi.stubEnv("WAYLAND_DISPLAY", "wayland");
  vi.stubEnv("OMEM_TOOL_AAD", executable); vi.stubEnv("OMEM_DESKTOP_TOOLS", "");
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const profile = catalogProfile({ id: "fixture", name: "fixture", command: "/bin/sh" });
  app.config.agents.ownSandbox.mode = "require";
  app.config.security.operationRules = [{ id: "browser", enabled: true, revision: 1, action: "deny", match: { kind: "http", source: "browser", host: "fixture.test" } }];
  const job = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "沙箱浏览器" });
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: "personal", runId: job.id, profile, cwd });
  async function invoke(script: string) {
    const child = await launchRun(profile, { app, mcp: prep.mcp, ownSandbox: prep.isolation.box }, (_, ownSandbox) =>
      launch("/bin/sh", ["-ec", script], { cwd, ownSandbox, env: prep.mcp.env }));
    let out = "", err = "";
    child.stdout.on("data", b => out += b); child.stderr.on("data", b => err += b);
    child.stdin.end();
    return { code: (await once(child, "close"))[0], out, err };
  }
  try {
    const result = await invoke('aad start; for i in $(seq 100); do test ! -s port || break; sleep .02; done; aad check');
    expect(result.code, result.err).toBe(0); expect(result.out).toBe("alive");
    const direct = await invoke(`node -e 'const s=require("node:net").connect(+require("node:fs").readFileSync("port"),"127.0.0.1");s.on("connect",()=>process.exit(1));s.on("error",()=>process.exit(0))'`);
    expect(direct.code, direct.err).toBe(0);
    const register = await invoke('test ! -e "$OMEM_BROWSER_PROFILES/fixture"; aad cdp; for i in $(seq 100); do node browser.mjs list | grep -q demo && break; sleep .02; done; node browser.mjs register demo --page-id PAGE');
    expect(register.code, register.err).toBe(0);
    const { sessionId } = JSON.parse(register.out);
    const viewer = getSession(sessionId);
    expect(viewer.origin?.runId).toBe(job.id);
    expect(viewer.assist.socketPath).toBeTruthy();
    const response = await fetch(app.baseUrl + "/remote/" + sessionId + "/?token=fake-viewer");
    expect(await response.text()).toBe("private viewer");
    await closeSession(app, sessionId);
    vi.stubEnv("OMEM_DESKTOP_TOOLS", "off");
    expect((await invoke("aad check")).code).toBe(126);
  } finally {
    await revokeToolToken(prep.token); await server.close(); display.close(); vi.unstubAllEnvs(); app.db.close();
    rmSync(root, { recursive: true, force: true }); rmSync(app.home, { recursive: true, force: true });
  }
}, 30000);

it.skipIf(!support.ok)("成员借用 AI 账号时，aad 只挂载发起人的资料并以发起人身份回调", async () => {
  const app = await testApp(), root = mkdtempSync(join(tmpdir(), "desktop-loan-"));
  const cwd = join(root, "work"), executable = join(root, "aad");
  mkdirSync(cwd);
  const borrower = "member-a", lender = "member-b";
  const profileDir = (id: string) => join(accountHome(app, id), ".omem", "remote", "profiles");
  for (const id of [borrower, lender]) {
    await createUser(app, { id, name: id });
    mkdirSync(profileDir(id), { recursive: true });
    writeFileSync(join(profileDir(id), "marker"), id);
  }
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
(async () => {
  const marker = path.join(process.env.OMEM_BROWSER_PROFILES, "marker");
  const before = fs.readFileSync(marker, "utf8");
  const seesLender = fs.existsSync(process.argv[2]);
  fs.writeFileSync(marker, "updated");
  const res = await fetch(process.env.OMEM_URL + "/api/operation-gate/http", {
    headers: { authorization: "Bearer " + process.env.OMEM_TOKEN }
  });
  console.log(JSON.stringify({ before, seesLender, watch: (await res.json()).watch }));
})().catch(e => { console.error(e); process.exitCode = 1; });
`, { mode: 0o755 });
  vi.stubEnv("OMEM_TOOL_AAD", executable); vi.stubEnv("OMEM_DESKTOP_TOOLS", "");
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const unregister = await registerCredential("fixture", { id: "ai", name: "示例登录", provides: { backends: ["traex"] },
    login: async ctx => ({ user: ctx.userId }) }, undefined, app);
  const origin = "https://login.example.test";
  const noLogin = vi.fn(async () => { throw new Error("未获授权"); });
  const drop = await registerCredential("fixture", { id: "web", name: "示例网页登录", login: noLogin,
    provides: { browser: { origin, session: noLogin } } }, undefined, app);
  let token: string | undefined;
  try {
    await setCredentialSharing(app, "owner", "fixture:ai", { scope: "self" });
    await startCredentialLogin(app, lender, "fixture:ai");
    await expect.poll(async () => (await credentialHold(app, lender, "fixture:ai")).state).toBe("logged-in");
    await setCredentialSharing(app, lender, "fixture:ai", { scope: "members", members: [borrower] });
    const profile = await accountFor(app, borrower, catalogProfile({ id: "traex", name: "fixture", command: "/bin/sh" }));
    expect(accountOf(profile)).toMatchObject({ userId: lender, borrowed: expect.anything() });
    app.config.security.operationRules = [{ id: "borrower", enabled: true, revision: 1, action: "deny", scope: { members: [borrower] },
      match: { kind: "http", source: "browser", host: "borrower.test" } }];
    const spaceId = personalSpaceId(borrower);
    const conversationId = (await createThread(app, { userId: borrower, spaceId, channel: "web" })).id;
    const job = await createRun(app, { kind: "agent", taken: true, spaceId, title: "借用账号的浏览器", userId: borrower, input: { conversationId } });
    const prep = await prepareRun(app, { actor: { role: "assistant" }, spaceId, runId: job.id, profile, cwd });
    token = prep.token;
    expect(prep.mcp.env?.OMEM_BROWSER_PROFILES).toBe(profileDir(borrower));
    const lenderMarker = join(profileDir(lender), "marker");
    const child = await launchRun(profile, { app, mcp: prep.mcp }, account =>
      launch("/bin/sh", ["-ec", 'aad omem-browser list; aad omem-browser open @fixture:web --url https://shop.example.test; exec aad "$1"', "sh", lenderMarker],
        { cwd, sandbox: account, workspace: prep.workspace, env: prep.mcp.env }));
    let out = "", err = "";
    child.stdout.on("data", b => out += b); child.stderr.on("data", b => err += b);
    child.stdin.end();
    expect((await once(child, "close"))[0], err).toBe(0);
    const [profiles, pending, ordinary] = out.trim().split("\n").map(line => JSON.parse(line));
    expect(profiles).toContainEqual(expect.objectContaining({ profile: "@fixture:web", enabled: false }));
    expect(pending).toMatchObject({ profile: "@fixture:web", pending: true });
    expect(err).not.toContain("report_command_trouble");
    expect(ordinary).toEqual({ before: borrower, seesLender: false, watch: [{ host: "borrower.test", methods: null }] });
    const browser = async (id: string) => (await myCredentials(app, id)).credentials.find(c => c.kind === "fixture:web")!.browser!;
    expect((await browser(lender)).request).toBeUndefined();
    const request = (await browser(borrower)).request!;
    expect(request.target).toBe("shop.example.test");
    expect(await credentialWaits(app, borrower, "browser/fixture:web")).toMatchObject([{ conversationId }]);
    await decideBrowserLogin(app, borrower, "fixture:web", { action: "deny", origin, requestId: request.id });
    expect(noLogin).not.toHaveBeenCalled();
    expect(readFileSync(join(profileDir(borrower), "marker"), "utf8")).toBe("updated");
    expect(readFileSync(lenderMarker, "utf8")).toBe(lender);
    // A page on this machine: refused before a browser starts, saying for whom and that no setting lifts it.
    const opening = await launchRun(profile, { app, mcp: prep.mcp }, account =>
      launch("/bin/sh", ["-ec", "exec aad omem-browser open demo --url http://127.0.0.1:9/"], { cwd, sandbox: account, workspace: prep.workspace, env: prep.mcp.env }));
    let refusal = "";
    opening.stderr.on("data", b => refusal += b);
    opening.stdin.end();
    expect((await once(opening, "close"))[0], refusal).toBe(126);
    expect(refusal).toContain("[omem] 这一轮是替member-a运行的：浏览器不能访问运行 omem 的这台机器上的地址（127.0.0.1）");
  } finally {
    if (token) await revokeToolToken(token);
    await server.close(); drop(); unregister(); vi.unstubAllEnvs(); app.db.close();
    rmSync(root, { recursive: true, force: true }); rmSync(app.home, { recursive: true, force: true });
  }
}, 30000);

it.skipIf(!support.ok)("成员借另一位成员的浏览器资料：执行器里只看得到借来的那一份，可写，运行结束后收回", async () => {
  const app = await testApp(), root = mkdtempSync(join(tmpdir(), "desktop-lend-"));
  const cwd = join(root, "work"), executable = join(root, "aad");
  mkdirSync(cwd);
  const borrower = "member-a", lender = "member-b";
  const profilesOf = (id: string) => join(accountHome(app, id), ".omem", "remote", "profiles");
  for (const [id, name] of [[borrower, "小王"], [lender, "小林"]]) { await createUser(app, { id, name }); await ensureAccountHome(app, id); }
  for (const name of ["work", "other"]) { mkdirSync(join(profilesOf(lender), name), { recursive: true }); writeFileSync(join(profilesOf(lender), name, "marker"), name); }
  mkdirSync(profilesOf(borrower), { recursive: true });
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");
const lent = process.env.OMEM_BROWSER_LENT_ROOT;
const names = lent && fs.existsSync(lent) ? fs.readdirSync(lent) : null;
const alias = names && names[0];
if (process.argv[2] === "cdp") {
  // A browser on the lent profile: its DevTools port in the profile, its identity in /json/version.
  const dir = path.join(lent, alias);
  cp.spawn(process.execPath, ["-e", \`const s=require("node:http").createServer((q,r)=>r.end(JSON.stringify({webSocketDebuggerUrl:"ws://127.0.0.1:"+s.address().port+"/devtools/browser/LENT-UUID"})));
s.listen(0,"127.0.0.1",()=>require("node:fs").writeFileSync(\${JSON.stringify(dir)}+"/DevToolsActivePort",s.address().port+"\\\\n/devtools/browser/LENT-UUID"))\`], { detached: true, stdio: "ignore" }).unref();
  return;
}
if (process.argv[2] === "gate") return (async () => {
  const ask = (session, url) => fetch(process.env.OMEM_URL + "/api/operation-gate/http", { method: "POST",
    headers: { authorization: "Bearer " + process.env.OMEM_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ method: "POST", url, session }) }).then(r => r.json()).then(d => d.decision);
  console.log(JSON.stringify({ lent: await ask("LENT-UUID", "https://pay.example.com/transfer"), own: await ask("OWN-UUID", "https://pay.example.com/transfer"),
    lentOther: await ask("LENT-UUID", "https://release.example.com/api/publish") }));
})();
if (alias) fs.writeFileSync(path.join(lent, alias, "from-run"), "written");
console.log(JSON.stringify({ names, marker: alias ? fs.readFileSync(path.join(lent, alias, "marker"), "utf8") : null,
  seesOther: fs.existsSync(process.argv[2]), seesLenderRoot: fs.existsSync(process.argv[3]) }));
`, { mode: 0o755 });
  vi.stubEnv("OMEM_TOOL_AAD", executable); vi.stubEnv("OMEM_DESKTOP_TOOLS", "");
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const base = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const profile = { ...base, ownAccount: await localAccount(app, borrower, base.id) };
  const spaceId = personalSpaceId(borrower);
  const job = await createRun(app, { kind: "agent", spaceId, title: "看项目 A 的发布单", userId: borrower });
  await run(app.db, "update runs set status = 'running' where id = ?", job.id);
  const prep = await prepareRun(app, { actor: { role: "assistant" }, spaceId, runId: job.id, userId: borrower, profile, cwd });
  const aad = async (args: string) => {
    const child = await launchRun(profile, { app, mcp: prep.mcp }, account =>
      launch("/bin/sh", ["-ec", `exec aad ${args}`], { cwd, sandbox: account, workspace: prep.workspace, env: prep.mcp.env }));
    let out = "", err = "";
    child.stdout.on("data", b => out += b); child.stderr.on("data", b => err += b);
    child.stdin.end();
    const code = (await once(child, "close"))[0];
    return { code, out, err };
  };
  try {
    expect(prep.system).toContain("borrow_browser_profile");
    const ctx = (await toolContextForToken(app, prep.token))!;
    const borrowing = borrowProfile(ctx, { owner: "小林", profile: "work", reason: "看发布单", sites: ["release.example.com"] });
    await expect.poll(async () => (await listAsks(app, { status: "pending" })).filter(a => a.handler === "browser-lend")).toHaveLength(1);
    const ask = (await listAsks(app, { status: "pending" })).find(a => a.handler === "browser-lend")!;
    await answerAsk(app, ask.id, { choice: 3, by: lender });
    const told = await borrowing;
    const alias = /aad omem-browser open (借-\S+)/.exec(told)?.[1];
    expect(alias, told).toBeTruthy();
    const other = join(profilesOf(lender), "other"), lenderRoot = profilesOf(lender);
    const first = await aad(`x "${other}" "${lenderRoot}"`);
    expect(first.code, first.err).toBe(0);
    expect(JSON.parse(first.out)).toEqual({ names: [alias], marker: "work", seesOther: false, seesLenderRoot: false });
    // Chrome writes its logins: the lent directory is the owner's own, nothing is copied or linked on this machine.
    expect(readFileSync(join(profilesOf(lender), "work", "from-run"), "utf8")).toBe("written");
    expect(readdirSync(profilesOf(borrower))).toEqual([]);
    // Requests are told apart by the browser that sends them: the lent one is judged by its owner's rules.
    app.config.security.operationRules = [{ id: "theirs", enabled: true, revision: 1, action: "deny", scope: { members: [lender] },
      match: { kind: "http", source: "browser", host: "pay.example.com" } }];
    expect((await aad("cdp")).code).toBe(0);
    await expect.poll(() => existsSync(join(profilesOf(lender), "work", "DevToolsActivePort"))).toBe(true);
    const gate = await aad("gate");
    expect(gate.code, gate.err).toBe(0);
    expect(JSON.parse(gate.out)).toEqual({ lent: "deny", own: "allow", lentOther: "allow" });
    const listed = await aad("omem-browser list");
    expect(listed.code, listed.err).toBe(0);
    expect(JSON.parse(listed.out)).toContainEqual({ profile: alias, port: expect.any(Number), lent: true });
    // The run ends: the lend goes, and the next executor of this token mounts nothing of the owner's.
    await run(app.db, "update runs set status = 'done' where id = ?", job.id);
    await app.emit({ type: "run", runId: job.id, status: "done" });
    await expect.poll(() => lendsFor(ctx)).toEqual([]);
    await run(app.db, "update runs set status = 'running' where id = ?", job.id);
    const after = await aad(`x "${other}" "${lenderRoot}"`);
    expect(after.code, after.err).toBe(0);
    expect(JSON.parse(after.out)).toMatchObject({ names: null, marker: null });
    const reopen = await aad(`omem-browser open ${alias}`);
    expect(reopen.code).toBe(126);
    expect(reopen.err).toContain("借用只在批准的那次运行里有效");
  } finally {
    await revokeToolToken(prep.token); await server.close(); vi.unstubAllEnvs(); app.db.close();
    rmSync(root, { recursive: true, force: true }); rmSync(app.home, { recursive: true, force: true });
  }
}, 30000);
