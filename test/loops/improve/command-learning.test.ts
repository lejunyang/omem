import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CredentialDef } from "../../../packages/plugin-sdk/credential.ts";
import { createAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { accountHome } from "../../../src/kernel/agent/accounts/accounts.ts";
import { commandGateDir } from "../../../src/kernel/agent/commands/command-gate.ts";
import { cancelPluginChangeAsks, decisiveExcerpt, deleteExample, learn, learnOwnerFallback, learnedExamples, learnedTrouble, linkPrefix, normalizeOutput, rememberReport } from "../../../src/loops/improve/command-learning.ts";
import { knownAccess } from "../../../src/kernel/agent/credentials/credential-access.ts";
import { credentialOutcome } from "../../../src/kernel/agent/credentials/credential-outcome.ts";
import { registerCredential, stopCredentialLogins } from "../../../src/kernel/agent/credentials/credentials.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

// A command line whose refusals the plugin does not recognize: plain text around a JSON preview, the reason in a
// message with ids that change every time, and an apply link in a field nobody declared.
const name = "learn-cli", kind = "fixture:account";
const read = ["show", "--project", "sample"];
const denied = (space: number, request: string, id: number) =>
  `✗ HTTP 400\n{\n  "code": 40003,\n  "msg": "you are not a member of space ${space} (request ${request})",\n  "approval_url": "https://apply.example.test/flow/form?id=${id}"\n}\n`;
const why = "输出写着 \"you are not a member of space 7781\"";
let app: Awaited<ReturnType<typeof testApp>>, server: Awaited<ReturnType<typeof startServer>>;
let token: string, runId: string, ownerHome: string, drop: () => void;
const precheck = vi.fn<NonNullable<CredentialDef["precheck"]>>();

beforeEach(async () => {
  ownerHome = mkdtempSync(join(tmpdir(), "command-learning-owner-"));
  vi.stubEnv("HOME", ownerHome);
  vi.stubEnv("USERPROFILE", ownerHome);
  app = await testApp();
  await createUser(app, { id: "reader", name: "用户" });
  mkdirSync(accountHome(app, "reader"), { recursive: true });
  await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values('reader',?,'logged-in',?)", kind, JSON.stringify({ scope: "self" }));
  runId = (await createRun(app, { kind: "ask", spaceId: "personal-reader", title: "示例", input: {}, userId: "reader" })).id;
  token = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set(["report_command_trouble"]) });
  precheck.mockReset().mockResolvedValue({ allowed: true, verifiedRead: true });
  drop = await registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "x" }), precheck,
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
  stopCredentialLogins(); await revokeToolToken(token); drop(); vi.unstubAllEnvs();
  await server.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true });
  rmSync(ownerHome, { recursive: true, force: true });
});

/** What the command wrapper sends when a command it ran on the member's own login ends. */
async function outcome(args: string[], code: number, output: string) {
  const r = await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + token }, payload: { command: name, args, code, output } });
  return r.json();
}
const report = async (args: string[], extra: Record<string, unknown> = {}) =>
  callTool((await toolContextForToken(app, token))!, "report_command_trouble", { command: name, args, kind: "denied", why, ...extra });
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
  expect(await outcome(read, 1, denied(7781, "9f3a2b1c7d", 42))).toMatchObject({ retryUnknown: true });
  const out = await report(read, { apply_url: "https://apply.example.test/flow/form?id=42" });
  expect(out.isError, out.text).toBe(false);
  expect(out.text).toContain("\"ok\":true");
  expect(await learned()).toMatchObject([{ kind: "denied", pattern: "you are not a member of space <n>", apply_prefix: "https://apply.example.test/flow/", disabled: 0 }]);
  expect(await pending()).toHaveLength(0);
  expect(await all(app.db, "select 1 from run_events where run_id = ? and data like '%omem 记下了一个例子%'", runId)).toHaveLength(1);
  // Next time: as if the plugin had said so — the denial with the link of this output, the lending path, a line for the agent.
  const args = ["show", "--project", "other"];
  const next = await outcome(args, 1, denied(9932, "abcdef0123", 77));
  expect(next).toMatchObject({ reason: "denied", applyUrl: "https://apply.example.test/flow/form?id=77" });
  expect(!!next.retryDenied).toBe(app.config.credentials.lending !== "off");
  expect(next.notice).toContain("按之前确认过的例子认出这是没有权限");
  expect(await knownAccess(app, kind, "project:other", "reader")).toMatchObject({ allowed: 0, apply_url: "https://apply.example.test/flow/form?id=77" });
  expect(await all(app.db, "select 1 from run_events where run_id = ? and data like '%按学到的例子认出：没有权限%'", runId)).toHaveLength(1);
  expect((await report(args)).text).toContain("已经按插件的判断处理");
  expect((await learned())[0]!.hits).toBe(1);
  // Never on a success.
  expect(await outcome(args, 0, denied(1, "abcdef0123", 1))).toEqual({});
});

