import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { app, args, gate, linuxSandbox, name, runId, hold } from "../credentials/execution-fixture.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/agents/tools.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all, run } from "../../../../src/core/db.ts";
import { answerAsk, listAsks, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { credentialCommand } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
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
