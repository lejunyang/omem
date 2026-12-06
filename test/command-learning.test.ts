import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CredentialDef } from "../packages/plugin-sdk/credential.ts";
import { answerAsk, getAsk, listAsks } from "../src/agents/asks.ts";
import { accountHome } from "../src/agents/accounts.ts";
import { commandGateDir } from "../src/agents/command-gate.ts";
import { decisiveExcerpt, deleteExample, learn, learnedExamples, linkPrefix, normalizeOutput, rememberReport } from "../src/agents/command-learning.ts";
import { knownAccess } from "../src/agents/credential-access.ts";
import { credentialOutcome } from "../src/agents/credential-outcome.ts";
import { registerCredential, stopCredentialLogins } from "../src/agents/credentials.ts";
import { createRun, getRun } from "../src/agents/runs.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../src/agents/tools.ts";
import { all, one, run } from "../src/core/db.ts";
import { getSpace } from "../src/core/spaces.ts";
import { createUser } from "../src/core/users.ts";
import { forgetPlugin, loadPlugins } from "../src/plugins/registry.ts";
import { startServer } from "../src/server/http.ts";
import { testApp } from "./helpers.ts";

// A command line whose refusals the plugin does not recognize: plain text around a JSON preview, the reason in a
// message with ids that change every time, and an apply link in a field nobody declared.
const name = "learn-cli", kind = "fixture:account";
const read = ["show", "--project", "sample"];
const denied = (space: number, request: string, id: number) =>
  `✗ HTTP 400\n{\n  "code": 40003,\n  "msg": "you are not a member of space ${space} (request ${request})",\n  "approval_url": "https://apply.example.test/flow/form?id=${id}"\n}\n`;
const why = "输出写着 \"you are not a member of space 7781\"";
let app: ReturnType<typeof testApp>, server: Awaited<ReturnType<typeof startServer>>;
let token: string, runId: string, ownerHome: string, drop: () => void;
const precheck = vi.fn<NonNullable<CredentialDef["precheck"]>>();

beforeEach(async () => {
  ownerHome = mkdtempSync(join(tmpdir(), "command-learning-owner-"));
  vi.stubEnv("HOME", ownerHome);
  vi.stubEnv("USERPROFILE", ownerHome);
  app = testApp();
  createUser(app, { id: "reader", name: "用户" });
  mkdirSync(accountHome(app, "reader"), { recursive: true });
  run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values('reader',?,'logged-in',?)", kind, JSON.stringify({ scope: "self" }));
  runId = createRun(app, { kind: "ask", spaceId: "personal-reader", title: "示例", input: {}, userId: "reader" }).id;
  token = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set(["report_command_trouble"]) });
  precheck.mockReset().mockResolvedValue({ allowed: true, verifiedRead: true });
  drop = registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "x" }), precheck,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], resource: [{ key: "project:{option.project}", match: {} }] }] } }, () => ({}), app);
  commandGateDir(app);
  // The owner's login answers whatever it is asked.
  const bin = join(app.home, "bin-fixtures");
  mkdirSync(bin);
  writeFileSync(join(bin, name), "#!/usr/bin/env node\nconsole.log(JSON.stringify({ args: process.argv.slice(2), ok: true }));\n", { mode: 0o755 });
  vi.stubEnv("PATH", bin + delimiter + process.env.PATH);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});
afterEach(async () => {
  stopCredentialLogins(); revokeToolToken(token); drop(); vi.unstubAllEnvs();
  await server.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true });
  rmSync(ownerHome, { recursive: true, force: true });
});

/** What the command wrapper sends when a command it ran on the member's own login ends. */
async function outcome(args: string[], code: number, output: string) {
  const r = await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token }, payload: { command: name, args, code, output } });
  return r.json();
}
const report = (args: string[], extra: Record<string, unknown> = {}) =>
  callTool(toolContextForToken(app, token)!, "report_command_trouble", { command: name, args, kind: "denied", why, ...extra });
