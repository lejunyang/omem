import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { CredentialCommand } from "../../../../packages/plugin-sdk/credential.ts";
import { testApp } from "../../../helpers.ts";
import { accountHome, localAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { credentialCommand } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { memberInstallView, MemberInstallViewError } from "../../../../src/kernel/agent/credentials/member-install-view.ts";
import { launch } from "../../../../src/kernel/agent/host/spawn.ts";
import { sandboxSupport } from "../../../../src/kernel/agent/sandbox/sandbox.ts";

let app: Awaited<ReturnType<typeof testApp>>, home: string, drop: () => void;
let callback: NonNullable<CredentialCommand["memberInstallView"]>, command: CredentialCommand;
beforeEach(async () => {
  app = await testApp(); home = accountHome(app, "reader");
  mkdirSync(join(home, ".sample"), { recursive: true });
  drop = await registerCredential("sample", { id: "cli", name: "示例", login: async () => ({ user: "demo" }),
    provides: { commands: [{ name: "samplecli", state: [".sample"], memberInstallView: ctx => callback(ctx) }] } });
  command = credentialCommand("samplecli")!.command;
});
afterEach(() => { drop(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); });

it("只允许可信缓存里的文件投到成员声明的状态目录内，不能覆盖整个状态、走链接或重叠；本机不调用", () => {
  const pair = { source: "ok", target: ".sample/catalog" };
  const duplicate = { source: "ok", target: ".sample/catalog/item" };
  let returns = [pair];
  callback = ({ cacheDir, memberHome }) => {
    expect(memberHome).toBe(home);
    writeFileSync(join(cacheDir, "ok"), "shared");
    return returns;
  };
  expect(memberInstallView(app, "reader", command, [])).toHaveLength(1);
  for (const [source, target] of [["../ok", ".sample/catalog"], ["ok", ".sample/../.other"], ["ok", ".sample"],
    ["ok", ".other/catalog"], ["ok", ".sample//catalog"], ["ok", ".sample/alias/item"]]) {
    if (target.includes("alias")) symlinkSync(join(home, "missing"), join(home, ".sample/alias"));
    returns = [{ source, target }];
    expect(() => memberInstallView(app, "reader", command, [])).toThrow(MemberInstallViewError);
  }
  returns = [pair];
  expect(() => memberInstallView(app, "reader", command, [], [app.home])).toThrow(MemberInstallViewError);
  returns = [pair, duplicate];
  expect(() => memberInstallView(app, "reader", command, [])).toThrow(MemberInstallViewError);
  callback = ({ cacheDir }) => { symlinkSync(home, join(cacheDir, "link")); return [{ source: "link/.sample", target: ".sample/repos" }]; };
  expect(() => memberInstallView(app, "reader", command, [])).toThrow(MemberInstallViewError);
  callback = () => { throw new Error("not for display"); };
  expect(memberInstallView(app, "owner", command, [])).toEqual([]);
  expect(() => memberInstallView(app, "reader", command, [])).toThrow(MemberInstallViewError);
});

it.skipIf(!sandboxSupport().ok)("一次性命令同时看到新清单、只读代码和自己的可写状态，底下的个人安装不动", async () => {
  callback = ({ cacheDir }) => {
    mkdirSync(join(cacheDir, "v1", "repos"), { recursive: true });
    writeFileSync(join(cacheDir, "v1", "repos", "meta"), "new");
    writeFileSync(join(cacheDir, "v1", "catalog"), "new");
    return [{ source: "v1/repos", target: ".sample/repos" }, { source: "v1/catalog", target: ".sample/catalog" }];
  };
  writeFileSync(join(home, ".sample", "login"), "member");
  writeFileSync(join(home, ".sample", "catalog"), "old");
  const account = { ...await localAccount(app, "reader", "sample"), masked: [], borrowed: {
    state: [".sample"], dirs: [], installView: memberInstallView(app, "reader", command, []) } };
  const cwd = mkdtempSync(join(tmpdir(), "sample-work-"));
  try {
    const child = launch("/bin/sh", ["-ec", [
      'cd "$HOME/.sample"', 'test "$(cat catalog)" = new', 'test "$(cat repos/meta)" = new', 'test "$(cat login)" = member',
      'if (printf no > repos/meta) 2>/dev/null; then exit 99; fi', 'printf own > local',
    ].join("\n")], { cwd, sandbox: account, directOnly: true });
    let stderr = ""; child.stderr.on("data", buf => { stderr += buf; });
    expect((await once(child, "close"))[0], stderr).toBe(0);
    expect(readFileSync(join(home, ".sample", "local"), "utf8")).toBe("own");
    expect(readFileSync(join(home, ".sample", "catalog"), "utf8")).toBe("old");
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
