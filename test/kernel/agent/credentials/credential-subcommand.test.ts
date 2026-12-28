import { afterEach, expect, it } from "vitest";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { credentialArgs } from "../../../../src/kernel/agent/credentials/credential-args.ts";
import { credentialCommand } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { testApp } from "../../../helpers.ts";

const drops: (() => void)[] = [];
afterEach(() => { for (const d of drops.splice(0)) d(); });

it("两种凭据共用一个命令名时，按子命令前缀分流，最长的前缀优先，全局选项后面也认", async () => {
  const app = await testApp();
  const login = async () => ({ user: "demo" });
  drops.push(await registerCredential("fixture", { id: "cloud", name: "云账号", login, provides: { commands: [{ name: "toolcli", state: [".toolcli"] }] } }, () => ({}), app));
  drops.push(await registerCredential("fixture", { id: "tracker", name: "项目管理", login, provides: { commands: [{ name: "toolcli", subcommand: ["tracker"], state: [".tracker"] }] } }, () => ({}), app));
  drops.push(await registerCredential("fixture", { id: "tracker-admin", name: "项目管理后台", login, provides: { commands: [{ name: "toolcli", subcommand: ["tracker", "admin"], state: [".tracker-admin"] }] } }, () => ({}), app));
  expect(credentialCommand("toolcli", ["log", "search"])?.method.kind).toBe("fixture:cloud");
  expect(credentialCommand("toolcli", ["tracker", "issue", "list"])?.method.kind).toBe("fixture:tracker");
  expect(credentialCommand("toolcli", ["--site", "cn", "tracker", "issue", "list"])?.method.kind).toBe("fixture:tracker");
  expect(credentialCommand("toolcli", ["tracker", "admin", "users"])?.method.kind).toBe("fixture:tracker-admin");
  // The word only as an option's value does not route.
  expect(credentialCommand("toolcli", ["log", "--grep", "tracker"])?.method.kind).toBe("fixture:cloud");
  expect(credentialCommand("toolcli")?.method.kind).toBe("fixture:cloud");
  expect(credentialCommand("other", ["tracker"])).toBeUndefined();
  drops.push(await registerCredential("fixture", { id: "formats", name: "格式", login,
    provides: { commands: [{ name: "demo", lead: ["--format.v2", "--output.format="] }] } }, () => ({}), app));
  const command = credentialCommand("demo")!.command;
  for (const prefix of [["--format.v2"], ["--output.format", "text"], ["--output.format=text", "--format.v2"]]) {
    const argv = [...prefix, "list"];
    expect(credentialArgs(argv, command).matches({ subcommand: ["list"] })).toBe(true);
    expect(credentialArgs(argv).matches({ subcommand: ["list"] })).toBe(false);
  }
  expect(credentialArgs(["--output.format", "list"], command).matches({ subcommand: ["list"] })).toBe(false);
  for (const lead of [["--"], ["site"], ["--a."], ["--a..b"], ["--.b"], ["--site", "--site="], ["--json", "--json"]]) {
    await expect(registerCredential("fixture", { id: "invalid", name: "错误声明", login,
      provides: { commands: [{ name: "checkcli", lead }] } }, () => ({}), app)).rejects.toThrow(/全局选项/);
  }
  app.db.close();
});

it("可能的子命令供分流使用，只读和资源判断使用确定的解释", () => {
  const match = { subcommand: ["show"] };
  const scope = { match, key: "project:{option.project}" };
  const lead = ["--site=", "--json"];
  const args = ["--site", "demo", "--json", "show", "--project", "sample"];
  const parsed = credentialArgs(args, { resource: [scope] });
  expect(parsed.possible(match)).toBe(true);
  expect(parsed.matches(match)).toBe(false);
  expect(parsed.resourceConflict).toBe(true);
  expect(parsed.resource).toBeUndefined();
  const known = credentialArgs(args, { lead, resource: [scope] });
  expect(known.matches(match)).toBe(true);
  expect(known.matches({ ...match, options: { site: "demo", json: true, verbose: false } })).toBe(true);
  expect(known.resource).toBe("project:sample");
  expect(credentialArgs(args, { resource: [{ match: {}, key: "all" }, scope] }).resource).toBe("all");
  expect(credentialArgs(args.slice(0, 4), { resource: [scope] }).resourceConflict).toBeFalsy();
  expect(credentialArgs(args, { subcommand: ["show"] }).matches({ options: { project: true } })).toBe(false);
  expect(credentialArgs(args, { subcommand: ["show"] }).matches({ args })).toBe(true);
  expect(credentialArgs(["--site", "--json", "show"], { lead }).matches(match)).toBe(false);
  expect(credentialArgs(["--site=", "show"], { lead }).matches(match)).toBe(false);
  expect(credentialArgs(["-", "show"]).matches(match)).toBe(false);
  expect(credentialArgs(["show", "--", "--project", "sample"], { resource: [scope] }).resource).toBeUndefined();
  expect(credentialArgs(["--", "--site", "show"], { lead }).possible(match)).toBe(false);
  expect(credentialArgs(["show", "--json=false"]).matches({ options: { json: true } })).toBe(true);
});
