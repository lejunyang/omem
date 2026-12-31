import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { app, args, gate, linuxSandbox, name, runId, hold } from "../credentials/execution-fixture.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all, run } from "../../../../src/core/db.ts";
import { answerAsk, listAsks, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { credentialCommand } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { publishTool } from "../../../../src/kernel/agent/install/publish.ts";
import { commandToolContext } from "../../../../src/kernel/agent/install/locations.ts";
import { credentialMethod } from "../../../../src/kernel/agent/credentials/credential-registry.ts";

it.skipIf(!linuxSandbox)("成员问答等待主人批准，安装一次，个人授权后继续同一条只读查询", async () => {
  await hold("reader", "self");
  await run(app.db, "update runs set status='running' where id=?", runId);
  app.config.credentials.ownerFallback = true;
  const install = vi.fn(async ({ directory }: { directory: string }) => {
    mkdirSync(join(directory, "bin"));
    writeFileSync(join(directory, "bin", "sample-helper"), "#!/bin/sh\ncat /tmp/sample-login\n", { mode: 0o700 });
  });
  const drop = await registerCredential("fixture", { id: "helper", name: "辅助工具", provides: {
    commandTool: { name: "sample-helper", version: "1.2", install },
  }, async login(ctx) {
    writeFileSync(join(ctx.commandTool!.directory, "session"), ctx.userId);
    return { user: ctx.userId };
  } }, () => ({}), app);
  const command = credentialCommand(name, args)!.command;
  command.requiresTool = argv => argv[0] === "show" ? { id: "helper", loginFile: "sample-login" } : null;
  writeFileSync(join(app.home, "bin-fixtures", name), "#!/bin/sh\nsample-helper\n", { mode: 0o700 });
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const auth = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [],
    tools: new Set(), commandSandbox: { profile, workspace: { ro: [], rw: [] } } });
  const pending = async () => (await listAsks(app, { userId: "owner", status: "pending" })).find(q => q.handler === "command-install");
  try {
    for (const choice of [1, 0]) {
      const response = gate(args, {}, auth);
      await vi.waitFor(async () => expect(await pending()).toBeDefined(), { timeout: 3000 });
      const ask = (await pending())!;
      expect(ask.question).toContain("fixture:helper/sample-helper@1.2");
      expect(install).not.toHaveBeenCalled();
      await expect(answerAsk(app, ask.id, { by: "reader", choice: 0 })).rejects.toThrow();
      await answerAsk(app, ask.id, { by: "owner", choice });
      const result = await response;
      if (choice === 1) expect(result.decision).toBe("deny");
      else {
        expect(result, JSON.stringify(result)).toMatchObject({ execution: { code: 0 } });
        expect(Buffer.from(result.execution.stdout, "base64").toString()).toBe("reader");
      }
    }
    const method = credentialMethod("fixture:helper")!;
    const own = commandToolContext(app, method, "owner")!;
    writeFileSync(join(own.directory, "session"), "other");
    // A wrapper outside the agent sandbox still uses a fresh, isolated executor.
    const second = await gate(args);
    expect(Buffer.from(second.execution.stdout, "base64").toString()).toBe("reader");
    expect(install).toHaveBeenCalledTimes(1);
    expect(await all(app.db, "select action from audit_events where action='command.install.run'")).toHaveLength(1);
  } finally { await revokeToolToken(auth); drop(); }
});

it.skipIf(!linuxSandbox)("中途停用安装器会关闭原申请，不能复用决定或发布链接", async () => {
  await hold("reader", "self");
  await run(app.db, "update runs set status='running' where id=?", runId);
  const install = vi.fn(async ({ directory }: { directory: string }) => {
    mkdirSync(join(directory, "bin"));
    symlinkSync(process.execPath, join(directory, "bin", "sample-helper"));
  });
  const register = () => registerCredential("fixture", { id: "helper", name: "辅助工具", provides: {
    commandTool: { name: "sample-helper", version: "1", install },
  }, async login() { throw new Error("不应调用"); } }, () => ({}), app);
  const command = credentialCommand(name, args)!.command;
  command.requiresTool = () => ({ id: "helper" });
  const pending = async () => (await listAsks(app, { userId: "owner", status: "pending" })).find(q => q.handler === "command-install");
  let drop = await register();
  try {
    const stopped = gate();
    await vi.waitFor(async () => expect(await pending()).toBeDefined(), { timeout: 3000 });
    const first = (await pending())!;
    drop();
    expect((await stopped).decision).toBe("deny");
    expect((await getAsk(app, first.id)).status).toBe("cancelled");
    expect(install).not.toHaveBeenCalled();
    drop = await register();
    const next = gate();
    await vi.waitFor(async () => expect(await pending()).toBeDefined(), { timeout: 3000 });
    const second = (await pending())!;
    expect(second.id).not.toBe(first.id);
    await answerAsk(app, second.id, { by: "owner", choice: 0 });
    expect((await next).decision).toBe("deny");
    expect(install).toHaveBeenCalledTimes(1);
    expect(commandToolContext(app, credentialMethod("fixture:helper")!, "reader")).toBeUndefined();
  } finally { drop(); }
});

