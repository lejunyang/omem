import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { agentProfileSchema, ownSandboxSchema } from "../../../../src/core/config.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { addGrant, listGrants } from "../../../../src/kernel/agent/sandbox/sandbox-grants.ts";
import { launchRun } from "../../../../src/kernel/agent/egress/egress-run.ts";
import { hostAccount } from "../../../../src/kernel/identity/space-jobs.ts";
import { ownRun, sandboxStatus } from "../../../../src/kernel/agent/run/own-run.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { runAccess, shortPath } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { sandboxSupport, setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { prepareRun, sandboxKind } from "../../../../src/kernel/agent/run/runner.ts";
import { sandboxPlan, withSandboxPlan } from "../../../../src/kernel/agent/run/prepare.ts";
import { revokeToolToken } from "../../../../src/agents/tools.ts";
import { run, stmt } from "../../../../src/core/db.ts";
import { createUser, createApiToken } from "../../../../src/core/users.ts";
import { setRoleFullAccess } from "../../../../src/kernel/agent/prompt/builtin-roles.ts";
import { agentSpecSchema, saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { withPinnedBinds } from "../../../../src/kernel/agent/sandbox/bwrap-spawn.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { pgMode, testApp } from "../../../helpers.ts";
import { postgresPlan } from "../../../db-backends.ts";
import { keyedHome, useKeyHome, withKeyedUser } from "../../../../src/kernel/agent/ai/ai-keys.ts";

afterEach(() => { vi.unstubAllEnvs(); setSandboxSupportForTests(undefined); });

it("仅在本机本人运行按模式处理沙箱不可用", async () => {
  const app = await testApp();
  const profile = agentProfileSchema.parse({ id: "demo", transport: "acp", command: "fixture" });
  setSandboxSupportForTests({ ok: false, reason: "不可用" });
  try {
    app.config.agents.ownSandbox.mode = "prefer";
    const unavailable = await ownRun(app, profile, app.home, true);
    expect(unavailable.note).toContain("不可用");
    expect(sandboxPlan("ask", profile, "local", unavailable, true)).toEqual({
      kind: "ask", backend: "acp", scope: "host", readOnly: true, reason: "unavailable", degraded: true,
    });
    app.config.agents.ownSandbox.mode = "require";
    await expect(() => ownRun(app, profile, app.home, true)).rejects.toThrow("不可用");
    expect((await ownRun(app, { ...profile, peer: { id: "device", agent: "demo" } }, app.home, true)).box).toBeUndefined();
    const member = { ...profile, ownAccount: { userId: "member" } };
    expect((await ownRun(app, member, app.home, true)).box).toBeUndefined();
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("一次尝试只给首条状态或会话事件附加沙箱计划，不带会话标识、档案、模型、路径和自定义文本", () => {
  const profile = agentProfileSchema.parse({ id: "example", transport: "acp", command: "sample", model: "sample-model" });
  const member = { ...profile, ownAccount: { userId: "sample" } };
  const plan = sandboxPlan("free text", member, "local", {}, false);
  expect(plan).toEqual({ kind: "unknown", scope: "account", backend: "acp", readOnly: false });
  const remote = sandboxPlan("ask", { ...profile, peer: { id: "other", agent: "demo" } }, "local", {}, true);
  expect(remote).toEqual({ kind: "ask", scope: "remote", backend: "acp", readOnly: true });
  const emit = vi.fn(), attempt = withSandboxPlan({ sandboxPlan: plan }, emit);
  const tool = { type: "tool" as const, id: "1", title: "tool" }, status = { type: "status" as const, text: "ready" };
  const session = { type: "session" as const, sessionId: "private-session", resumed: false };
  attempt(tool);
  attempt(status);
  attempt(session);
  attempt(status);
  const next = withSandboxPlan({ sandboxPlan: remote }, emit);
  next(session);
  next({ ...session, resumed: true });
  next(status);
  expect(session).not.toHaveProperty("sandboxPlan");
  expect(emit.mock.calls).toEqual([[tool], [{ ...status, sandboxPlan: plan }], [session], [status],
    [{ ...session, sandboxPlan: remote }], [{ ...session, resumed: true }], [status]]);
});

it("沙箱状态只给本人主目录与完全访问授权清单，规则查询走索引", async () => {
  const app=await testApp();
  const home=mkdtempSync(join(tmpdir(),"sandbox-status-"));
  vi.stubEnv("HOME",home);
  setRoleFullAccess(app,"assistant",true);
  saveAgentSpec(app,{name:"inspect",description:"核对",prompt:"核对",fullAccess:true},"user");
  await run(app.db, `insert into rules(id,name,description,trigger,actions,created_by,created_at,updated_at)
    values('grant','完全访问规则','','{}',?,'user','0','0'),('plain','普通规则','','{}','[]','user','0','0')`,
    JSON.stringify([{type:"agent",spec:"assistant",fullAccess:true}],null,2));
  const plans: string[]=[];
  const prepare=app.db.prepare.bind(app.db);
  vi.spyOn(app.db,"prepare").mockImplementation(sql => {
    // PostgreSQL: the statement itself; its plan is checked below, outside this spy.
    if(sql.includes("rules_full_access")) plans.push(...(pgMode ? [sql] : prepare("explain query plan " + sql).all().map(r=>String(r.detail))));
    return prepare(sql);
  });
  const server=await startServer(app,{port:0,quiet:true});
  try {
    const status=(await server.inject("/api/security/sandbox")).json();
    expect(status.home).toBe(realpathSync(homedir()));
    expect(status.fullAccessGrants.roles).toContainEqual({id:"assistant",name:expect.any(String)});
    expect(status.fullAccessGrants.profiles).toEqual([{id:"inspect",name:"inspect"}]);
    expect(status.fullAccessGrants.rules).toEqual([{id:"grant",name:"完全访问规则"}]);
    expect(plans.some(p=>p.includes("rules_full_access"))).toBe(true);
    if (pgMode) {
      vi.mocked(app.db.prepare).mockRestore();
      // The partial index's predicate is the whole filter: it is walked, the table is not.
      const pg = (await postgresPlan(app.db, plans[0], [], ["rules_full_access"]))!;
      expect(pg).toContain("rules_full_access"); expect(pg).not.toMatch(/Seq Scan on rules\b/);
    }
    await createUser(app,{id:"viewer",name:"查看成员",role:"admin"});
    const headers = { authorization: `Bearer ${await createApiToken(app, "viewer")}` };
    expect((await server.inject({ url: "/api/security/sandbox", headers })).statusCode).toBe(403);
    const url = "/api/security/sandbox/layers/owner";
    expect((await server.inject({ method: "DELETE", url, headers })).statusCode).toBe(403);
    expect((await server.inject({ method: "DELETE", url })).statusCode).toBe(200);
  } finally {await server.close();app.db.close();rmSync(app.home,{recursive:true,force:true});rmSync(home,{recursive:true,force:true});}
});

it.skipIf(process.platform === "win32")("opens a keyed Codex's config directory in the data directory, a member's own", async () => {
  const app = await testApp();
  const home = realpathSync(mkdtempSync(join(tmpdir(), "keyed-state-")));
  vi.stubEnv("HOME", home);
  app.config.agents.ownSandbox.mode = "require";
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  useKeyHome(app.home);
  const profile = agentProfileSchema.parse({ id: "codex@ark", source: "codex", transport: "acp", command: "/bin/true", keyRef: "ark", keyVars: ["OPENAI_API_KEY"], keyModels: ["ep-1"] });
  try {
    const owner = keyedHome(profile)!.dir;
    expect((await ownRun(app, profile, join(app.home, "workspaces", "fixture"), true)).box!.plan.rw).toContain(realpathSync(owner));
    const member = withKeyedUser(profile, "member", "owner");
    const rw = (await ownRun(app, member, join(app.home, "workspaces", "fixture"), true, null, { userId: "member" })).box!.plan.rw;
    expect(rw).toContain(realpathSync(keyedHome(member)!.dir));
    expect(rw).not.toContain(realpathSync(owner));
  } finally {
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  }
});

// A successful sandbox settings example requires POSIX mount paths.
it.skipIf(process.platform === "win32")("validates and returns the externally edited backend on a sandbox PUT", async () => {
  const app = await testApp();
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const path = join(app.home, "config.json");
  const url = app.baseUrl + "/api/security/sandbox";
  const patch = { mode: "require", writable: [], hidden: [], includeKinds: ["archive"], excludeKinds: ["ask"], fullAccess: "per-role" };
  const put = () => fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) });
  const audits = stmt(app.db, "select detail from audit_events where action = 'sandbox.settings'");
  const before = structuredClone(app.config.agents);
  const editBackend = (state: string) => {
    const profile = { id: "codex", transport: "acp", command: "fixture", env: { CODEX_HOME: state } };
    const text = JSON.stringify({ agents: { profiles: [profile], fullAccess: "sandboxed" } });
    writeFileSync(path, text);
    return text;
  };
  const valid = realpathSync(mkdtempSync(join(tmpdir(), "external-state-")));
  try {
    const file = join(valid, "ordinary-file");
    writeFileSync(file, "keep");
    for (const invalid of [join(app.home, "secrets"), file]) {
      const edited = editBackend(invalid);
      const rejected = await put();
      expect(rejected.status).toBe(400);
      expect(await rejected.text()).toContain(invalid);
      expect(readFileSync(path, "utf8")).toBe(edited);
      expect(app.config.agents).toEqual(before);
      expect(await audits.all()).toHaveLength(0);
    }
    expect(readFileSync(file, "utf8")).toBe("keep");

    editBackend(valid);
    const saved = await put();
    expect(saved.status).toBe(200);
    const status = await saved.json();
    const effective = { ...patch, fullAccess: "sandboxed" };
    expect(status.runKinds).toEqual(expect.arrayContaining(["pair-second", "flow-stage", "triage"]));
    expect(new Set(status.runKinds).size).toBe(status.runKinds.length);
    expect(ownSandboxSchema.safeParse({ includeKinds: status.runKinds, excludeKinds: status.runKinds }).success).toBe(true);
    expect(ownSandboxSchema.safeParse({ includeKinds: Array.from({ length: 257 }, (_, i) => "type-" + i) }).success).toBe(false);
    expect(status).toMatchObject({ ...effective, defaults: { exampleBackend: "codex", writable: expect.arrayContaining([valid]) } });
    expect(await (await fetch(url)).json()).toEqual(status);
    const agents = { profiles: [{ id: "codex", env: { CODEX_HOME: valid } }], ownSandbox: { mode: "require" }, fullAccess: "sandboxed" };
    expect(app.config.agents).toMatchObject(agents);
    expect(JSON.parse(readFileSync(path, "utf8")).agents).toMatchObject(agents);
    expect((await audits.all()).map(row => JSON.parse(String(row.detail)))).toEqual([effective]);
  } finally {
    await server.close(); app.db.close();
    rmSync(app.home, { recursive: true, force: true }); rmSync(valid, { recursive: true, force: true });
  }
});

// The other half: where paths are not POSIX the sandbox cannot exist, and the settings must still read and save.
it.runIf(process.platform === "win32")("reads and saves the mode on a machine that cannot have the sandbox", async () => {
  const app = await testApp();
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const url = app.baseUrl + "/api/security/sandbox";
  const put = (patch: Record<string, unknown>) => fetch(url, { method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "prefer", writable: [], hidden: [], fullAccess: "sandboxed", ...patch }) });
  try {
    const read = await fetch(url);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ mode: "off", support: { ok: false }, defaults: { writable: [] } });
    const saved = await put({});
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ mode: "prefer", fullAccess: "sandboxed" });
    const refused = await put({ writable: ["C:/work/tools"] });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("只在 Linux 上有");
    expect(app.config.agents.ownSandbox.writable).toEqual([]);
  } finally {
    await server.close(); app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("checks required state directories and only mounts existing optional state files", async () => {
  const app = await testApp();
  const home = realpathSync(mkdtempSync(join(tmpdir(), "state-types-")));
  vi.stubEnv("HOME", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, ".claude"));
  app.config.agents.ownSandbox.mode = "require";
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const profile = agentProfileSchema.parse({ id: "claude", transport: "acp", command: "/bin/true" });
  const state = join(home, ".claude");
  const optional = join(home, ".claude.json");
  const plan = async () => (await ownRun(app, profile, join(app.home, "workspaces", "fixture"), true)).box!.plan;
  try {
    expect((await plan()).rw).toContain(state);
    expect((await plan()).rw).not.toContain(optional);
    writeFileSync(optional, "{}");
    expect((await plan()).rw).toContain(optional);
    writeFileSync(state, "{}");
    await expect(plan).rejects.toThrow(state);
    rmSync(state);
    rmSync(optional);
    mkdirSync(optional);
    await expect(plan).rejects.toThrow(optional);
  } finally {
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  }
});

