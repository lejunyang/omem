import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commandGateDir, decideCommandCard } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { setOperationFact } from "../../../../src/kernel/agent/commands/operation-facts.ts";
import { createRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { auditLog } from "../../../../src/kernel/identity/permissions.ts";
import { acpPermission } from "../../../../src/kernel/agent/acp/acp-permission.ts";
import { beginCommandTurn } from "../../../../src/kernel/tools/tokens.ts";
import { listAsks } from "../../../../src/kernel/asks/asks.ts";
import { prepareRun, protectedCommandsNote } from "../../../../src/kernel/agent/run/runner.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

const posixIt = it.runIf(process.platform !== "win32");
// A command the owner protects (security.protectedCommands); the fixture prints what it got.
const tool = "sample-cli";
let app: Awaited<ReturnType<typeof testApp>>, server: Awaited<ReturnType<typeof startServer>>;
let token: string, runId: string, home: string;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "omem-protected-run-home-")));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("OPENAI_API_KEY", "sk-not-for-commands");
  app = await testApp();
  runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
  token = issueToolToken({ actor: "agent", commandHomeUser: "owner", userId: "owner", runId, spaceId: "personal", spaces: null, tools: new Set(["run_protected_command", "report_command_trouble"]) });
  app.config.security.protectedCommands = [{ name: tool, state: [], loginEnv: [] }];
  commandGateDir(app);
  const bin = join(app.home, "bin-fixtures");
  mkdirSync(bin);
  writeFileSync(join(bin, tool), `#!/usr/bin/env node
let input = "";
process.stdin.on("data", d => input += d).on("end", () => {
  if (process.argv[2] === "fail") { process.stderr.write("error: not logged in\\n"); process.exit(4); }
  if (process.argv[2] === "sleep") { setTimeout(() => {}, 60_000); return; }
  process.stdout.write(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, key: process.env.OPENAI_API_KEY ?? null }));
});
`, { mode: 0o755 });
  writeFileSync(join(bin, "plain-tool"), "#!/bin/sh\necho plain\n", { mode: 0o755 });
  vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});
afterEach(async () => {
  await revokeToolToken(token); vi.unstubAllEnvs();
  await server.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
});

const runTool = async (a: Record<string, unknown>) => callTool((await toolContextForToken(app, token))!, "run_protected_command", { command: tool, ...a });

it("访客通过命令垫片读本人登录，ACP 的一次批准只交给本轮垫片；参数和输出照常记在运行里，审计不留", async () => {
  const drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }),
    provides: { commands: [{ name: tool, readOnly: [{ subcommand: ["get"] }] }] } });
  const guestSpec = "help-desk";
  const input = { guestSpec, senderId: "ou_guest", senderName: "小林", chatId: "oc_duty" };
  const spec = saveAgentSpec(app, { name: guestSpec, description: "答疑", prompt: "查资料。", tools: ["run_protected_command"],
    guest: { allow: [{ command: tool }] } }, "user");
  runId = (await createRun(app, { userId: "owner", kind: "guest", spaceId: "personal", title: "访客答疑", input })).id;
  await revokeToolToken(token);
  token = issueToolToken({ actor: "agent", role: "guest", spec: guestSpec, commandHomeUser: null, userId: "owner", runId,
    spaceId: "personal", spaces: [], tools: new Set(spec.tools) });
  const finish = beginCommandTurn(token);
  const guardedDir = commandGateDir(app)!;
  const exe = join(app.home, "bin-fixtures", tool);
  writeFileSync(join(home, "fixture-login"), "sample-owner");
  if (process.platform === "win32") writeFileSync(exe + ".cmd", '@type "%USERPROFILE%\\fixture-login"\r\n');
  else writeFileSync(exe, '#!/bin/sh\ncat "$HOME/fixture-login"\n', { mode: 0o755 });
  const key = "sample-guest-parameter";
  const permission = (name: string) => acpPermission({ sessionId: "guest", toolCall: { toolCallId: "sample", kind: "execute", title: name + " edit " + key,
    rawInput: { command: [name, "edit", key] } }, options: [{ kind: "allow_once", optionId: "yes", name: "批准" },
      { kind: "reject_once", optionId: "no", name: "拒绝" }] }, { app, token, backend: "fixture", cwd: home, guardedDir, writable: false });
  try {
    expect((await runTool({ args: ["get", key], cwd: home })).text).toContain("sample-owner");
    expect((await runTool({ command: "plain-tool", args: [key] })).text).toContain("访客模式下这条命令不可用");
    expect((await permission("plain-tool")).optionId).toBe("no");
    expect((await permission(exe)).optionId).toBe("no");
    const pending = permission(tool);
    await vi.waitFor(async () => expect(await listAsks(app, { runId })).toHaveLength(1));
    await decideCommandCard(app, { askId: (await listAsks(app, { runId }))[0].id }, true, "owner");
    expect(await pending).toMatchObject({ optionId: "yes", message: expect.not.stringContaining(key) });
    expect((await runTool({ args: ["edit", key], cwd: home })).text).toContain("sample-owner");
    expect(await listAsks(app, { runId })).toHaveLength(1);
    const logged = (await auditLog(app)).filter(e => e.action === "credentials.command");
    expect(logged.map(e => e.detail.decision)).toEqual(["allow", "deny", "deny", "deny", "allow"]);
    expect((await runEvents(app, runId)).find(e => e.type === "tool-write")!.data).toMatchObject({ name: "run_protected_command", args: { args: ["get", key] }, result: expect.stringContaining("sample-owner") });
    expect(JSON.stringify(await auditLog(app))).not.toMatch(/sample-owner|sample-guest-parameter/);
  } finally { finish!(); drop(); }
});