it.skipIf(!linuxSandbox)("私有查询批准后只读加载指定模块，不借登录，不改全局搜索路径", async () => {
  await hold("reader", "self");
  await run(app.db, "update runs set status='running' where id=?", runId);
  const { command, method } = credentialCommand(name, args)!;
  const install = vi.fn(async ({ directory, version }: { directory: string; version: string }) => {
    writeFileSync(join(directory, "private"), "not mounted");
    const root = join(directory, "node_modules", "sample-render");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "sample-render", version }));
    writeFileSync(join(root, "index.js"), 'module.exports = "rendered"');
  });
  method.provides.commandModules = [{ name: "sample-render", version: "1.2.3", uses: ["sample-read show"], install }];
  command.readOnly = [];
  command.describe = () => ({ op: "sample-read show", effect: "read", lendable: false });
  command.requiresTool = () => ({ nodeModule: "sample-render" });
  writeFileSync(join(app.home, "bin-fixtures", name), `#!/usr/bin/env node
const fs = require("node:fs");
const renderer = require("sample-render");
if (fs.existsSync(require("node:path").join(process.env.NODE_PATH, "..", "private"))) process.exit(2);
try { fs.writeFileSync(require.resolve("sample-render"), ""); process.exit(1); } catch {}
process.stdout.write(renderer);
`, { mode: 0o700 });
  const pending = async () => (await listAsks(app, { userId: "owner", status: "pending" })).filter(q => q.handler === "command-install");
  const first = gate();
  await vi.waitFor(async () => expect(await pending()).toHaveLength(1), { timeout: 4000 });
  const ask = (await pending())[0]!;
  expect(ask.question).toContain("fixture:account/sample-render@1.2.3");
  expect(ask.question).toContain("sample-read show");
  expect(ask.question).not.toContain("--project");
  expect(install).not.toHaveBeenCalled();
  await answerAsk(app, ask.id, { by: "owner", choice: 0 });
  for (const result of [await first, await gate()]) {
    expect(result, JSON.stringify(result)).toMatchObject({ execution: { code: 0 } });
    expect(Buffer.from(result.execution.stdout, "base64").toString()).toBe("rendered");
  }
  command.requiresTool = () => ({ nodeModule: "missing" });
  expect((await gate()).decision).toBe("deny");
  command.requiresTool = () => ({ nodeModule: "sample-render" });
  command.describe = () => ({ op: "modify", effect: "write" });
  expect((await gate()).decision).toBe("deny");
  expect(install).toHaveBeenCalledTimes(1);
  expect(await pending()).toHaveLength(0);

  // Publication cannot leave a usable directory after a bad manifest or a linked transitive dependency.
  const destination = join(app.home, "invalid-module");
  for (const linked of [false, true]) {
    const provider = { name: "render", async install({ directory }: { directory: string }) {
      const path = join(directory, "node_modules", "render");
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "package.json"), JSON.stringify({ name: "render", version: linked ? "1" : "2" }));
      if (linked) symlinkSync(process.execPath, join(path, "dep"));
    } };
    await expect(publishTool(destination, provider, "1", new AbortController().signal, "node")).rejects.toThrow(linked ? /独立/ : /版本/);
    expect(existsSync(destination)).toBe(false);
  }
});

it.skipIf(!linuxSandbox)("子程序只给声明它的查询，按版本安装，保留相邻文件和原始参数", async () => {
  await hold("reader", "self");
  await run(app.db, "update runs set status='running' where id=?", runId);
  const { command, method } = credentialCommand(name, args)!;
  const install = vi.fn(async ({ directory, version }: { directory: string; version: string }) => {
    mkdirSync(join(directory, "bin"));
    writeFileSync(join(directory, "data"), version);
    writeFileSync(join(directory, "bin", "sample"), `#!/bin/sh
set -e
cat "$(dirname "$0")/../data"
printf ' %s' "$@"
`, { mode: 0o700 });
  });
  const runtime = { name: "sample", version: "1.2.3", uses: ["sample-read show"], pathEnv: "SAMPLE_CLI_PATH", install };
  const login = async () => ({ user: "demo" });
  for (const pathEnv of ["PATH", "NODE_PATH", "LD_LIBRARY_PATH", "bad name"]) {
    await expect(registerCredential("fixture", { id: "invalid", name: "工具", login,
      provides: { commandRuntimes: [{ ...runtime, pathEnv }] } }, () => ({}), app)).rejects.toThrow();
  }
  method.provides.commandRuntimes = [runtime];
  command.describe = () => ({ op: "sample-read show#help", effect: "read" });
  command.requiresTool = () => ({ runtime: "sample" });
  writeFileSync(join(app.home, "bin-fixtures", name), '#!/bin/sh\nexec "$SAMPLE_CLI_PATH" "$@"\n', { mode: 0o700 });
  const pending = async () => (await listAsks(app, { userId: "owner", status: "pending" })).find(q => q.handler === "command-install");
  for (const choice of [1, 0]) {
    const response = gate();
    await vi.waitFor(async () => expect(await pending()).toBeDefined(), { timeout: 4000 });
    const ask = (await pending())!;
    expect(ask.question).toContain("sample-read show --help");
    expect(ask.question).toContain("fixture:account/sample@1.2.3");
    expect(install).not.toHaveBeenCalled();
    await answerAsk(app, ask.id, { by: "owner", choice });
    if (choice) expect((await response).decision).toBe("deny");
    else for (const result of [await response, await gate()]) {
      expect(result, JSON.stringify(result)).toMatchObject({ execution: { code: 0 } });
      expect(Buffer.from(result.execution.stdout, "base64").toString()).toBe(["1.2.3", ...args].join(" "));
    }
  }
  expect(install).toHaveBeenCalledTimes(1);
  command.requiresTool = () => ({ runtime: "undeclared" });
  expect((await gate()).decision).toBe("deny");
  expect(await pending()).toBeUndefined();
});