it("没被证实的报告不学：没有之后的成功、超过一天、或别的登录同样被拒", async () => {
  // Nothing runs the command again on its own: what happens next is played below.
  app.config.credentials.lending = "off";
  await outcome(read, 1, denied(7781, "9f3a2b1c7d", 42));
  expect((await report(read)).isError).toBe(false);
  expect(await pending()).toHaveLength(1);
  expect(await learned()).toHaveLength(0);
  // A day later the owner's login succeeds: too late to say anything about that report.
  await run(app.db, "update command_trouble_reports set created_at = ?", new Date(Date.now() - 2 * 86_400_000).toISOString());
  await asOwner("{\"ok\":true}", 0);
  expect(await learned()).toHaveLength(0);
  // Fresh report, then the owner's login answers the same way: it was not about the member's login.
  const args = ["show", "--project", "two"];
  await outcome(args, 1, denied(7781, "9f3a2b1c7d", 42));
  await report(args);
  await asOwner(denied(5, "0123456789", 3), 1, args);
  await asOwner("{\"ok\":true}", 0, args);
  expect(await learned()).toHaveLength(0);
  // Something too generic to recognize again is never kept.
  const vague = ["show", "--project", "three"];
  await outcome(vague, 1, "✗ error 400\n");
  await report(vague, { why: "输出写着 error 400" });
  await asOwner("{\"ok\":true}", 0, vague);
  expect(await learned()).toHaveLength(0);
});

it("学到的没权限在别的登录上同样被拒两次就停用；本人删掉的不再用，同样的证据不会马上学回来", async () => {
  app.config.credentials.lending = "off";
  const example = { plugin: kind, program: name, words: "show", kind: "denied" as const, pattern: "you are not a member of space <n>", excerpt: "you are not a member of space 7781",
    apply_prefix: null, run_id: runId, created_at: new Date().toISOString() };
  const id = (await learn(app, example, "测试"))!;
  for (let i = 0; i < 2; i++) {
    expect((await outcome(read, 1, denied(i, "9f3a2b1c7d", 1))).reason).toBe("denied");
    expect((await asOwner(denied(i, "abcdef0123", 1))).reason).toBe("denied");
  }
  expect(await learned()).toMatchObject([{ misses: 2, disabled: 1 }]);
  expect((await outcome(read, 1, denied(3, "9f3a2b1c7d", 1))).reason).toBe("failed");

  // An owner deletion stays a tombstone even on fresh evidence days later.
  await run(app.db, "update learned_command_troubles set disabled=0, disabled_at=null, misses=0 where id=?", id);
  expect((await learnedExamples(app, "fixture")).examples).toHaveLength(1);
  await deleteExample(app, id);
  expect((await learnedExamples(app, "fixture")).examples).toHaveLength(0);
  const args = ["show", "--project", "again"];
  expect((await outcome(args, 1, denied(7781, "9f3a2b1c7d", 42))).reason).toBe("failed");
  await report(args);
  await asOwner("{\"ok\":true}", 0, args);
  expect((await learned())[0]!.disabled).toBe(1);
  await run(app.db, "update learned_command_troubles set disabled_at=?", new Date(Date.now() - 2 * 86_400_000).toISOString());
  const later = ["show", "--project", "later"];
  await outcome(later, 1, denied(7781, "9f3a2b1c7d", 42));
  await report(later);
  await asOwner("{\"ok\":true}", 0, later);
  expect((await learned())[0]!.disabled).toBe(1);
});

it("访客的运行不提供证据，也不留报告", async () => {
  app.config.credentials.lending = "off";
  const guest = (await createRun(app, { userId: "owner", kind: "guest", spaceId: "personal", title: "访客", input: {} })).id;
  await rememberReport(app, { plugin: kind, program: name, words: "show", kind: "denied", argsHash: "x", holder: "reader", runId: guest, output: denied(7781, "9f3a2b1c7d", 42), why });
  expect(await pending()).toHaveLength(0);
  await outcome(read, 1, denied(7781, "9f3a2b1c7d", 42));
  await report(read);
  await asOwner("{\"ok\":true}", 0, read, guest);
  expect(await learned()).toHaveLength(0);
  await asOwner("{\"ok\":true}", 0);
  expect(await learned()).toHaveLength(1);
});

