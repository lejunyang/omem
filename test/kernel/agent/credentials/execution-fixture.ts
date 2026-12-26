import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { CredentialDef } from "../../../../packages/plugin-sdk/credential.ts";
import { listAsks } from "../../../../src/kernel/asks/asks.ts";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { commandGateDir, gatePaths } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { sandboxSupport, setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

export const name = "sample-read", kind = "fixture:account", args = ["show", "--project", "sample"];
export const resource = "project:sample", url = "https://example.test/request";
export let app: Awaited<ReturnType<typeof testApp>>, server: Awaited<ReturnType<typeof startServer>>;
export let token: string, runId: string, ownerHome: string, drop: () => void;
export const linuxSandbox = process.platform === "linux" && sandboxSupport().ok;
export const check = vi.fn<NonNullable<CredentialDef["check"]>>();
export const judge = vi.fn<NonNullable<import("../../../../packages/plugin-sdk/credential.ts").CredentialCommand["judge"]>>();
export const verify = vi.fn<NonNullable<CredentialDef["precheck"]>>();
export const readOnlyCall = vi.fn<NonNullable<import("../../../../packages/plugin-sdk/credential.ts").CredentialCommand["readOnlyCall"]>>();
/** The fixture's login; a test about a member who has not logged in yet keeps it waiting on the link. */
export let login: CredentialDef["login"] = async () => ({ user: "demo" });
export const waitingLogin: CredentialDef["login"] = (ctx, show) => {
  show({ url: "https://example.test/login" });
  return new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true }));
};
export async function hold(user: string, scope: "all" | "self") {
  if (user !== "owner") mkdirSync(accountHome(app, user), { recursive: true });
  await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in',?)", user, kind, JSON.stringify({ scope }));
}
export async function registerFixture(ownerLogin?: CredentialDef["ownerLogin"], describe?: import("../../../../packages/plugin-sdk/credential.ts").CredentialCommand["describe"]) {
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: (ctx, show) => login(ctx, show), ownerLogin,
    check, precheck: verify, provides: { commands: [{ name, describe, readOnly: [{ subcommand: ["show"] }], readOnlyCall: (call, ctx) => readOnlyCall(call, ctx), state: [".sample"],
      resource: [{ key: "project:{option.project}", match: {} }], outcomes: { denied: [{ json: "$.code", equals: "DENIED" }], applyUrl: "$.url" } }] },
  }, () => ({}), app);
}
beforeEach(async () => {
  ownerHome = mkdtempSync(join(tmpdir(), "credential-owner-"));
  vi.stubEnv("HOME", ownerHome);
  vi.stubEnv("USERPROFILE", ownerHome);
  app = await testApp();
  await createUser(app, { id: "reader", name: "用户" });
  runId = (await createRun(app, { userId: "reader", kind: "ask", spaceId: "personal-reader", title: "示例", input: {} })).id;
  token = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set() });
  check.mockReset().mockResolvedValue({ state: "ok" });
  verify.mockReset().mockImplementation(async (_ctx, req) => {
    // The fixture's resource service grants the reader one project and one complete command form.
    const allowed = req.user === "reader" && req.resource === resource;
    const exact = req.command?.name === name && JSON.stringify(req.command.args) === JSON.stringify(args);
    return { allowed, verifiedRead: allowed && exact ? true : undefined };
  });
  judge.mockReset().mockReturnValue(null);
  readOnlyCall.mockReset().mockReturnValue(false);
  login = waitingLogin;
  await registerFixture();
  commandGateDir(app);
  const bin = join(app.home, "bin-fixtures");
  mkdirSync(bin);
  const win = process.platform === "win32";
  const program = win ? name + ".cjs" : name;
  writeFileSync(join(bin, program), `#!/usr/bin/env node
const fs = require("node:fs");
if (process.env.REQUESTER_ONLY) {
  if (process.env.REQUESTER_ONLY === "unknown") {
    console.log("member preview"); console.error("viewer account cannot inspect project 123"); process.exit(9);
  }
  if (process.env.REQUESTER_ONLY === "stdout") console.log(JSON.stringify({code:"DENIED",url:"https://example.test/request"}));
  else console.error(JSON.stringify({code:"DENIED",url:"https://example.test/request"}));
  process.exitCode = 7;
} else {
  const path = require("node:path");
  const login = path.join(process.env.HOME, ".sample", "fixture-account");
  const unknown = path.join(process.env.HOME, ".sample", "fixture-unknown");
  if (fs.existsSync(unknown)) { console.log("member preview"); process.stderr.write(fs.readFileSync(unknown, "utf8")); process.exit(9); }
  if (fs.existsSync(path.join(process.env.HOME, ".sample", "fixture-denied"))) {
    console.error(JSON.stringify({code:"DENIED"})); process.exit(7);
  }
  if (fs.existsSync(path.join(process.env.HOME, ".sample", "fixture-denied-text"))) {
    // A refusal the plugin did not declare, in the shape many tools print.
    console.log(JSON.stringify({status:"error",data:null,error:{message:"Sample API error: Permission Denied",code:-1}})); process.exit(1);
  }
  if (fs.existsSync(path.join(process.env.HOME, ".sample", "fixture-denied-plain"))) {
    // Plain text no JSON pattern can read: only the plugin's own code (outcome) recognizes it.
    console.error("你没有项目 sample 的访问权限，申请：https://example.test/apply-plain"); process.exit(1);
  }
  if (fs.existsSync(path.join(process.env.HOME, ".sample", "fixture-denied-url"))) {
    console.error(JSON.stringify({code:"DENIED",url:"https://example.test/request"})); process.exit(7);
  }
  // A cache no plugin declared, as many tools keep in HOME.
  if (fs.existsSync(path.join(process.env.HOME, ".sample", "fixture-cache"))) {
    fs.mkdirSync(path.join(process.env.HOME, ".sample-cache"), { recursive: true });
    fs.writeFileSync(path.join(process.env.HOME, ".sample-cache", "log"), "written");
  }
  const argv = process.argv.slice(2);
  if (argv.includes("--hang")) { setTimeout(() => {}, 5000); return; }
  if (argv.includes("--big")) { process.stdout.write("a".repeat(Number(argv[argv.indexOf("--big") + 1])) + "end"); return; }
  if (argv.includes("--write")) fs.writeFileSync(argv[argv.indexOf("--write") + 1], "written");
  console.log(JSON.stringify({ args:process.argv.slice(2), cwd:process.cwd(), files:fs.readdirSync("."), token:!!process.env.OMEM_TOKEN,
    machineLogin:process.env.FIXTURE_TOKEN === "fixture-machine-access",
    ownCommandLogin:process.env.FIXTURE_TOKEN === "fixture-reader-access", otherEnv:!!process.env.FIXTURE_OTHER_TOKEN,
    login:fs.existsSync(login) ? fs.readFileSync(login,"utf8") : null, privateVisible:fs.existsSync(path.join(process.env.HOME, "unshared-fixture", "private")) }));
  process.stderr.write(Buffer.from([0xff,0x0a]));
}
`, { mode: 0o755 });
  if (win) writeFileSync(join(bin, name + ".cmd"), `@node "%~dp0\\${program}" %*\r\n`);
  vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});
