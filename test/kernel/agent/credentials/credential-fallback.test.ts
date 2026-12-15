import { name, kind, args, resource, app, server, token, runId, ownerHome, drop, linuxSandbox, check, verify, hold, gate, wrapper, setDrop } from "./execution-fixture.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { accountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { commandGateDir } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { UNKNOWN_FALLBACK_LIMIT, credentialExecution } from "../../../../src/kernel/agent/credentials/credential-execution.ts";
import { knownAccess } from "../../../../src/kernel/agent/credentials/credential-access.ts";
import { credentialHold, registerCredential, setCredentialSharing } from "../../../../src/kernel/agent/credentials/credentials.ts";
import { issueToolToken, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { all, run } from "../../../../src/core/db.ts";
import { executedCommands } from "../../../../src/kernel/agent/commands/command-record.ts";
import { endActing, setActing } from "../../../../src/loops/rules/acting.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";

const unknownText = "viewer account cannot inspect project 123";
const examples = () => all<{ kind: string; evidence: string }>(app.db, "select * from learned_command_troubles");
const fallbackAudits = () => all(app.db, "select * from audit_events where action='credentials.command' and json_extract(detail,'$.reason') like '%原因未识别%' ");
function ownerFailure(text: string) {
  mkdirSync(join(ownerHome, ".sample"), { recursive: true });
  writeFileSync(join(ownerHome, ".sample", "fixture-unknown"), text);
}
async function unknownOutcome(text = unknownText, argv = args, code = 9, auth = token) {
  return (await server.inject({ method: "POST", url: "/api/credentials/outcome", headers: { authorization: "Bearer " + auth },
    payload: { command: name, args: argv, code, output: "member preview\n" + text + "\n", stdout: Buffer.from("member preview\n").toString("base64"),
      stderr: Buffer.from(text + "\n").toString("base64") } })).json();
}
function readyUnknown() {
  app.config.credentials.ownerFallback = true;
  hold("reader", "self");
}

it.skipIf(!linuxSandbox)("直接执行的认不出失败：本人成功后交回本人结果并学到；下次已认出，只执行本人那一次", async () => {
  readyUnknown();
  const dir = join(accountHome(app, "reader"), ".sample");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fixture-unknown"), unknownText);
  const first = await gate();
  expect(first.execution.code).toBe(0);
  expect(first.notice).toContain("原因没认出来");
  expect(examples()).toMatchObject([{ kind: "denied", evidence: "本人的登录原样重跑成功" }]);
  expect(knownAccess(app, kind, resource, "reader")?.allowed).toBe(0);
  expect(knownAccess(app, kind, resource, "owner")?.allowed).toBe(1);
  const statuses = () => all<{ data: string }>(app.db, "select data from run_events where run_id=? and data like '%发起人自己的登录%'", runId);
  expect(statuses()).toHaveLength(1);
  verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true });
  expect((await gate()).execution.code).toBe(0);
  expect(statuses()).toHaveLength(1);
});

it("垫片结果上报：认不出的失败回闸门用本人成功的结果取证，不再执行成员的命令", async () => {
  readyUnknown();
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(0);
  expect(out.notice).toContain("原因没认出来");
  expect(out.notice).toContain("主人");
  expect(examples()).toMatchObject([{ kind: "denied", evidence: "本人的登录原样重跑成功" }]);
  expect(all(app.db, "select * from command_trouble_reports")).toHaveLength(0);
  expect(fallbackAudits()).toHaveLength(1);
  // The member's own failure stays on the run event, so a failure nobody recognized can still be read later.
  const retried = all<{ data: string }>(app.db, "select data from run_events where run_id=? and data like '%原因未识别%'", runId);
  expect(JSON.parse(retried[0].data).failed).toContain(unknownText.trim().slice(-40));
  expect(JSON.parse(fallbackAudits()[0].detail as string).failed).toBeUndefined();
  const next = await unknownOutcome();
  expect(next.reason).toBe("denied");
  expect(next.retryUnknown).toBeUndefined();
  expect(next.retryDenied).toBe(true);
  verify.mockResolvedValueOnce({ allowed: true, verifiedRead: true });
  expect((await gate(args, { retryDenied: true })).execution.code).toBe(0);
  expect(fallbackAudits()).toHaveLength(1);
});

it.each([unknownText.replace("123", "987"), "the backend is temporarily unavailable"])("本人也失败：保留成员的原始输出，只有不同失败才补说明（%s）", async text => {
  readyUnknown(); ownerFailure(text);
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution).toEqual({ code: 9, stdout: Buffer.from("member preview\n").toString("base64"), stderr: Buffer.from(unknownText + "\n").toString("base64") });
  expect(!!out.notice).toBe(text !== unknownText.replace("123", "987"));
  if (out.notice) expect(out.notice).toContain("也没查到");
  expect(executedCommands(runId, name, args)[0].holder).toBe("reader");
  expect(examples()).toHaveLength(0);
  expect(credentialHold(app, "reader", kind).state).toBe("logged-in");
});

