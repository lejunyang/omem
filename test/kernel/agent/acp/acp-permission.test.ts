import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { agentToolEnv } from "../../../../src/agents/tool-cli.ts";
import { commandGateDir } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { openAcp } from "../../../../src/kernel/agent/acp/acp.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { agentProfileSchema, type OperationRule } from "../../../../src/core/config.ts";
import { one } from "../../../../src/core/db.ts";
import { testApp } from "../../../helpers.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function session(rules: OperationRule[], writable = true, executeAcme = false) {
  const app = await testApp();
  app.config.security.operationRules = rules;
  const token = issueToolToken({ runId: null, userId: "member", spaceId: "sample", spaces: ["sample"], tools: new Set(), actor: "agent", agentProfile: "fake" });
  let env: Record<string, string> | undefined;
  if (executeAcme) {
    const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    cleanup.push(() => server.close());
    const guarded = commandGateDir(app)!;
    env = agentToolEnv(app.home, app.baseUrl, token, guarded);
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH")!;
    const realDir = join(app.home, "real-bin");
    mkdirSync(realDir);
    env[pathKey] = [guarded, realDir, process.env[pathKey]].join(delimiter);
    if (process.platform === "win32") writeFileSync(join(realDir, "acme.cmd"), "@echo executed %1\r\n");
    else writeFileSync(join(realDir, "acme"), '#!/bin/sh\necho executed "$1"\n', { mode: 0o755 });
    env.FAKE_EXEC_ACME = "1";
  }
  const profile = agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "permission" } });
  const handle = await openAcp(profile, { app, allowWrites: writable, cwd: app.home,
    mcp: { token, env, url: "", baseUrl: "", stdio: { command: process.execPath, args: [] } } });
  cleanup.push(async () => { handle.close(); await revokeToolToken(token); app.db.close(); });
  const request = async (toolCall: RequestPermissionRequest["toolCall"]) => {
    const options = [{ kind: "allow_always", optionId: "allow_session", name: "session" },
      { kind: "allow_once", optionId: "yes", name: "yes" }, { kind: "reject_once", optionId: "no", name: "no" }];
    const result = await handle.prompt(JSON.stringify({ toolCall, options }), () => {});
    const outcome = JSON.parse(result.text);
    return outcome.output ?? outcome.optionId;
  };
  return { app, request };
}

const rule = (id: string, action: OperationRule["action"], match: OperationRule["match"]): OperationRule =>
  ({ id, revision: 1, enabled: true, action, match, scope: { members: ["member"], backends: ["fake"], spaces: ["sample"] } });

it("checks command arguments and every file location, keeping opaque requests on the ACP baseline", async () => {
  const { request } = await session([
    rule("command", "deny", { kind: "command", executable: "sample", argv: [{ index: 0, regex: "^publish$" }] }),
    rule("file", "deny", { kind: "file", operations: ["write", "rename"], pathRegex: "private.txt$" }),
  ]);
  const execute = { toolCallId: "cmd", kind: "execute" as const, title: "sample publish" };
  expect(await request({ ...execute, rawInput: { command: ["sample", "publish"] } })).toBe("no");
  expect(await request({ ...execute, rawInput: { executable: "sample", argv: ["status"] } })).toBe("yes");
  expect(await request({ ...execute, rawInput: { executable: "sample" } })).toBe("yes");
  expect(await request({ ...execute, rawInput: { argv: ["sample", "publish"] } })).toBe("no");
  expect(await request(execute)).toBe("yes");
  expect(await request({ toolCallId: "edit", kind: "edit", locations: [{ path: "/example/a" }, { path: "/example/private.txt" }] })).toBe("no");
  expect(await request({ toolCallId: "diff", kind: "edit", content: [{ type: "diff", path: "/example/private.txt", newText: "sample" }] })).toBe("no");
  expect(await request({ toolCallId: "move", kind: "move", rawInput: { source: "a", destination: "private.txt" } })).toBe("no");
});