const learned = () => all<{ id: string; kind: string; pattern: string; apply_prefix: string | null; disabled: number; misses: number; hits: number }>(app.db, "select * from learned_command_troubles");
const pending = () => all<{ id: string }>(app.db, "select id from command_trouble_reports");
/** Another login's run of the same command, as its outcome is judged. */
const asOwner = (output: string, code = 1, args = read, r = runId) => credentialOutcome(app, "owner", r, { command: name, args, code, output }, false);

it("excerpts: what the agent quoted, with ids, numbers and links blanked out; too generic is not kept", () => {
  const found = decisiveExcerpt(denied(7781, "9f3a2b1c7d", 42), why, "denied");
  expect(found?.pattern).toBe("you are not a member of space <n>");
  expect(normalizeOutput(denied(9932, "abcdef0123", 77))).toContain(found!.pattern);
  // No quote: the longest stretch of what the agent wrote that is in the output.
  expect(decisiveExcerpt("fatal: Repository access blocked by policy 12\n", "输出说 Repository access blocked by policy", "denied")?.pattern).toBe("repository access blocked by policy");
  // Nothing anchors it: the last line about permissions.
  expect(decisiveExcerpt("loading…\nrole viewer lacks permission write_doc on doc-778\n", "没权限", "denied")?.pattern).toBe("role viewer lacks permission write_doc on doc-<n>");
  expect(decisiveExcerpt("✗ error 400\nfailed\n", "输出写着 error 400", "denied")).toBeNull();
  expect(decisiveExcerpt("{\"msg\":\"没有权限\"}", "输出写着 没有权限", "denied")).toBeNull();
  expect(linkPrefix("https://apply.example.test/flow/form?id=42")).toBe("https://apply.example.test/flow/");
});

it("报告没权限、本人的登录兜底成功：记成例子；之后同样形状、不同 id 的输出不用报告直接认出，申请链接取新输出里的", async () => {
  app.config.credentials.ownerFallback = true;
  expect((await outcome(read, 1, denied(7781, "9f3a2b1c7d", 42))).reason).toBe("failed");
  const out = await report(read, { apply_url: "https://apply.example.test/flow/form?id=42" });
  expect(out.isError, out.text).toBe(false);
  expect(out.text).toContain("\"ok\":true");
  expect(learned()).toMatchObject([{ kind: "denied", pattern: "you are not a member of space <n>", apply_prefix: "https://apply.example.test/flow/", disabled: 0 }]);
  expect(pending()).toHaveLength(0);
  expect(all(app.db, "select 1 from run_events where run_id = ? and data like '%omem 记下了一个例子%'", runId)).toHaveLength(1);
  // Next time: as if the plugin had said so — the denial with the link of this output, the lending path, a line for the agent.
  const args = ["show", "--project", "other"];
  const next = await outcome(args, 1, denied(9932, "abcdef0123", 77));
  expect(next).toMatchObject({ reason: "denied", applyUrl: "https://apply.example.test/flow/form?id=77" });
  expect(!!next.retryDenied).toBe(app.config.credentials.lending !== "off");
  expect(next.notice).toContain("按之前确认过的例子认出这是没有权限");
  expect(knownAccess(app, kind, "project:other", "reader")).toMatchObject({ allowed: 0, apply_url: "https://apply.example.test/flow/form?id=77" });
  expect(all(app.db, "select 1 from run_events where run_id = ? and data like '%按学到的例子认出：没有权限%'", runId)).toHaveLength(1);
  expect((await report(args)).text).toContain("已经按插件的判断处理");
  expect(learned()[0]!.hits).toBe(1);
  // Never on a success.
  expect(await outcome(args, 0, denied(1, "abcdef0123", 1))).toEqual({});
});