it.each(["unknown option --bad", "unknown command inspect", "unknown flag --bad", "usage: acme show", "missing required parameter", "required option --id", "invalid argument project", "未知命令", "未知选项", "缺少参数"])("用法错误直接交回，不重跑：%s", async text => {
  readyUnknown();
  expect((await unknownOutcome(text)).retryUnknown).toBeUndefined();
  expect(fallbackAudits()).toHaveLength(0);
});

it("同一组参数只试一次，每次运行至多试五条不同命令；失败不标过期", async () => {
  readyUnknown(); ownerFailure(unknownText);
  for (let i = 0; i < UNKNOWN_FALLBACK_LIMIT; i++) {
    const argv = ["show", "--project", "sample-" + i];
    expect(await unknownOutcome(unknownText, argv)).toMatchObject({ retryUnknown: true });
    expect((await gate(argv, { retryUnknown: true })).execution.code).toBe(9);
    expect((await unknownOutcome(unknownText, argv)).retryUnknown).toBeUndefined();
  }
  expect((await unknownOutcome(unknownText, ["show", "--project", "sixth"])).retryUnknown).toBeUndefined();
  expect(fallbackAudits()).toHaveLength(UNKNOWN_FALLBACK_LIMIT);
  expect(credentialHold(app, "reader", kind).state).toBe("logged-in");
  expect(examples()).toHaveLength(0);
});

it("写操作、退出码零、act_as 和访客不做未知失败重查", async () => {
  readyUnknown();
  expect((await unknownOutcome(unknownText, ["edit", "--project", "sample"])).retryUnknown).toBeUndefined();
  expect((await unknownOutcome(unknownText, args, 0)).retryUnknown).toBeUndefined();
  expect(() => setActing(app, runId, "reader")).toThrow("只有本人");
  const rule = createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "代成员查询" });
  const auth = issueToolToken({ userId: "owner", runId: rule.id, commandHomeUser: "reader", actor: "agent",
    spaceId: "personal-reader", spaces: ["personal-reader"], tools: new Set() });
  setActing(app, rule.id, "reader", true);
  try {
    const outcome = await unknownOutcome(unknownText, args, 9, auth);
    expect(outcome.unrecognized).toBe(true);
    expect(outcome.retryUnknown).toBeUndefined();
    expect(executedCommands(rule.id).at(-1)?.holder).toBe("reader");
  } finally { endActing(rule.id); revokeToolToken(auth); }
  run(app.db, "update runs set kind='guest' where id=?", runId);
  expect((await unknownOutcome()).retryUnknown).toBeUndefined();
  expect(fallbackAudits()).toHaveLength(0);
});

it.each(["failed", "ok"] as const)("插件明确说 %s 时尊重插件，不重跑", async reason => {
  readyUnknown(); drop();
  setDrop(registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], outcome: () => ({ reason }) }] } }, () => ({}), app));
  expect((await unknownOutcome()).retryUnknown).toBeUndefined();
  expect(fallbackAudits()).toHaveLength(0);
});

it.each(["expired", "missing"] as const)("本人成功、检查成员登录是 %s：学到登录失效，提醒带上成功结果", async state => {
  readyUnknown();
  check.mockResolvedValue({ state });
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(0);
  expect(examples()).toMatchObject([{ kind: state === "missing" ? "unauthenticated" : "expired" }]);
  expect(credentialHold(app, "reader", kind).state).toBe("expired");
  const notices = all<{ body: string }>(app.db, "select body from notifications where user_id='reader'");
  expect(notices.some(n => n.body.includes('结果：') && n.body.includes('sample'))).toBe(true);
  expect(notices.some(n => n.body.includes('先把这次没查到'))).toBe(false);
});

it("登录检查失败只交回本人成功的结果，不学、不标过期", async () => {
  readyUnknown(); check.mockRejectedValue(new Error("unavailable"));
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  expect((await gate(args, { retryUnknown: true })).execution.code).toBe(0);
  expect(examples()).toHaveLength(0);
  expect(credentialHold(app, "reader", kind).state).toBe("logged-in");
});

it("本人登录中途不可用时保留成员结果", async () => {
  readyUnknown();
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  await setCredentialSharing(app, "owner", kind, { scope: "self", members: [] });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(9);
  expect(out.notice).toBeUndefined();
  expect(examples()).toHaveLength(0);
});