posixIt("运行登记的命令：经本轮的命令入口执行，参数、stdin、cwd 原样传过去，后端的密钥不给命令", async () => {
  const out = await runTool({ args: ["list", "--json", "a b"], stdin: "输入", cwd: home });
  expect(out.isError, out.text).toBe(false);
  expect(out.text).toMatch(/^退出码 0/);
  const printed = JSON.parse(out.text.split("stdout：\n")[1]);
  expect(printed).toEqual({ args: ["list", "--json", "a b"], cwd: home, input: "输入", key: null });
});

posixIt("命令失败时带回退出码和 stderr，末尾有 omem 的提示，之后能照常报告原因", async () => {
  const out = await runTool({ args: ["fail"] });
  expect(out.text).toMatch(/^退出码 4/);
  expect(out.text).toContain("error: not logged in");
  expect(out.text).toContain("[omem] 这条命令失败了");
  const reported = await callTool((await toolContextForToken(app, token))!, "report_command_trouble", { command: tool, args: ["fail"], kind: "no_login", why: "输出写着 not logged in" });
  expect(reported.isError, reported.text).toBe(false);
  expect(reported.text).not.toContain("omem 没看到");
});

posixIt("命令规则拒绝时不执行，结果里是 omem 的说明", async () => {
  app.config.security.operationRules = [{ id: "deny-sample", enabled: true, revision: 1, match: { kind: "command", executable: tool }, action: "deny" }];
  commandGateDir(app);
  const out = await runTool({ args: ["list"] });
  expect(out.text).not.toMatch(/^退出码 0/);
  expect(out.text).not.toContain("\"args\"");
  expect(out.text).toContain("[omem]");
});

posixIt("超时就停掉命令", async () => {
  const out = await runTool({ args: ["sleep"], timeout_sec: 1 });
  expect(out.text).toMatch(/^超过 1 秒没结束，已停止/);
});

it("没登记的命令、带路径的程序名和不存在的目录都不执行", async () => {
  expect((await runTool({ command: "plain-tool", args: [] })).text).toContain("不是 omem 登记的受保护命令，用你自己的终端运行。经这个工具运行的是：sample-cli");
  expect((await runTool({ command: "/usr/bin/sample-cli", args: [] })).text).toContain("只写程序名");
  expect((await runTool({ args: [], cwd: join(home, "missing") })).text).toContain("cwd 不存在");
  expect((await runTool({ args: [], cwd: "relative" })).text).toContain("绝对路径");
});

it("在终端里被拒绝后报告成沙箱问题：omem 没看到这次执行，告诉它改用这个工具", async () => {
  const out = await callTool((await toolContextForToken(app, token))!, "report_command_trouble", { command: tool, args: ["list"], kind: "sandbox", target: tool, why: "[omem] 命令 sample-cli 受命令规则保护，这个环境里没有 omem 运行的令牌" });
  expect(out.isError, out.text).toBe(false);
  expect(out.text).toContain("run_protected_command");
  expect(out.text).not.toContain("omem 没有挡它");
});

it("有这个工具时，运行说明让后端用它运行，不再让它交给别的 Agent", () => {
  const note = protectedCommandsNote([tool], new Set(["run_protected_command", "run_agent"]));
  expect(note).toContain("用 omem 工具 run_protected_command 运行它们");
  expect(note).not.toContain("交给别的 Agent");
});