it("没被证实的报告不学：没有之后的成功、超过一天、或别的登录同样被拒", async () => {
  // Nothing runs the command again on its own: what happens next is played below.
  app.config.credentials.lending = "off";
  await outcome(read, 1, denied(7781, "9f3a2b1c7d", 42));
  expect((await report(read)).isError).toBe(false);
  expect(pending()).toHaveLength(1);
  expect(learned()).toHaveLength(0);
  // A day later the owner's login succeeds: too late to say anything about that report.
  run(app.db, "update command_trouble_reports set created_at = ?", new Date(Date.now() - 2 * 86_400_000).toISOString());
  await asOwner("{\"ok\":true}", 0);
  expect(learned()).toHaveLength(0);
  // Fresh report, then the owner's login answers the same way: it was not about the member's login.
  const args = ["show", "--project", "two"];
  await outcome(args, 1, denied(7781, "9f3a2b1c7d", 42));
  await report(args);
  await asOwner(denied(5, "0123456789", 3), 1, args);
  await asOwner("{\"ok\":true}", 0, args);
  expect(learned()).toHaveLength(0);
  // Something too generic to recognize again is never kept.
  const vague = ["show", "--project", "three"];
  await outcome(vague, 1, "✗ error 400\n");
  await report(vague, { why: "输出写着 error 400" });
  await asOwner("{\"ok\":true}", 0, vague);
  expect(learned()).toHaveLength(0);
});

it("学到的没权限在别的登录上同样被拒两次就停用；本人删掉的不再用，同样的证据不会马上学回来", async () => {
  app.config.credentials.lending = "off";
  const example = { plugin: kind, program: name, words: "show", kind: "denied" as const, pattern: "you are not a member of space <n>", excerpt: "you are not a member of space 7781",
    apply_prefix: null, run_id: runId, created_at: new Date().toISOString() };
  const id = learn(app, example, "测试")!;
  for (let i = 0; i < 2; i++) {
    expect((await outcome(read, 1, denied(i, "9f3a2b1c7d", 1))).reason).toBe("denied");
    expect((await asOwner(denied(i, "abcdef0123", 1))).reason).toBe("denied");
  }
  expect(learned()).toMatchObject([{ misses: 2, disabled: 1 }]);
  expect((await outcome(read, 1, denied(3, "9f3a2b1c7d", 1))).reason).toBe("failed");

  // A fresh confirmation the next day may learn it again; the owner's delete is a tombstone until then.
  run(app.db, "update learned_command_troubles set disabled=0, disabled_at=null, misses=0 where id=?", id);
  expect(learnedExamples(app, "fixture").examples).toHaveLength(1);
  deleteExample(app, id);
  expect(learnedExamples(app, "fixture").examples).toHaveLength(0);
  const args = ["show", "--project", "again"];
  expect((await outcome(args, 1, denied(7781, "9f3a2b1c7d", 42))).reason).toBe("failed");
  await report(args);
  await asOwner("{\"ok\":true}", 0, args);
  expect(learned()[0]!.disabled).toBe(1);
  run(app.db, "update learned_command_troubles set disabled_at=?", new Date(Date.now() - 2 * 86_400_000).toISOString());
  const later = ["show", "--project", "later"];
  await outcome(later, 1, denied(7781, "9f3a2b1c7d", 42));
  await report(later);
  await asOwner("{\"ok\":true}", 0, later);
  expect(learned()[0]!.disabled).toBe(0);
});

it("访客的运行不提供证据，也不留报告", async () => {
  app.config.credentials.lending = "off";
  const guest = createRun(app, { kind: "guest", spaceId: "personal", title: "访客", input: {} }).id;
  rememberReport(app, { plugin: kind, program: name, words: "show", kind: "denied", argsHash: "x", holder: "reader", runId: guest, output: denied(7781, "9f3a2b1c7d", 42), why });
  expect(pending()).toHaveLength(0);
  await outcome(read, 1, denied(7781, "9f3a2b1c7d", 42));
  await report(read);
  await asOwner("{\"ok\":true}", 0, read, guest);
  expect(learned()).toHaveLength(0);
  await asOwner("{\"ok\":true}", 0);
  expect(learned()).toHaveLength(1);
});

