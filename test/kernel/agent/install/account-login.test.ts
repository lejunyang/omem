import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUser } from "../../../../src/core/users.ts";
import { all } from "../../../../src/core/db.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import {
  answerCredentialInput, credentialLoginPending, logoutCredential, myCredentials, registerCredential, setCredentialSharing,
  startCredentialLogin, stopCredentialLogins,
} from "../../../../src/kernel/agent/credentials/credentials.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { testApp } from "../../../helpers.ts";

const kind = "sample:helper";
let app: Awaited<ReturnType<typeof testApp>>, drop: () => void;
const install = vi.fn(async ({ directory }: { directory: string }) => {
  mkdirSync(join(directory, "bin"));
  writeFileSync(join(directory, "bin", "helper"), "#!/bin/sh\nexit 0", { mode: 0o700 });
});
const login = vi.fn(async ({ userId, commandTool }: { userId: string; commandTool?: { executable: string; directory: string } }) => {
  if (!commandTool?.executable.endsWith("/bin/helper")) throw new Error("未准备程序");
  writeFileSync(join(commandTool.directory, "session"), userId);
  return { user: userId };
});
const view = async (id: string) => (await myCredentials(app, id)).credentials.find(c => c.kind === kind)!;
const finished = (id: string) => vi.waitFor(() => expect(credentialLoginPending(app, id, kind)).toBe(false), { timeout: 3000 });
const start = (id: string) => startCredentialLogin(app, id, kind, undefined, false);
beforeEach(async () => {
  app = await testApp();
  await createUser(app, { id: "reader", name: "成员 A" });
  setSandboxSupportForTests({ ok: true, bwrap: "/missing-test-bwrap" });
  login.mockClear();
  install.mockClear();
  drop = await registerCredential("sample", { id: "helper", name: "辅助程序", login, ownerLogin: login,
    provides: { commandTool: { name: "helper", version: "2.1", uses: ["sample report get"], install } } }, () => ({}), app);
});
afterEach(async () => {
  stopCredentialLogins();
  drop();
  await finished("reader");
  await finished("owner");
  setSandboxSupportForTests(undefined);
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

it("主人从账号页发起登录，核实来源和版本后原地安装并继续，重复点击和再次登录不重复安装", async () => {
  expect(await start("owner")).toMatchObject({ page: true });
  const first = await view("owner");
  expect(first).toMatchObject({ personal: true, commands: ["sample report get"], machine: false, state: "logging-in", sharing: { scope: "self" } });
  expect(first.input?.label).toContain("helper 2.1");
  expect(first.input?.hint).toContain("sample");
  await start("owner");
  expect((await view("owner")).input?.id).toBe(first.input!.id);
  expect(install).not.toHaveBeenCalled();
  expect(login).not.toHaveBeenCalled();
  expect(() => answerCredentialInput(app, "reader", kind, first.input!.id, "install")).toThrow();
  answerCredentialInput(app, "owner", kind, first.input!.id, "install");
  await finished("owner");
  expect((await view("owner")).state).toBe("ok");
  expect(await start("owner")).toEqual({ done: true });
  await finished("owner");
  expect(install).toHaveBeenCalledTimes(1);
  expect(login).toHaveBeenCalledTimes(2);
  expect(await all(app.db, "select action from audit_events where action like 'command.install.%'")).toHaveLength(4);
  await expect(setCredentialSharing(app, "owner", kind, { scope: "all" })).rejects.toThrow();
  await logoutCredential(app, "owner", kind);
  expect((await view("owner")).state).toBe("none");
});

it("取消不下载、不调用登录，安装报错可重试且不回显插件异常", async () => {
  await start("owner");
  answerCredentialInput(app, "owner", kind, (await view("owner")).input!.id, "cancel");
  await finished("owner");
  expect(install).not.toHaveBeenCalled();
  install.mockRejectedValueOnce(new Error("private network detail"));
  await start("owner");
  answerCredentialInput(app, "owner", kind, (await view("owner")).input!.id, "install");
  await finished("owner");
  expect((await view("owner")).error).toMatch(/^helper 2.1 安装失败/);
  expect(JSON.stringify(await view("owner"))).not.toContain("private network");
  expect(login).not.toHaveBeenCalled();
});

it("成员登录由主人批准安装，登录只给成员，问答与账号页复用同一份程序", async () => {
  expect(await start("reader")).toMatchObject({ page: true });
  expect((await view("reader")).text).toContain("已请主人");
  const ask = (await listAsks(app, { userId: "owner", status: "pending" })).find(a => a.handler === "command-install")!;
  expect(ask.question).toContain("sample:helper/helper@2.1");
  await expect(answerAsk(app, ask.id, { by: "reader", choice: 0 })).rejects.toThrow();
  expect(install).not.toHaveBeenCalled();
  await answerAsk(app, ask.id, { by: "owner", choice: 0 });
  await finished("reader");
  expect((await view("reader")).state).toBe("ok");
  expect(login.mock.calls[0]![0].userId).toBe("reader");
  expect(await start("owner")).toEqual({ done: true });
  await finished("owner");
  expect(login.mock.calls[1]![0].commandTool!.directory).not.toBe(login.mock.calls[0]![0].commandTool!.directory);
  expect(install).toHaveBeenCalledTimes(1);
});