it("judges a delegation's review checks and lead as reviews for the sandbox filter, and gives them full access inside", () => {
  expect(sandboxKind({ scene: { kind: "code" } })).toBe("code");
  expect(sandboxKind({ scene: { kind: "code" }, reviewCheck: true })).toBe("review");
  expect(sandboxKind({ runKind: "code", scene: { kind: "code" }, reviewLead: true })).toBe("review");
  expect(sandboxKind({ runKind: "pair-second", scene: { kind: "ask" } })).toBe("pair-second");
  expect(sandboxKind({})).toBeUndefined();
  // In the owner's sandbox a read-only review runs on the backend's full access (no approvals of its own to wait on), still not writable over ACP.
  expect(runAccess("sandboxed", { owner: true, box: { readOnly: true }, allowWrites: false })).toMatchObject({ fullAccess: true, acpWritable: false });
  expect(runAccess("sandboxed", { owner: true, allowWrites: false })).toMatchObject({ fullAccess: false });
});

it.skipIf(process.platform !== "linux")("只让选中的本人运行进沙箱，排除项优先", async () => {
  const app = await testApp();
  const home = mkdtempSync(join(tmpdir(), "sandbox-kinds-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  try {
    const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/true" });
    const box = async (kind?: string | null) => (await ownRun(app, profile, join(home, "work"), false, null, { kind })).box;
    app.config.agents.ownSandbox = { mode: "require", hidden: [], writable: [], includeKinds: ["archive", "ask"], excludeKinds: ["ask"] };
    const own = await box("archive");
    expect(own).toBeDefined();
    expect(sandboxPlan(sandboxKind({ scene: { kind: "code" }, reviewCheck: true }), profile, "local", { box: own }, true))
      .toEqual({ kind: "review", backend: "acp", scope: "own", readOnly: true });
    const excluded = await ownRun(app, profile, join(home, "work"), false, null, { kind: "ask" });
    expect(excluded.box).toBeUndefined();
    expect(sandboxPlan("ask", profile, "local", excluded, false))
      .toEqual({ kind: "ask", backend: "acp", scope: "host", readOnly: false, reason: "excluded" });
    expect(await box("new-kind")).toBeUndefined();
    expect(await box()).toBeUndefined();
    expect(await box(null)).toBeDefined();
    app.config.agents.ownSandbox.includeKinds = [];
    expect(await box("new-kind")).toBeDefined();
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "linux")("reports exactly the writable plan used to launch multiple worktrees", async () => {
  const app = await testApp();
  const home = mkdtempSync(join(tmpdir(), "own-plan-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const root = join(app.home, "workspaces", "fixture");
  const first = join(root, "first"), second = join(root, "second"), hidden = join(root, "hidden"), ro = join(home, "readonly");
  // When the read-only view is unavailable, launch records the fallback on this run.
  const runId = (await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "多工作树挂载" })).id;
  const inbox = join(app.home, "artifacts", "inbox", runId);
  const program = join(home, "program");
  for (const dir of [first, second, hidden, ro, inbox, program]) mkdirSync(dir, { recursive: true });
  app.config.agents.ownSandbox = { mode: "require", hidden: [hidden], writable: [ro] };
  const workspace = { rw: [first, second, hidden], ro: [ro],
    links: [{ path: join(root, "link"), target: first }], pointers: [{ path: join(first, ".git"), source: join(program, "pointer") }] };
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/true" });
  try {
    const { box, note } = await ownRun(app, profile, root, false, runId, { workspace: () => workspace, inbox });
    expect(box!.plan.rw).toEqual(expect.arrayContaining([first, second, inbox]));
    for (const path of [root, hidden, ro]) expect(box!.plan.rw).not.toContain(path);
    expect(box!.plan.links).toEqual(workspace.links);
    expect(box!.plan.pointers).toEqual(workspace.pointers);
    expect(note).toContain("HOME 只读");
    for (const path of box!.plan.rw) expect(note).toContain(shortPath(path, box!.home));
    const child = launch(profile.command, [], { cwd: root, ownSandbox: box, env: { OMEM_ARTIFACTS: inbox } });
    let args = "";
    child.stdout.on("data", chunk => args += chunk);
    expect((await once(child, "close"))[0]).toBe(0);
    for (const path of box!.plan.rw) expect(args).toContain(`--bind ${path} ${path}`);
    expect(args).toContain(`--ro-bind-try ${ro} ${ro}`);
    const review = (await ownRun(app, profile, first, true, runId, { workspace: () => ({ ro: [first, second], rw: [] }) })).box!;
    expect(review.plan.rw).not.toContain(first);
    expect(review.plan.rw).not.toContain(second);
    const snapshot = join(app.runsDir, runId, "snap");
    const check = (await ownRun(app, profile, snapshot, true, runId, { workspace: () => ({ ro: [first, second], rw: [] }) })).box!;
    expect(check.plan.rw).toContain(snapshot);
  } finally {
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  }
});

const support = sandboxSupport();
it.skipIf(process.platform !== "linux")("本人的额外可写目录只供本人普通运行，成员工作区和单独授权仍可写回", async () => {
  const home = realpathSync(mkdtempSync(join("/var/tmp", "sandbox-extra-")));
  vi.stubEnv("HOME", home);
  if (!support.ok) setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = await testApp(join(home, ".omem"));
  try {
    const { userId } = await hostAccount(app);
    const member = await createUser(app, { id: "reader", name: "小林" });
    const spaceId = "personal-reader";
    const runId = (await createRun(app, { userId: member.id, spaceId, kind: "ask", title: "查资料" })).id;
    const [work, extra, user, space, all] = ["work", "extra", "user", "space", "all"].map(dir => join(home, dir));
    for (const path of [work, extra, user, space, all]) mkdirSync(path);
    await addGrant(app, userId, { path: user, access: "rw", home, scopeKind: "user", scopeId: member.id });
    await addGrant(app, userId, { path: space, access: "rw", home, scopeKind: "space", scopeId: spaceId });
    await addGrant(app, userId, { path: all, access: "rw", home, scopeKind: "all" });
    app.config.agents.ownSandbox = { mode: "require", hidden: [], writable: [extra] };
    const profile = agentProfileSchema.parse({ id: "fixture", command: "/bin/sh", transport: "acp" });
    const borrower = (await ownRun(app, profile, work, false, runId, { spaceId })).box!;
    const restricted = (await ownRun(app, profile, work, true, null, { userId, restricted: true })).box!;
    const regular = (await ownRun(app, profile, work, false, null, { userId })).box!;
    if (support.ok) {
      // A HOME layer can accept the write without changing the host file. Check the host after exit.
      for (const [name, box] of [["member", borrower], ["restricted", restricted], ["regular", regular]] as const) {
        const child = launch(profile.command, ["-ec", 'for dir in extra work user space all; do (echo test > "$HOME/$dir/$1") 2>/dev/null || :; done', "sh", name],
          { cwd: work, ownSandbox: box });
        expect((await once(child, "close"))[0]).toBe(0);
      }
      const writes = (path: string) => ["member", "restricted", "regular"].filter(name => existsSync(join(path, name)));
      expect(writes(extra)).toEqual(["regular"]);
      expect(writes(work)).toEqual(["member", "regular"]);
      expect(writes(user)).toEqual(["member"]);
      expect(writes(space)).toEqual(["member"]);
      expect(writes(all)).toEqual(["member", "regular"]);
    }
    expect(regular.plan.rw).toContain(extra);
    expect(borrower.plan.rw).toEqual(expect.arrayContaining([work, user, space, all]));
    for (const box of [borrower, restricted]) expect(box.plan.rw).not.toContain(extra);
    expect(restricted.grants).toEqual([]);
  } finally { app.db.close(); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "linux")("代跑只挂声明的登录，保留同名后端共用的目录和文件，不带本人额外授权", async () => {
  const home = realpathSync(mkdtempSync(join("/var/tmp", "loan-home-")));
  vi.stubEnv("HOME", home);
  if (!support.ok) setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  const app = await testApp(join(home, ".omem"));
  const command = { name: "fixture-cli", state: [".shared"], stateFiles: [".mixed/ticket"] };
  const unregister = await registerCredential("fixture", { id: "login", name: "示例", login: async () => ({ user: "example" }),
    provides: { commands: [command] } }, undefined, app);
  try {
    const { userId } = await hostAccount(app);
    const [work, shared, mixed, backend, linked, writable, approved] = ["work", ".shared", ".mixed", ".backend", "project", "extra", "granted"].map(dir => join(home, dir));
    for (const dir of [work, shared, mixed, backend, linked, writable, approved]) mkdirSync(dir);
    for (const dir of [mixed, backend, linked]) writeFileSync(join(dir, "private"), "private");
    writeFileSync(join(mixed, "ticket"), "selected");
    writeFileSync(join(shared, "login"), "selected");
    const cli = join(mixed, "fixture-cli");
    writeFileSync(cli, '#!/bin/sh\nexec /bin/sh "$@"\n', { mode: 0o755 });
    await createSpace(app, { id: "project", name: "项目 A", rootPath: linked });
    await addGrant(app, userId, { path: approved, access: "rw", home, scopeKind: "user", scopeId: userId });
    app.config.agents.ownSandbox = { mode: "require", hidden: [], writable: [writable], includeKinds: ["archive"] };
    const dirs = [".shared", ".mixed", ".backend"];
    const profile = agentProfileSchema.parse({ id: "fixture", command: cli, transport: "acp", account: { dirs, owns: dirs } });
    app.config.agents.profiles = [profile];
    const normal = agentProfileSchema.parse({ id: "regular", command: "/bin/sh", transport: "acp" });
    const regular = await ownRun(app, normal, work, false, undefined, { kind: "archive", userId });
    expect(regular.box?.plan.rw).toEqual(expect.arrayContaining([writable, approved]));
    const id = (await createRun(app, { userId, kind: "ask", spaceId: "personal", title: "查资料" })).id;
    const loan = () => ownRun(app, profile, work, false, id, { kind: null, credentialState: command,
      inbox: join(app.home, "artifacts", "inbox", id), workspace: () => ({ ro: [], rw: [linked] }) });
    const box = (await loan()).box!;
    expect(box.plan.rw.toSorted()).toEqual([work, shared, join(mixed, "ticket")].toSorted());
    expect(box.plan.hide).toEqual(expect.arrayContaining([mixed, linked]));
    expect(box.plan.ro).toContain(cli);
    expect(box.plan.ro).not.toContain(mixed);
    expect(box.masked).toContain(backend);
    expect(box.grants).toEqual([]);
    expect(box.dataView).toBeUndefined();
    expect(box.runtime).not.toContain(join(app.home, "library", "_skills"));
    if (box.homeStore) expect(box.homeStore.discard).toBe(true);
    if (support.ok) {
      const child = launch(cli, ["-ec", 'grep -q selected ~/.shared/login; grep -q selected ~/.mixed/ticket; test ! -s ~/.mixed/private; test ! -s ~/.backend/private; test ! -s ~/project/private; echo updated > ~/.mixed/ticket; echo updated > ~/.shared/login'], { cwd: work, ownSandbox: box });
      let err = "";
      child.stderr.on("data", chunk => err += chunk);
      expect((await once(child, "close"))[0], err).toBe(0);
      for (const path of [join(shared, "login"), join(mixed, "ticket")]) expect(readFileSync(path, "utf8")).toBe("updated\n");
    }
    app.config.agents.ownSandbox.hidden = [shared];
    expect((await loan()).box?.plan.rw).not.toContain(shared);
    app.config.agents.ownSandbox.mode = "off";
    expect((await loan()).box).toBeUndefined();
  } finally { unregister(); app.db.close(); rmSync(home, { recursive: true, force: true }); }
});

it.skipIf(!support.ok)("获准的命令能用额外目录，重叠的读写授权仍遵守工作区只读 " + (support.reason ?? ""), async () => {
  const app = await testApp();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "command-work-")));
  const home = join(root, "home"), cwd = join(root, "work"), bin = join(root, "bin");
  const extra = join(home, "extra"), repo = join(extra, "repo"), hidden = join(extra, "hidden"), state = join(extra, "state");
  for (const path of [cwd, bin, repo, hidden, state]) mkdirSync(path, { recursive: true });
  for (const path of [hidden, state]) writeFileSync(join(path, "private"), "fixture");
  writeFileSync(join(repo, "marker"), "work");
  writeFileSync(join(bin, "git"), '#!/bin/sh\nif test "$1" = -C; then cd "$2" || exit 2; fi\ntest -f /tmp/shared-marker && test -f marker && test ! -e ../hidden/private && test ! -e ../state/private && echo approved >> result\n', { mode: 0o755 });
  vi.stubEnv("HOME", home);
  vi.stubEnv("PATH", bin + ":" + process.env.PATH);
  vi.stubEnv("CODEX_HOME", state);
  app.config.agents.ownSandbox = { mode: "require", writable: [extra], hidden: [hidden] };
  const profile = agentProfileSchema.parse({ id: "codex", command: "/bin/sh", transport: "acp" });
  const outside = realpathSync(mkdtempSync(join("/var/tmp", "command-grants-")));
  const review = join(outside, "review"), nested = join(review, "nested"), report = join(outside, "report"), reference = join(outside, "reference");
  mkdirSync(nested, { recursive: true });
  mkdirSync(reference);
  writeFileSync(report, "");
  writeFileSync(join(reference, "example"), "readable");
  writeFileSync(join(bin, "sample-fetch"), [
    "#!/bin/sh", 'for path in changed nested/changed "$2/changed"; do (echo changed > "$path") 2>/dev/null || :; done',
    'cat "$2/example" > "$1"', "",
  ].join("\n"), { mode: 0o755 });
  app.config.security.protectedCommands = [{ name: "sample-fetch", state: [], loginEnv: [] }];
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  const prep = await prepareRun(app, { actor: { role: "coder" }, spaceId: "personal", runId: null, profile, cwd });
  try {
    // The executor that runs the approved command sees this turn's /tmp, as the agent does.
    const child = launch("/bin/sh", ["-ec", 'touch /tmp/shared-marker; (cd "$1" && git fetch); git -C "$1" fetch', "sh", repo],
      { cwd, ownSandbox: prep.isolation.box, env: prep.mcp.env });
    let err = "";
    child.stderr.on("data", chunk => err += chunk);
    expect((await once(child, "close"))[0], err).toBe(0);
    expect(readFileSync(join(repo, "result"), "utf8")).toBe("approved\napproved\n");

    const { userId } = await hostAccount(app);
    for (const path of [review, nested, report]) await addGrant(app, userId, { scopeKind: "user", scopeId: userId, access: "rw", path, home });
    await addGrant(app, userId, { scopeKind: "user", scopeId: userId, access: "ro", path: reference, home });
    const runId = (await createRun(app, { userId, kind: "code", spaceId: "personal", title: "检查" })).id;
    const check = await prepareRun(app, { actor: { role: "reviewer" }, reviewCheck: true, spaceId: "personal", runId, profile, cwd: review });
    try {
      const p = await launchRun(check.profile, { ...check, app, runId, ownSandbox: check.isolation.box }, (_, ownSandbox) =>
        launch("/bin/sh", ["-ec", 'sample-fetch "$1" "$2"', "sh", report, reference], { cwd: review, ownSandbox, env: check.mcp.env }));
      p.stderr.on("data", chunk => err += chunk);
      expect((await once(p, "close"))[0], err).toBe(0);
      expect(readFileSync(report, "utf8")).toBe("readable");
      for (const path of [review, nested, reference]) expect(existsSync(join(path, "changed"))).toBe(false);
      expect((await listGrants(app)).map(g => g.hits)).toEqual([1, 1, 1, 1]);
    } finally { await revokeToolToken(check.token); }
  } finally {
    await revokeToolToken(prep.token); await server.close(); app.db.close();
    rmSync(app.home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

it.skipIf(!sandboxSupport().ok)("keeps a read-only profile's /tmp cwd private while mounting an allowed child", async () => {
  const app = await testApp();
  const home = mkdtempSync(join(tmpdir(), "tmp-cwd-"));
  const allowed = join(home, "allowed");
  mkdirSync(allowed);
  writeFileSync(join(app.home, "host-file"), "host");
  vi.stubEnv("HOME", home);
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.ownSandbox = { mode: "require", writable: [allowed], hidden: [] };
  const spec = { ...agentSpecSchema.parse({ name: "reader", description: "阅读", cwd: "/tmp", writes: false }), prompt: "读资料" };
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const prep = await prepareRun(app, { actor: { spec }, spaceId: "personal", runId: null, profile });
  try {
    const box = prep.isolation.box!;
    expect(box.readOnly).toBe(true);
    const privateTmp = box.plan.privateTmp!;
    expect(existsSync(privateTmp)).toBe(true);
    expect([...box.plan.ro, ...box.plan.rw]).not.toContain("/tmp");
    expect(box.plan.rw).toContain(allowed);
    const name = "private-" + app.home.split("/").at(-1);
    const child = launch(profile.command, ["-ec", 'test ! -e "$3/host-file"; echo private > "$2"; echo visible > "$1/allowed/result"', "sh", home, name, app.home],
      { cwd: prep.cwd, ownSandbox: box });
    expect((await once(child, "close"))[0]).toBe(0);
    expect(existsSync(join("/tmp", name))).toBe(false);
    expect(existsSync(join(allowed, "result"))).toBe(true);
    expect(readFileSync(join(privateTmp, name), "utf8")).toBe("private\n");
    await revokeToolToken(prep.token);
    await vi.waitFor(() => expect(existsSync(privateTmp)).toBe(false));
  } finally {
    await revokeToolToken(prep.token); app.db.close();
    rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("validates default backend state in the settings example just as in a run", async () => {
  const app = await testApp();
  const home = mkdtempSync(join(tmpdir(), "own-default-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("CODEX_HOME", join(app.home, "secrets"));
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  app.config.agents.ownSandbox.mode = "require";
  const profile = agentProfileSchema.parse({ id: "codex", transport: "acp", command: "/bin/true" });
  try {
    await expect(() => ownRun(app, profile, join(app.home, "workspaces", "fixture"), false)).rejects.toThrow("不能配置这个沙箱目录");
    await expect(() => sandboxStatus(app)).rejects.toThrow("不能配置这个沙箱目录");
    vi.stubEnv("CODEX_HOME", join(home, ".codex"));
    const status = await sandboxStatus(app);
    expect(status.defaults.writable).toContain(join(home, ".codex"));
    expect(status.defaults.writable).toContain(join(app.home, "artifacts", "inbox", "example"));
  } finally {
    app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
  }
});

it("豆包 CLI 在本人沙箱里能写 app 目录里的运行锁，可执行文件所在目录仍只读", async () => {
  const app = await testApp();
  const home = realpathSync(mkdtempSync(join(tmpdir(), "own-doubao-")));
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "own-doubao-cwd-")));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_DATA_HOME", join(home, ".local/share"));
  const state = join(home, ".local/share/doubao_cli");
  const current = join(state, "app", "current");
  mkdirSync(current, { recursive: true });
  writeFileSync(join(current, "doubao"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(state, "app", "runtime.lock"), "");
  setSandboxSupportForTests({ ok: true, bwrap: "/usr/bin/bwrap" });
  try {
    const profile = agentProfileSchema.parse({ id: "doubao-cli", transport: "doubao-cli", command: "doubao" });
    app.config.agents.ownSandbox.mode = "prefer";
    const r = await ownRun(app, profile, cwd, false);
    expect(r.box, r.note).toBeDefined();
    const plan = r.box!.plan;
    expect(plan.rw).toContain(state);
    expect(plan.ro).toContain(current);
    // The lock (doubao_cli/app/runtime.lock) is opened for writing at every start.
    expect(plan.ro).not.toContain(join(state, "app"));
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); }
});

it.runIf(process.platform === "linux")("a credential file grant cannot bind a directory substituted after planning", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "state-file-type-")));
  try {
    const start = vi.fn();
    expect(() => withPinnedBinds(["--bind", dir, dir, "--", "/bin/true"], new Set([dir]), start, 3, new Set([dir])))
      .toThrow("凭据状态文件在启动前改变");
    expect(start).not.toHaveBeenCalled();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
