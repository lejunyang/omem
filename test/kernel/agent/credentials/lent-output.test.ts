import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { commandGateDir } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

const name = "acme-output";
const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: name });
let app: Awaited<ReturnType<typeof testApp>>, server: Awaited<ReturnType<typeof startServer>> | undefined;
let runId: string, privateTmp: string, owner: string, unregister: (() => void) | undefined;

beforeEach(async () => {
  app = await testApp();
  owner = mkdtempSync(join(tmpdir(), "fixture-owner-"));
  const bin = join(app.home, "fake-bin");
  privateTmp = join(app.home, "fixture-tmp");
  for (const dir of [bin, privateTmp, join(owner, "state")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(owner, "state", "login.json"), "fixture login");
  vi.stubEnv("HOME", owner);
  vi.stubEnv("USERPROFILE", owner);
  vi.stubEnv("PATH", bin + delimiter + process.env.PATH);

  const program = process.platform === "win32" ? name + ".cjs" : name;
  const script = join(bin, program);
  writeFileSync(script, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), { execFileSync } = require("node:child_process");
const credential = path.join(process.env.HOME, "state", "login.json");
if (!fs.existsSync(credential)) process.exit(2);
console.log(process.cwd());
if (process.argv.includes("--many")) {
  function sparse(name, size) {
    const fd = fs.openSync(name, "w");
    fs.ftruncateSync(fd, size);
    fs.closeSync(fd);
  }
  sparse("000-huge", 20 * 1024 ** 2 + 1);
  for (let index = 0; index < 6; index++) sparse("01" + index, 20 * 1024 ** 2);
  for (let index = 0; index < 50; index++) fs.writeFileSync("file-" + index, "");
} else {
  fs.mkdirSync("results");
  fs.writeFileSync("results/data.json", '{"ok":true}');
  fs.mkdirSync(".cache");
  fs.writeFileSync(".cache/state", "cache");
  fs.writeFileSync(".local", "local");
  if (process.platform !== "win32") {
    fs.symlinkSync(credential, "looks-like-output");
    fs.symlinkSync(path.dirname(credential), "linked-folder", "dir");
    fs.linkSync(credential, "hard-linked-state");
  }
  if (process.platform === "linux") execFileSync("mkfifo", ["pipe"]);
}
`);
  if (process.platform === "win32") writeFileSync(join(bin, name + ".cmd"), `@node "%~dp0\\${program}" %*\r\n`);
  else chmodSync(script, 0o755);

  await createUser(app, { id: "reader", name: "小王" });
  runId = (await createRun(app, { userId: "reader", kind: "ask", spaceId: "personal-reader", title: "示例", input: {} })).id;
  unregister = await registerCredential("fixture", {
    id: "account", name: "示例账号", login: async () => ({ user: "demo" }),
    provides: { commands: [{ name, state: ["state"], readOnly: [{ subcommand: ["show"] }],
      describe: ({ argv }) => argv.includes("--non-lendable") ? { op: "project.show", effect: "read", lendable: false, ...(argv.includes("--saved") && { dynamic: true, why: "会保存查询记录。" }) } : null,
      outcome: ({ output }) => output === "access refused" ? { reason: "denied" } : null,
      resource: [{ match: {}, key: "project:sample" }] }] },
    precheck: async () => ({ allowed: true, verifiedRead: true }),
  }, () => ({}), app);
  commandGateDir(app);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});

afterEach(async () => {
  await server?.close();
  unregister?.();
  server = undefined;
  unregister = undefined;
  app.db.close();
  vi.unstubAllEnvs();
  rmSync(app.home, { recursive: true, force: true });
  rmSync(owner, { recursive: true, force: true });
});

async function borrow(args: string[], sandbox?: { privateTmp?: string }, retryUnknown = false) {
  const commandSandbox = sandbox && { profile, workspace: { ro: [], rw: [], ...sandbox } };
  const token = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId,
    spaceId: "personal-reader", spaces: [], tools: new Set(), commandSandbox });
  try {
    const argv = ["show", ...args];
    const headers = { authorization: "Bearer " + token };
    if (retryUnknown) {
      const output = "The sample service could not inspect this item.";
      const prior = await server!.inject({ method: "POST", url: "/api/credentials/outcome", headers,
        payload: { command: name, args: argv, cwd: "/tmp", code: 9, output, stderr: Buffer.from(output).toString("base64") } });
      expect(prior.json()).toMatchObject({ retryUnknown: true });
    }
    const response = await server!.inject({ method: "POST", url: "/api/command-gate", headers,
      payload: { command: name, args: argv, cwd: "/tmp", credentialExecution: true, retryUnknown } });
    const execution = response.json().execution;
    expect(execution?.code, response.body).toBe(0);
    const scratch = Buffer.from(execution.stdout, "base64").toString().trim();
    expect(existsSync(scratch)).toBe(false);
    return Buffer.from(execution.stderr, "base64").toString();
  } finally { await revokeToolToken(token); }
}

async function outputEvent() {
  return (await all<{ data: string }>(app.db, "select data from run_events where run_id=? and data like '%lentOutput%'", runId))
    .map(row => JSON.parse(row.data).lentOutput);
}

it("闸门交回隔离目录中新写的文件，跳过链接、顶层隐藏项和凭据状态", async () => {
  const stderr = await borrow([], { privateTmp });
  const [batch] = readdirSync(join(privateTmp, "lent-output"));
  expect(stderr).toContain(`/tmp/lent-output/${batch}/results/data.json`);
  const output = join(privateTmp, "lent-output", batch!);
  expect(readdirSync(output)).toEqual(["results"]);
  expect(readdirSync(join(output, "results"))).toEqual(["data.json"]);
  const file = join(output, "results", "data.json");
  expect(readFileSync(file, "utf8")).toBe('{"ok":true}');
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(await outputEvent()).toMatchObject([{ files: 1, bytes: 11 }]);
});

it("同时执行单文件、总大小和文件数限制，并报告跳过数", async () => {
  const stderr = await borrow(["--many"], { privateTmp });
  expect(stderr).toContain("有 7 个文件未交回");
  const root = join(privateTmp, "lent-output");
  const [batch] = readdirSync(root);
  const files = readdirSync(join(root, batch!));
  expect(files).toHaveLength(50);
  expect(files).not.toContain("000-huge");
  expect(files).not.toContain("015");
  expect(await outputEvent()).toEqual([{ files: 50, bytes: 100 * 1024 ** 2, skipped: 7 }]);
});

it("无沙箱时将文件交回本轮的运行目录", async () => {
  const stderr = await borrow([]);
  const root = join(app.runsDir, runId, "scratch", "lent-output");
  const [batch] = readdirSync(root);
  const file = join(root, batch!, "results", "data.json");
  expect(stderr).toContain(JSON.stringify(file));
  expect(readFileSync(file, "utf8")).toBe('{"ok":true}');
});

it("有沙箱但拿不到本轮私有临时目录时保留重定向提示", async () => {
  const stderr = await borrow([], {});
  expect(stderr).toContain("要保存输出请用重定向");
  expect(stderr).not.toContain("lent-output");
  expect(existsSync(join(app.runsDir, runId, "scratch", "lent-output"))).toBe(false);
  expect(await outputEvent()).toEqual([]);
});

it("插件标为不可借的调用，即使命中静态只读声明，认不出的失败也不用本人登录重跑", async () => {
  app.config.credentials.ownerFallback = true;
  const token = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId,
    spaceId: "personal-reader", spaces: [], tools: new Set(), commandSandbox: { profile, workspace: { ro: [], rw: [], privateTmp } } });
  try {
    const output = "The sample service could not inspect this item.";
    const prior = await server!.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token },
      payload: { command: name, args: ["show", "--non-lendable"], code: 9, output, stderr: Buffer.from(output).toString("base64") } });
    expect(prior.json().retryUnknown).toBeFalsy();
    const denied = await server!.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token },
      payload: { command: name, args: ["show", "--non-lendable", "--saved"], code: 9, output: "access refused" } });
    expect(denied.json()).toMatchObject({ reason: "denied", notice: expect.stringMatching(/发起人自己的登录.*不允许.*借用.*保存查询记录.*准备申请/) });
    expect(denied.json().retryDenied).toBeFalsy();
  } finally { await revokeToolToken(token); }
  expect(await outputEvent()).toEqual([]);
});