afterEach(async () => {
  await revokeToolToken(token); drop(); vi.unstubAllEnvs(); setSandboxSupportForTests(undefined);
  await server.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true });
  rmSync(ownerHome, { recursive: true, force: true });
});
export async function gate(argv = args, extra = {}, auth = token) {
  const r = await server.inject({ method: "POST", url: "/api/command-gate", headers: { authorization: "Bearer " + auth },
    payload: { command: name, args: argv, cwd: app.home, credentialExecution: true, ...extra } });
  return { status: r.statusCode, ...r.json() };
}
export function wrapper(auth = token, deniedOutput = "1", sandbox = false) {
  const p = spawn(process.execPath, [gatePaths(sandbox ? join(app.home, "bin", "sandbox") : app.home).script, name, ...args], { env: { ...process.env, REQUESTER_ONLY: deniedOutput, OMEM_URL: app.baseUrl, OMEM_TOKEN: auth } });
  const out: Buffer[] = [], err: Buffer[] = [];
  p.stdout.on("data", d => out.push(d)); p.stderr.on("data", d => err.push(d));
  return new Promise<{ stdout: string; stderr: Buffer; code: number | null }>((resolve, reject) => {
    p.once("error", reject);
    p.once("close", code => resolve({ stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err), code }));
  });
}

export async function pendingConfirmation() {
  const pending = async () => (await listAsks(app, { userId: "owner", status: "pending" }))[0];
  await vi.waitFor(async () => expect((await pending())?.handler).toBe("credential-confirm"));
  return pending();
}

export function setLogin(next: CredentialDef["login"]) { login = next; }
export function setDrop(next: () => void) { drop = next; }