it("returns the one-shot option only after approval and rejects a timed-out request", async () => {
  const { app, request } = await session([
    { ...rule("read", "approve", { kind: "file", operations: ["read"], pathRegex: "private.txt$" }), approval: { waitSeconds: 1 } },
  ]);
  const read = { toolCallId: "read", kind: "read" as const, rawInput: { file_path: "private.txt" } };
  const decision = request(read);
  const pending = async () => (await listAsks(app, { status: "pending" })).find(ask => ask.handler === "command-gate");
  await vi.waitFor(async () => expect(await pending()).toBeDefined());
  await answerAsk(app, (await pending())!.id, { by: "owner", approved: true, choice: 0 });
  expect(await decision).toBe("yes");
  expect(await request(read)).toBe("no");
});

it.each(["waiting", "late"])("hands a %s one-shot command approval from ACP to the actual wrapper", async timing => {
  const { app, request } = await session([
    { ...rule("write", "approve", { kind: "command", executable: "acme" }), approval: { waitSeconds: 1 } },
  ], true, true);
  const call = { toolCallId: "cmd", kind: "execute" as const, rawInput: { command: ["acme", "write"] } };
  const first = request(call);
  if (timing === "late") expect(await first).toBe("no");
  await vi.waitFor(async () => expect(await listAsks(app, { status: "pending" })).toHaveLength(1));
  await answerAsk(app, (await listAsks(app))[0].id, { approved: true, by: "owner", choice: 0 });
  expect(await (timing === "late" ? request(call) : first)).toBe("executed write");
  expect(await listAsks(app)).toHaveLength(1);
  expect(await one(app.db, "select json_extract(context,'$.used') used from asks where id=?", (await listAsks(app))[0].id)).toEqual({ used: 1 });
  expect(await request(call)).toBe("no");
  expect(await listAsks(app)).toHaveLength(2);
});

it("keeps the read-only write restriction and the omem MCP session option", async () => {
  const { request } = await session([rule("write", "allow", { kind: "file", operations: ["write"], pathRegex: "." })], false);
  expect(await request({ toolCallId: "edit", kind: "edit", rawInput: { path: "a" } })).toBe("no");
  expect(await request({ toolCallId: "mcp", title: "MCP tool call approval" })).toBe("allow_session");
});

it("lets a run that may not change the workspace write files in its own folders", async () => {
  const { acpPermission } = await import("../../../../src/kernel/agent/acp/acp-permission.ts");
  const options = [{ kind: "allow_once" as const, optionId: "yes", name: "yes" }, { kind: "reject_once" as const, optionId: "no", name: "no" }];
  const ask = (toolCall: RequestPermissionRequest["toolCall"], scratch: string[] = ["/tmp", "/data/runs/r1/scratch"]) =>
    acpPermission({ sessionId: "s", toolCall, options }, { backend: "fake", cwd: "/work", writable: false, scratch });
  const at = (...paths: string[]) => paths.map(path => ({ path }));
  expect(await ask({ toolCallId: "a", kind: "edit", title: "Editing files", locations: at("/tmp/t/a.test.ts", "/data/runs/r1/scratch/notes.md") })).toMatchObject({ optionId: "yes" });
  expect(await ask({ toolCallId: "b", kind: "delete", title: "Delete", rawInput: { path: "/tmp/t/a.test.ts" } })).toMatchObject({ optionId: "yes" });
  // One path outside is enough to refuse, and the refusal names what it was about.
  const mixed = await ask({ toolCallId: "c", kind: "edit", title: "Editing files", locations: at("/tmp/t/a.ts", "src/a.ts") });
  expect(mixed).toEqual({ optionId: "no", message: "拒绝操作：Editing files（/tmp/t/a.ts、/work/src/a.ts）" });
  expect(await ask({ toolCallId: "d", kind: "edit", title: "Editing files", locations: at("/tmp/../work/a.ts") })).toMatchObject({ optionId: "no" });
  expect(await ask({ toolCallId: "e", kind: "edit", title: "Editing files", locations: at("/tmpx/a.ts") })).toMatchObject({ optionId: "no" });
  // No path reported, or no folders of its own (not in a sandbox): as before.
  expect(await ask({ toolCallId: "f", kind: "edit", title: "Editing files" })).toEqual({ optionId: "no", message: "拒绝操作：Editing files" });
  expect(await ask({ toolCallId: "g", kind: "edit", title: "Editing files", locations: at("/tmp/a.ts") }, [])).toMatchObject({ optionId: "no" });
});

