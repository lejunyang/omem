import { mkdirSync, rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { agentProfileSchema, type AgentProfile } from "../../../src/core/config.ts";
import { run } from "../../../src/core/db.ts";
import { createUser, personalSpaceId, updateUser } from "../../../src/core/users.ts";
import { accountHome, memberAccountPlan, selectedMemberAccount } from "../../../src/kernel/agent/accounts/accounts.ts";
import { memberRunOrder } from "../../../src/kernel/agent/accounts/member-run-ai.ts";
import { noteRateLimit } from "../../../src/kernel/agent/accounts/quota.ts";
import { payerCandidates } from "../../../src/kernel/agent/accounts/space-payer.ts";
import { policySchema } from "../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { hostAccess, processAccessDigest, restoreAccount } from "../../../src/kernel/agent/host/host-access.ts";
import { policyScope } from "../../../src/kernel/agent/prompt/ai-policy.ts";
import { planSpaceWork } from "../../../src/kernel/agent/run/profiles.ts";
import type { PreparedRun } from "../../../src/kernel/agent/run/prepare.ts";
import { sessionKeys } from "../../../src/kernel/agent/session/live.ts";
import { accountOf, setSandboxSupportForTests } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { omemInstallDir } from "../../../src/kernel/agent/sandbox/mount-plan.ts";
import { issueToolToken, revokeToolToken } from "../../../src/kernel/tools/tokens.ts";
import { testApp } from "../../helpers.ts";

const member = "reader", spaceId = personalSpaceId(member);
const request = { role: "wiki-writer" as const, runId: null, spaceId, spaces: [spaceId], task: "整理材料", userId: member };
const profile = agentProfileSchema.parse({ id: "codex", command: process.execPath, transport: "acp", model: "local" });
let app: Awaited<ReturnType<typeof testApp>>;

beforeEach(async () => {
  app = await testApp();
  setSandboxSupportForTests({ ok: true, bwrap: "unused-fixture" });
  await createUser(app, { id: member, name: "小林" });
  Object.assign(app.config.agents, { default: profile.id, profiles: [profile], accountsDefault: "owner", accountIsolation: "prefer" });
  app.config.agents.members.order = [];
  app.config.credentials.lending = "auto";
});
afterEach(() => {
  setSandboxSupportForTests(undefined);
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

async function login() {
  mkdirSync(accountHome(app, member), { recursive: true });
  await run(app.db, "insert into kv(key,value) values(?,?)", "agent_account:" + member + ":" + profile.id, JSON.stringify({ state: "logged-in" }));
}

async function savedAccess(userId: string, backend: AgentProfile) {
  const account = accountOf(backend);
  const token = issueToolToken({ userId, actor: "agent", runId: null, spaceId, spaces: [spaceId], tools: new Set(),
    commandHomeUser: account?.userId ?? "owner", commandSandbox: account && { profile: backend, workspace: { ro: [], rw: [] } } });
  try {
    const saved = await hostAccess(app, token, backend);
    expect(saved?.digest).toBeTruthy();
    // The host record is JSON. Symbols on a selected profile disappear on restart.
    return JSON.parse(JSON.stringify(saved)) as NonNullable<typeof saved>;
  } finally { await revokeToolToken(token); }
}

it("成员未指定来源，额度未知时按后端设置沿用本机登录，收回后不再接回", async () => {
  const plan = await memberAccountPlan(app, member, profile);
  if (plan.kind !== "ready") throw new Error(plan.reason);
  expect(selectedMemberAccount(plan.profile)?.holder).toBe("owner");
  const saved = await savedAccess(member, plan.profile);
  expect(saved.use).toBeUndefined();
  const resume = () => restoreAccount(app, request, profile, saved, "wiki-write");
  expect((await savedAccess(member, await resume())).digest).toBe(saved.digest);
  app.config.agents.accountsDefault = "own";
  await expect(resume()).rejects.toThrow();
});

it("成员自己的登录接回后仍是原来的账号，停用成员后不再接回", async () => {
  await login();
  const plan = await memberAccountPlan(app, member, profile, true, false, "own");
  if (plan.kind !== "ready") throw new Error(plan.reason);
  const saved = await savedAccess(member, plan.profile);
  const resume = () => restoreAccount(app, request, profile, saved, "wiki-write");
  expect((await savedAccess(member, await resume())).digest).toBe(saved.digest);
  await updateUser(app, member, { disabled: true });
  await expect(resume()).rejects.toThrow();
});

it("同一成员同一后端更换登录令牌或目录后，旧进程不再匹配，托管记录不含登录值", async () => {
  await login();
  const plan = await memberAccountPlan(app, member, profile, true, false, "own");
  if (plan.kind !== "ready") throw new Error(plan.reason);
  const account = accountOf(plan.profile)!;
  account.env = { LOGIN_DIR: account.home, ACCESS_TOKEN: "fixture-first" };
  const saved = await savedAccess(member, plan.profile);
  expect(JSON.stringify(saved)).not.toContain("fixture-first");
  expect(JSON.stringify(saved)).not.toContain(account.home);
  const resumed = await restoreAccount(app, request, profile, saved, "wiki-write");
  const next = accountOf(resumed)!;
  next.env = { ACCESS_TOKEN: "fixture-first", LOGIN_DIR: next.home };
  expect((await savedAccess(member, resumed)).digest).toBe(saved.digest);
  const ro = next.ro;
  expect(ro).toContain(omemInstallDir());
  next.ro = ro.map(p => p === omemInstallDir() ? p + "-another-install" : p);
  expect((await savedAccess(member, resumed)).digest).not.toBe(saved.digest);
  next.ro = ro;
  next.env.ACCESS_TOKEN = "fixture-second";
  expect((await savedAccess(member, resumed)).digest).not.toBe(saved.digest);
  next.env = { ...account.env, LOGIN_DIR: next.home + "/other" };
  expect((await savedAccess(member, resumed)).digest).not.toBe(saved.digest);
});

it("本人在成员个人空间整理材料时恢复成员的账号，扩大读取范围或关闭空间账号选项后拒绝", async () => {
  await login();
  const input = { ...request, userId: "owner" };
  const work = await planSpaceWork(app, input, "wiki-write", false);
  expect(work?.payer.userId).toBe(member);
  const { list } = await payerCandidates(app, work!.payer, [profile], false);
  const saved = await savedAccess(input.userId, list[0]!);
  const resumed = await restoreAccount(app, input, profile, saved, "wiki-write");
  expect(accountOf(resumed)?.userId).toBe(member);
  expect((await savedAccess(input.userId, resumed)).digest).toBe(saved.digest);
  await expect(restoreAccount(app, { ...input, spaces: null }, profile, saved, "wiki-write")).rejects.toThrow();
  app.config.agents.members.spaceWork.own = false;
  await expect(restoreAccount(app, input, profile, saved, "wiki-write")).rejects.toThrow();
});

it("按任务类别借用本人登录，接回时核对该类别是否仍允许出借", async () => {
  await noteRateLimit(app, profile, { type: "rate-limit", window: "five_hour", usedPercent: 20, resetsAt: new Date(Date.now() + 3600_000).toISOString() });
  app.config.agents.accountsDefault = "own";
  const rule = (lend: boolean) => policySchema.parse({ classes: { writing: { use: ["ai:" + profile.id], order: "fixed", strict: true, lend } } });
  app.config.agents.policy = rule(true);
  const [pick] = await memberRunOrder(app, policyScope(app, "wiki-write", request.role));
  expect(pick?.use).toBe("owner");
  const plan = await memberAccountPlan(app, member, pick!.profile, false, false, pick!.use);
  if (plan.kind !== "ready") throw new Error(plan.reason);
  const saved = await savedAccess(member, plan.profile);
  const resume = () => restoreAccount(app, request, profile, saved, "wiki-write");
  expect((await savedAccess(member, await resume())).digest).toBe(saved.digest);
  app.config.agents.policy = rule(false);
  await expect(resume()).rejects.toThrow();
});

it("前台进程只在授权相同的轮次之间复用，空间或外部工具变化后重新启动", async () => {
  const { liveKey } = sessionKeys(app, undefined, "assistant", "owner", false, false);
  const key = async (spaces: string[], extraMcp = {}, tools = ["search"]) => {
    const token = issueToolToken({ actor: "agent", userId: "owner", runId: null, spaceId, spaces, tools: new Set(tools),
      processAccess: processAccessDigest(profile, { extraMcp }) });
    try { return await liveKey({ profile, cwd: ".", token } as PreparedRun); }
    finally { await revokeToolToken(token); }
  };
  const first = await key([spaceId, "other"]);
  // Per-turn tool restrictions travel with the renewed token, not the process.
  expect(await key(["other", spaceId], {}, [])).toBe(first);
  expect(await key([spaceId])).not.toBe(first);
  const changed = await key([spaceId, "other"], { example: { command: "demo", env: { EXAMPLE: "fixture-secret" } } });
  expect(changed).not.toBe(first);
  expect(changed).not.toContain("fixture-secret");
});

it("后端配置只核对进程的权限和身份，常规运行参数变化不影响接回", () => {
  const digest = (env: Record<string, string>, full = false) => processAccessDigest({ ...profile, env }, { full });
  expect(digest({ TIMEOUT: "5" })).toBe(digest({ TIMEOUT: "10" }));
  expect(digest({ HOME: "/first" })).not.toBe(digest({ HOME: "/second" }));
  expect(digest({ API_KEY: "fixture" })).not.toBe(digest({}));
  expect(digest({}, true)).not.toBe(digest({}, false));
});