it("同一个插件攒够三个例子：问本人一次；同意就在插件的仓库上发起编码交办，不合并", async () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "command-learning-repo-")));
  const dir = join(repo, "plugins", "learnplug");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: learnplug\nname: 示例插件\n");
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "add", "-A"], { cwd: repo });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "init"], { cwd: repo });
  await loadPlugins(app, [{ dir: join(repo, "plugins"), source: "data" }]);
  try {
    const example = (i: number) => ({ plugin: "learnplug:acct", program: "plug-cli", words: `get ${i}`, kind: "denied" as const, pattern: `missing role number ${"x".repeat(i)}`,
      excerpt: `missing role number ${i}`, apply_prefix: null, run_id: null, created_at: new Date().toISOString() });
    learn(app, example(1), "测试");
    learn(app, example(2), "测试");
    expect(listAsks(app, { userId: "owner", status: "pending" })).toHaveLength(0);
    learn(app, example(3), "测试");
    let ask: ReturnType<typeof listAsks>[number] | undefined;
    await vi.waitFor(() => { ask = listAsks(app, { userId: "owner", status: "pending" }).find(a => a.handler === "command-trouble-learned"); expect(ask).toBeTruthy(); });
    expect(ask!.question).toContain(repo);
    expect(ask!.options[0]!.label).toBe("让 Agent 改插件");
    // Not again while it waits, and the next example alone is not enough for another.
    learn(app, example(4), "测试");
    await new Promise((r) => setTimeout(r, 50));
    expect(listAsks(app, { userId: "owner", status: "pending" }).filter(a => a.handler === "command-trouble-learned")).toHaveLength(1);
    expect(learnedExamples(app, "learnplug").proposal).toMatchObject({ state: "asked", examples: 3 });
    await answerAsk(app, ask!.id, { by: "owner", choice: 0 });
    await vi.waitFor(() => expect(learnedExamples(app, "learnplug").proposal?.state).toBe("running"));
    const runIdOf = learnedExamples(app, "learnplug").proposal!.runId!;
    const code = getRun(app, runIdOf);
    expect(code.kind).toBe("code");
    expect(getSpace(app, code.spaceId!).rootPath).toBe(repo);
    expect(String(code.input.task)).toContain("plugins/learnplug");
    expect(String(code.input.task)).toContain("missing role number 2");
    expect(String(code.input.task)).toContain("不要合并");
    expect(getAsk(app, ask!.id).result).toContain(runIdOf);
  } finally {
    forgetPlugin("learnplug");
    rmSync(repo, { recursive: true, force: true });
  }
});

it("插件没有能改的仓库：只给例子的文字", async () => {
  for (let i = 1; i <= 3; i++)
    learn(app, { plugin: kind, program: name, words: "show", kind: "expired", pattern: `session ticket expired ${"y".repeat(i)}`, excerpt: `session ticket expired ${i}`,
      apply_prefix: null, run_id: null, created_at: new Date().toISOString() }, "测试");
  let ask: ReturnType<typeof listAsks>[number] | undefined;
  await vi.waitFor(() => { ask = listAsks(app, { userId: "owner", status: "pending" }).find(a => a.handler === "command-trouble-learned"); expect(ask).toBeTruthy(); });
  expect(ask!.question).toContain("没有加载");
  await answerAsk(app, ask!.id, { by: "owner", choice: 0 });
  await vi.waitFor(() => expect(getAsk(app, ask!.id).result).toContain("session ticket expired 2"));
  expect(learnedExamples(app, "fixture").proposal?.state).toBe("text");
  expect(one(app.db, "select 1 from runs where kind = 'code'")).toBeUndefined();
});