it("lets a run that may not change the workspace write what Git ignores, not what it tracks", async () => {
  const { acpPermission, ignoredByGit } = await import("../../../../src/kernel/agent/acp/acp-permission.ts");
  const repo = mkdtempSync(join(tmpdir(), "omem-ignored-"));
  const deps = mkdtempSync(join(tmpdir(), "omem-deps-"));
  cleanup.push(() => { rmSync(repo, { recursive: true, force: true }); rmSync(deps, { recursive: true, force: true }); });
  const g = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  g("init", "-q");
  writeFileSync(join(repo, ".gitignore"), ["node_modules", "dist/", "*.log", ""].join("\n"));
  mkdirSync(join(repo, "dist"));
  writeFileSync(join(repo, "dist", "kept.js"), "tracked anyway");
  writeFileSync(join(repo, "a.ts"), "x");
  g("add", "-f", ".gitignore", "a.ts", "dist/kept.js");
  // The worktree's dependencies are the main checkout's, linked in (and a linked build folder for a `dist/` pattern).
  symlinkSync(deps, join(repo, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  expect(ignoredByGit(join(repo, "node_modules", ".vite-temp", "vitest.config.mjs"))).toBe(true);
  expect(ignoredByGit(join(repo, "dist", "new.js"))).toBe(true);
  expect(ignoredByGit(join(repo, "test.log"))).toBe(true);
  // Tracked, even where a pattern would ignore it; the source; Git's own folder; outside any repository.
  expect(ignoredByGit(join(repo, "dist", "kept.js"))).toBe(false);
  expect(ignoredByGit(join(repo, "a.ts"))).toBe(false);
  expect(ignoredByGit(join(repo, ".git", "config"))).toBe(false);
  expect(ignoredByGit(join(deps, "x.js"))).toBe(false);
  const options = [{ kind: "allow_once" as const, optionId: "yes", name: "yes" }, { kind: "reject_once" as const, optionId: "no", name: "no" }];
  const ask = (...paths: string[]) => acpPermission({ sessionId: "s", toolCall: { toolCallId: "e", kind: "edit", title: "Editing files", locations: paths.map(path => ({ path })) }, options }, { backend: "fake", cwd: repo, writable: false, scratch: [] });
  expect(await ask("node_modules/.vite-temp/c.mjs", "dist/out.js")).toMatchObject({ optionId: "yes" });
  expect(await ask("node_modules/.vite-temp/c.mjs", "a.ts")).toMatchObject({ optionId: "no" });
  expect(await ask("dist/kept.js")).toMatchObject({ optionId: "no" });
  // The same folders, as a read-only review's sandbox mounts them writable: a linked one by where it leads.
  const { ignoredDirs } = await import("../../../../src/loops/coding/branch/workspaces.ts");
  const real = (p: string) => realpathSync(p);
  mkdirSync(join(repo, ".cache"));
  writeFileSync(join(repo, ".gitignore"), ["node_modules", "dist/", "*.log", ".cache/", ""].join("\n"));
  expect(ignoredDirs(repo).map(real).sort()).toEqual([real(deps), real(join(repo, ".cache"))].sort());
});

it("judges a file change asked for by id alone with the paths its tool call reported", async () => {
  const { acpPermission, withKnownCall } = await import("../../../../src/kernel/agent/acp/acp-permission.ts");
  const options = [{ kind: "allow_once" as const, optionId: "yes", name: "yes" }, { kind: "reject_once" as const, optionId: "no", name: "no" }];
  const ask = (toolCall: RequestPermissionRequest["toolCall"]) =>
    acpPermission({ sessionId: "s", toolCall, options }, { backend: "fake", cwd: "/work", writable: false, scratch: ["/tmp"] });
  const bare = { toolCallId: "p", title: "Editing files" };
  const reported = (path: string) => ({ kind: "edit" as const, title: "Editing files", content: [{ type: "diff" as const, path, oldText: null, newText: "{}" }] });
  expect(await ask(withKnownCall(bare, reported("/tmp/out.json")))).toMatchObject({ optionId: "yes" });
  expect(await ask(withKnownCall(bare, reported("/work/src/a.ts")))).toEqual({ optionId: "no", message: "拒绝操作：Editing files（/work/src/a.ts）" });
  // What the request itself names wins over what was reported earlier.
  expect(await ask(withKnownCall({ ...bare, kind: "edit", locations: [{ path: "/work/a.ts" }] }, reported("/tmp/out.json")))).toMatchObject({ optionId: "no" });
  expect(await ask(withKnownCall({ ...bare, kind: "edit" }))).toMatchObject({ optionId: "no" });
});

it("lets an adapter ask for a change to the run's /tmp by the tool call's id alone", async () => {
  const app = await testApp();
  const profile = agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "permission" } });
  const handle = await openAcp(profile, { app, allowWrites: false, cwd: app.home, workspace: { ro: [], rw: [], privateTmp: join(app.home, "tmp") } });
  cleanup.push(() => { handle.close(); app.db.close(); });
  const options = [{ kind: "allow_once", optionId: "yes", name: "yes" }, { kind: "reject_once", optionId: "no", name: "no" }];
  const ask = async (path: string) => JSON.parse((await handle.prompt(JSON.stringify({
    announce: { toolCallId: path, kind: "edit", title: "Editing files", locations: [{ path }] }, toolCall: { toolCallId: path, title: "Editing files" }, options }), () => {})).text);
  expect(await ask("/tmp/out.json")).toMatchObject({ optionId: "yes" });
  expect(await ask("/srv/project/a.ts")).toMatchObject({ optionId: "no" });
});