it("同一个插件攒够例子也不发提议，保留例子与历史提议", async () => {
  for (let i = 1; i <= 5; i++)
    await learn(app, { plugin: kind, program: name, words: "show", kind: "expired", pattern: `session ticket expired ${"y".repeat(i)}`, excerpt: `session ticket expired ${i}`,
      apply_prefix: null, run_id: null, created_at: new Date().toISOString() }, "测试");
  expect(await listAsks(app, { userId: "owner", status: "pending" })).toHaveLength(0);
  expect(await all(app.db, "select * from command_trouble_proposals")).toHaveLength(0);
  expect((await learnedExamples(app, "fixture")).examples).toHaveLength(5);
  expect(await one(app.db, "select 1 from runs where kind='code'")).toBeUndefined();
});

it("启动取消挂着的旧提议，不删除历史数据或其他 ask", async () => {
  const ask = await createAsk(app, { runId: null, conversationId: null, userId: "owner", question: "修改插件？", options: [{ label: "同意" }], context: { handler: "command-trouble-learned" } });
  const other = await createAsk(app, { runId: null, conversationId: null, userId: "owner", question: "其他问题", options: [{ label: "同意" }], context: { handler: "other-question" } });
  await run(app.db, "insert into command_trouble_proposals(id,plugin,ask_id,examples,state,created_at,updated_at) values('old','fixture',?,'[]','asked',?,?)", ask.id, new Date().toISOString(), new Date().toISOString());
  await server.close();
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  expect((await getAsk(app, ask.id)).status).toBe("cancelled");
  expect((await getAsk(app, other.id)).status).toBe("pending");
  expect((await learnedExamples(app, "fixture")).proposal).toMatchObject({ state: "asked", askId: ask.id });
  await cancelPluginChangeAsks(app);
  expect(await all(app.db, "select * from command_trouble_proposals")).toHaveLength(1);
});

it("本人重跑的证据沿用抽取和规范化，重复证据不重复插入，删除的墓碑不学回来", async () => {
  const r = { plugin: kind, program: name, words: "show", kind: "denied" as const, holder: "reader", argsHash: "same", runId,
    why: "", output: "begin\nopaque service policy rejects viewer 123\n", stderr: "opaque service policy rejects viewer 123\n" };
  await learnOwnerFallback(app, r);
  expect(await learned()).toMatchObject([{ pattern: "opaque service policy rejects viewer <n>" }]);
  await learnOwnerFallback(app, { ...r, output: r.output.replace("123", "456"), stderr: r.stderr.replace("123", "456") });
  expect(await learned()).toHaveLength(1);
  const id = (await learned())[0]!.id;
  await deleteExample(app, id);
  await run(app.db, "update learned_command_troubles set disabled_at=?", new Date(Date.now() - 2 * 86_400_000).toISOString());
  await learnOwnerFallback(app, r);
  expect(await learned()).toMatchObject([{ disabled: 1 }]);
  await learnOwnerFallback(app, { ...r, output: "failed\n", stderr: "failed\n" });
  expect(await learned()).toHaveLength(1);
});

it("沙箱启动不了命令时本人的登录重跑成功，不当成发起人没权限：不学例子，学过的也不拿来认", async () => {
  const boxed = "bwrap: execvp /data/home/me/.local/bin/tool: No such file or directory\n";
  const r = { plugin: kind, program: name, words: "show", kind: "denied" as const, holder: "reader", argsHash: "same", runId,
    why: "", output: boxed, stderr: boxed };
  expect(await learnOwnerFallback(app, r)).toBeNull();
  await rememberReport(app, r);
  expect(await learned()).toHaveLength(0);
  expect(await all(app.db, "select * from command_trouble_reports")).toHaveLength(0);
  await learn(app, { plugin: kind, program: name, words: "", kind: "denied", pattern: normalizeOutput(boxed.trim()), excerpt: boxed.trim(),
    apply_prefix: null, run_id: runId, created_at: new Date().toISOString() }, "旧版本学到的");
  expect(await learnedTrouble(app, { plugin: kind, program: name, argsHash: "same", holder: "reader", runId, code: 1, output: boxed })).toBeNull();
});

it.each(["HTTP 429 Too Many Requests", '{"code":"RATE_LIMITED"}', '{"status":429}'])("限流不借登录、不学无权，报告也不能改判：%s", async output => {
  app.config.credentials.ownerFallback = true;
  const failure = await outcome(read, 1, output);
  expect(failure.reason).toBe("failed");
  expect(failure.retryUnknown).not.toBe(true);
  expect((await report(read)).text).toContain("限流");
  expect(await knownAccess(app, kind, "project:sample", "reader")).toBeUndefined();
  expect(await learned()).toHaveLength(0);
  expect(await pending()).toHaveLength(0);
  expect(await all(app.db, "select 1 from audit_events where action='credentials.command'")).toHaveLength(0);
});