it("真实垫片将认不出的失败换成本人的成功输出，不先泄出成员的预览", async () => {
  hold("reader", "self"); drop();
  // Switch on fallback only after the wrapper's own command finished, exercising its outcome/reentry path.
  setDrop(registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check, precheck: verify,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], state: [".sample"], resource: [{ key: "project:{option.project}", match: {} }],
      outcome: call => { if (call.holder === "reader") app.config.credentials.ownerFallback = true; return null; } }] } }, () => ({}), app));
  const out = await wrapper(token, "unknown");
  expect(out.code).toBe(0);
  expect(out.stdout).not.toContain("member preview");
  expect(out.stderr.toString()).toContain("原因没认出来");
  expect(examples()).toHaveLength(1);
});


it("本人重跑被中止时保留成员的输出与退出码", async () => {
  readyUnknown();
  const argv = [...args, "--hang"];
  expect(await unknownOutcome(unknownText, argv)).toMatchObject({ retryUnknown: true });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 250);
  try {
    const { credentialCommand } = await import("../../../../src/kernel/agent/credentials/credential-outcome.ts");
    const out = await credentialExecution(toolContextForToken(app, token)!, credentialCommand(name, argv)!, argv,
      () => true, controller.signal, false, app.home, false, true);
    expect(out && "execution" in out && out.execution?.code).toBe(9);
    expect(out && "notice" in out && out.notice).toBeFalsy();
    expect(examples()).toHaveLength(0);
  } finally { clearTimeout(timer); }
});

it("未提供登录检查时仍交回本人成功结果，不学", async () => {
  readyUnknown(); drop();
  setDrop(registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }),
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }] }] } }, () => ({}), app));
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  expect((await gate(args, { retryUnknown: true })).execution.code).toBe(0);
  expect(examples()).toHaveLength(0);
});

it("本人退出码零但插件认成拒绝时保留成员失败，不学", async () => {
  readyUnknown(); drop();
  setDrop(registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], outcome: c => c.holder === "owner" ? { reason: "denied" } : null }] } }, () => ({}), app));
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  const out = await gate(args, { retryUnknown: true });
  expect(out.execution.code).toBe(9);
  expect(out.notice).toContain("也没查到");
  expect(examples()).toHaveLength(0);
});

it.skipIf(!linuxSandbox).each([undefined, unknownText, "backend service unavailable"])("执行器垫片上报未知失败，宿主成功替换或保留原始失败（%s）", async ownerProblem => {
  hold("reader", "self"); drop();
  const state = join(accountHome(app, "reader"), ".sample");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "fixture-unknown"), unknownText);
  setDrop(registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check, precheck: verify,
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }], state: [".sample"], resource: [{ key: "project:{option.project}", match: {} }],
      outcome: call => { if (call.holder === "reader") app.config.credentials.ownerFallback = true; return null; } }] } }, () => ({}), app));
  const { agentProfileSchema } = await import("../../../../src/core/config.ts");
  const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/sh" });
  const boxed = issueToolToken({ actor: "agent", userId: "reader", commandHomeUser: "reader", runId, spaceId: "personal-reader", spaces: [], tools: new Set(),
    commandSandbox: { profile, workspace: { ro: [], rw: [] } } });
  commandGateDir(app, true);
  if (ownerProblem) ownerFailure(ownerProblem);
  try {
    const out = await wrapper(boxed, "", true);
    if (ownerProblem) {
      expect(out.code, out.stderr.toString()).toBe(9);
      expect(out.stdout).toBe("member preview\n");
      expect(out.stderr.toString()).toContain(unknownText);
      expect(out.stderr.toString()).not.toContain("原因没认出来");
      expect(out.stderr.toString().includes("也没查到")).toBe(ownerProblem !== unknownText);
      expect(examples()).toHaveLength(0);
    } else {
      expect(out.code, out.stderr.toString()).toBe(0);
      expect(out.stdout).not.toContain("member preview");
      expect(out.stderr.toString()).toContain("原因没认出来");
      expect(examples()).toHaveLength(1);
    }
  } finally { revokeToolToken(boxed); }
});


it("检查确认短令牌过期时也学到 expired，先自动续签，不先催成员重新登录", async () => {
  readyUnknown(); drop();
  check.mockResolvedValue({ state: "expired" });
  setDrop(registerCredential("fixture", { id: "account", name: "示例账号", login: async () => ({ user: "demo" }), check,
    refresh: async () => ({ expiresAt: Date.now() + 60_000 }),
    provides: { commands: [{ name, readOnly: [{ subcommand: ["show"] }] }] } }, () => ({}), app));
  expect(await unknownOutcome()).toMatchObject({ retryUnknown: true });
  expect((await gate(args, { retryUnknown: true })).execution.code).toBe(0);
  expect(examples()).toMatchObject([{ kind: "expired" }]);
  expect(credentialHold(app, "reader", kind).error).toContain("正在重试续签");
  expect(all(app.db, "select * from notifications where user_id='reader'")).toHaveLength(0);
});