it("sends the turn on in the same session when the agent ends it over a refused operation", async () => {
  const app = await testApp();
  const profile = agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")],
    env: { FAKE_MODE: "permission", FAKE_ABORT_ON_REJECT: "1" } });
  const handle = await openAcp(profile, { app, allowWrites: false, cwd: app.home });
  cleanup.push(() => { handle.close(); app.db.close(); });
  const options = [{ kind: "allow_once", optionId: "yes", name: "yes" }, { kind: "reject_once", optionId: "no", name: "no" }];
  const seen: string[] = [];
  const edit = await handle.prompt(JSON.stringify({ toolCall: { toolCallId: "edit", kind: "edit", title: "改文件" }, options }), e => { if (e.type === "status") seen.push(e.text); });
  // The refusal ended the agent's turn; omem said why and the same session answered.
  const { continued } = JSON.parse(edit.text) as { continued: string };
  expect(continued).toContain("拒绝操作：改文件");
  expect(continued).toContain("不能用改文件的工具");
  expect(continued).toContain("这不是让你停下");
  expect(seen.some(t => t.includes("让它换个办法接着做"))).toBe(true);
  // An allowed step is not touched.
  expect(JSON.parse((await handle.prompt(JSON.stringify({ toolCall: { toolCallId: "read", kind: "read", title: "读文件" }, options }), () => {})).text)).toMatchObject({ optionId: "yes" });
});