it("只授给能用本机终端、终端却执行不了登记命令的后端（豆包命令行），运行说明也这样写", async () => {
  for (const transport of ["doubao-cli", "acp"] as const) {
    const profile = agentProfileSchema.parse({ id: "fixture", transport, command: process.execPath });
    const prep = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", runId, profile });
    try {
      expect(prep.tools.has("run_protected_command")).toBe(transport === "doubao-cli");
      if (transport === "doubao-cli") expect(prep.system).toContain(`内部命令行（${tool}）：这个后端的终端执行不了`);
    } finally { await revokeToolToken(prep.token); }
  }
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "doubao-cli", command: process.execPath });
  for (const limit of [{ boardAccess: "read" as const }, { boardAccess: "write" as const }, { investigationTools: ["search"] },
    { replay: { view: {}, tools: ["search"] } }, { denyTools: ["run_protected_command"] }]) {
    const narrow = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", runId, profile, ...limit });
    try {
      expect(narrow.tools.has("run_protected_command"), JSON.stringify(limit)).toBe(false);
      expect(narrow.system).not.toContain(`内部命令行（${tool}）`);
    } finally { await revokeToolToken(narrow.token); }
  }
  app.config.security.protectedCommands = [];
  const prep = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", runId, profile });
  try { expect(prep.tools.has("run_protected_command")).toBe(false); } finally { await revokeToolToken(prep.token); }
});

posixIt("云端运行只跑插件登记为只读的调用：命中 readOnly 或 readOnlyCall 答是的执行，其余和本人登记的命令都不执行", async () => {
  const bin = join(app.home, "bin-fixtures");
  writeFileSync(join(bin, "remote-cli"), "#!/bin/sh\necho ran \"$@\"\n", { mode: 0o755 });
  const drop = await registerCredential("fixture", { id: "remote", name: "示例平台", login: async () => ({ user: "demo" }), provides: { commands: [{
    name: "remote-cli", readOnly: [{ subcommand: ["list"] }],
    readOnlyCall: (call) => call.argv[0] === "query" && call.argv.includes("--select"),
  }] } }, () => ({}), app);
  commandGateDir(app);
  const cloud = async () => ({ ...(await toolContextForToken(app, token))!, via: "cloud-http" as const });
  const call = async (command: string, args: string[]) => callTool(await cloud(), "run_protected_command", { command, args });
  try {
    expect((await call("remote-cli", ["list", "--all"])).text).toContain("ran list --all");
    expect((await call("remote-cli", ["query", "--select"])).text).toContain("ran query --select");
    for (const [command, args] of [["remote-cli", ["delete", "x"]], ["remote-cli", ["query", "--update"]], [tool, ["list"]]] as const) {
      const out = await call(command, [...args]);
      expect(out.text, out.text).toContain("云端运行经这个工具只能跑只读命令，没有执行");
      expect(out.text).not.toContain("ran ");
    }
  } finally { drop(); }
});


posixIt("云端工具按本人认定放行只读调用，写认定覆盖静态只读声明", async () => {
  const plugin = "fixture:remote", name = "remote-cli";
  writeFileSync(join(app.home, "bin-fixtures", name), "#!/bin/sh\necho ran \"$@\"\n", { mode: 0o755 });
  const drop = await registerCredential("fixture", { id: "remote", name: "示例平台", login: async () => ({ user: "demo" }), provides: { commands: [{
    name, readOnly: [{ subcommand: ["list"] }],
    describe: call => ({ op: call.argv[0]!, effect: "unknown", lendable: !call.argv.includes("--profile") }),
  }] } }, () => ({}), app);
  const cloud = { ...(await toolContextForToken(app, token))!, via: "cloud-http" as const };
  const call = (args: string[]) => callTool(cloud, "run_protected_command", { command: name, args });
  try {
    await setOperationFact(app, "owner", { plugin, op: "query", effect: "read" });
    await setOperationFact(app, "owner", { plugin, op: "list", effect: "write" });
    expect((await call(["query"])).text).toContain("ran query");
    expect(JSON.stringify(await runEvents(app, runId))).toContain("按本人的认定：只读（query）");
    for (const args of [["list"], ["query", "--profile", "other"]])
      expect((await call(args)).text).toContain("云端运行经这个工具只能跑只读命令，没有执行");
  } finally { drop(); }
});
