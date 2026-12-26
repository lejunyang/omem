import { afterEach, expect, it } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { commandQueries } from "../../../../src/kernel/agent/credentials/command-queries.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import type { CredentialCommand } from "../../../../packages/plugin-sdk/credential.ts";
import { testApp } from "../../../helpers.ts";

const drops: (() => void)[] = [];
afterEach(() => { for (const drop of drops.splice(0)) drop(); });
const register = async (id: string, commands: CredentialCommand[]) =>
  drops.push(await registerCredential("fixture", { id, name: "示例账号", login: async () => ({ user: "demo" }), provides: { commands } }));

it("合并同名命令各处给的查询清单，没有清单的命令返回空", async () => {
  await register("one", [{ name: "acct", queries: () => [{ subcommand: "log", label: "查日志", count: 3 }] },
    { name: "acct", subcommand: ["team"], queries: async () => [{ subcommand: "team list" }, { subcommand: "log", label: "查日志", count: 3 }] }]);
  await register("two", [{ name: "other-cli" }]);
  expect(await commandQueries("acct")).toEqual([{ subcommand: "log", label: "查日志", count: 3 }, { subcommand: "team list" }]);
  expect(await commandQueries("other-cli")).toEqual([]);
  expect(await commandQueries("unknown")).toEqual([]);
});

it("插件出错或格式不对时说明是哪个凭据，接口照实返回", async () => {
  await register("bad", [{ name: "acct", queries: () => { throw new Error("清单文件不在"); } }, { name: "odd", queries: () => [{ subcommand: "" }] }]);
  await expect(commandQueries("acct")).rejects.toThrow("示例账号没有给出 acct 的查询清单：清单文件不在");
  await expect(commandQueries("odd")).rejects.toThrow("格式不对");
  const app = await testApp();
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    expect((await server.inject({ url: "/api/credentials/queries?command=acct" })).statusCode).toBe(502);
    expect((await server.inject({ url: "/api/credentials/queries" })).statusCode).toBe(400);
    expect((await server.inject({ url: "/api/credentials/queries?command=none" })).json()).toEqual({ queries: [] });
  } finally { await server.close(); app.db.close(); }
});
