import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentProfileSchema, type RoleName } from "../../../../src/core/config.ts";
import { run, dbLater } from "../../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { accountEntry, ensureAccountHome } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { acquire } from "../../../../src/kernel/agent/backends/capacity.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { addRunEvent, createRun, getRun, ResumeAfterSendBudget, runEvents, type RunKind } from "../../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { runSubjects } from "../../../../src/kernel/identity/run-subjects.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { testApp } from "../../../helpers.ts";

const member = "member";
const login = agentProfileSchema.parse({ id: "login", command: process.execPath, transport: "acp",
  account: { owns: [".demo"], tokenEnv: "DEMO_TOKEN" }, model: "local" });
const key = agentProfileSchema.parse({ id: "shared", command: process.execPath, transport: "acp",
  keyRef: "demo", source: "key:demo", model: "base" });
const app = await testApp();
app.baseUrl = "http://127.0.0.1:1";
const defaults = app.config.agents;
await createUser(app, { id: member, name: "小王" });
afterAll(() => {
  app.db.close();
  closeVault(app.home);
  rmSync(app.home, { recursive: true, force: true });
});

beforeEach(async () => {
  app.config.agents = structuredClone(defaults);
  const a = app.config.agents;
  a.profiles = [login, key];
  a.default = login.id;
  a.members.order = [{ profile: login.id, use: "own" }];
  a.roles.ingest = key.id;
  a.roleModels.ingest = { [key.id]: { model: "reader", effort: "low" } };
  setKey(app.home, "demo", "test-key");
  setSandboxSupportForTests({ ok: true, bwrap: "unused-fixture" });
  await ensureAccountHome(app, member, accountEntry(app, login.id)!);
  await run(app.db, "insert into kv(key,value) values('agent_account:member:login',?) on conflict(key) do update set value=excluded.value", JSON.stringify({ state: "logged-in" }));
  vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "完成", agent: "demo", stopReason: "end_turn" });
});

afterEach(() => {
  vi.restoreAllMocks();
  setSandboxSupportForTests(undefined);
});

async function task(kind: RunKind, role: RoleName, options: { userId?: string; profileId?: string; input?: Record<string, unknown> } = {}) {
  const userId = options.userId ?? member;
  const spaceId = personalSpaceId(userId);
  const input = kind === "ingest" ? { sourceIds: [], ...options.input } : options.input;
  const { id } = await createRun(app, { kind, title: "整理项目 A", userId, spaceId, input });
  const result = await runRole(app, { role, runId: id, spaceId, task: "整理项目 A", profileId: options.profileId,
    onEvent: e => dbLater(() => addRunEvent(app, id, e.type, e)) });
  const events = (await runEvents(app, id)).filter(e => e.type === "status").map(e => (e.data as { text: string }).text).join("\n");
  return { result, events, job: await getRun(app, id), subjects: await runSubjects(app, id) };
}

it.each([
  ["ingest", "ingest"], ["archive", "archivist"], ["distill-scout", "distill-scout"],
  ["item-settle", "item-follow"], ["memory-review", "memory-reviewer"],
  ["distill", "wiki-writer"], ["file-scout", "file-scout"], ["miss-scout", "miss-scout"],
  ["item-deadline-check", "assistant"],
] as const)("%s 用角色指定的共享后端和模型，运行仍归成员", async (kind, role) => {
  app.config.agents.roles[role] = key.id;
  app.config.agents.roleModels[role] = { [key.id]: { model: "reader", effort: "low" } };
  const { result, job, subjects, events } = await task(kind, role);
  expect(result.ai).toEqual({ profile: key.id, model: "reader", effort: "low" });
  expect(job).toMatchObject({ profileId: key.id, ai: { account: { holder: "owner", key: true } } });
  expect(subjects).toEqual({ beneficiaryId: member, identityId: member, payerId: "owner" });
  expect(events).toContain("后台任务用角色配置的共享后端");
  expect(events).not.toContain("成员自己的账号");
  // 强度是设置里的，不是谁点名的：模型没有这一档时换最近的，不让运行失败。
  expect(vi.mocked(dispatch.runBackend).mock.calls.at(-1)![2].strictSelection).toEqual({ model: true, effort: "near" });
});

it("成员点名的强度照旧严格要求，换到顺序里的后端时按设置的处理", async () => {
  app.config.agents.members.order = [{ profile: key.id, use: "shared", effort: "medium" }];
  vi.mocked(dispatch.runBackend).mockRejectedValueOnce(new Error("429 请求限流"));
  await runRole(app, { role: "assistant", userId: member, spaceId: personalSpaceId(member), runId: null, task: "整理项目 A",
    execution: { profile: login.id, effort: "low", source: "user", reason: "本轮指定" } });
  expect(vi.mocked(dispatch.runBackend).mock.calls.map(c => [c[1].id, c[1].effort, c[2].strictSelection?.effort])).toEqual([[login.id, "low", true], [key.id, "medium", "near"]]);
});

it("只设角色模型、没有成员顺序，也用指定后端", async () => {
  delete app.config.agents.roles.ingest;
  app.config.agents.members.order = [];
  expect((await task("ingest", "ingest")).result.ai).toEqual({ profile: key.id, model: "reader", effort: "low" });
});

it("清空角色的模型和档位后，留下的空配置沿用成员顺序", async () => {
  delete app.config.agents.roles.ingest;
  app.config.agents.roleModels.ingest = { [key.id]: {} };
  expect((await task("ingest", "ingest")).job.profileId).toBe(login.id);
});

it.each(["没配密钥", "限流"])("没有成员顺序，角色后端%s时回到默认后端上的成员登录", async reason => {
  const a = app.config.agents;
  a.members.order = [];
  a.routing.automatic = false;
  if (reason === "没配密钥") setKey(app.home, "demo", null);
  else vi.mocked(dispatch.runBackend).mockRejectedValueOnce(new Error("429 请求限流"));
  const { job, subjects, events } = await task("ingest", "ingest");
  expect(job.profileId).toBe(login.id);
  expect(subjects.payerId).toBe(member);
  expect(events).toMatch(/角色配置的后端不可用.*改用 login/);
});

it("归档启动后限流，成员顺序用尽后仍能用已登录的备用后端", async () => {
  const a = app.config.agents;
  a.roles.archivist = key.id;
  a.profiles.push({ ...login, id: "other" });
  a.members.order = [{ profile: "other", use: "own" }];
  a.fallback = [{ profile: login.id }];
  vi.mocked(dispatch.runBackend).mockRejectedValueOnce(new Error("429 请求限流"));
  const { job, subjects, events } = await task("archive", "archivist");
  expect(job.profileId).toBe(login.id);
  expect(subjects.payerId).toBe(member);
  expect(events).toMatch(/角色配置的后端不可用.*429.*改用 login/);
});

it("角色组全部停用时，先用角色自己指定的共享后端", async () => {
  const a = app.config.agents;
  a.profiles.push({ ...key, id: "paused", source: "key:other" });
  a.roleGroups.ingest = "cheap";
  a.groups.find(g => g.id === "cheap")!.items = [{ profile: "paused", model: "small" }];
  a.disabled["key:other"] = {};
  expect((await task("ingest", "ingest")).result.ai).toMatchObject({ profile: key.id, model: "reader" });
});

it("角色组里的模型优先，整组暂停时说明原因", async () => {
  const a = app.config.agents;
  a.roles = {};
  a.roleModels = {};
  a.roleGroups.ingest = "cheap";
  a.groups.find(g => g.id === "cheap")!.items = [{ profile: key.id, model: "small" }];
  expect((await task("ingest", "ingest")).result.ai).toMatchObject({ profile: key.id, model: "small" });
  a.disabled[key.source!] = {};
  expect((await task("ingest", "ingest")).events).toMatch(/角色配置的后端不可用.*停用.*改用 login/);
});

it("不按人登录的本机后端也按共享后端记账", async () => {
  app.config.agents.profiles[1] = { ...key, keyRef: undefined };
  const { job, subjects } = await task("ingest", "ingest");
  expect(job.ai?.account).toMatchObject({ shared: true, holder: "owner" });
  expect(subjects.payerId).toBe("owner");
});

it("AI 规则排除的密钥不能接手后台任务", async () => {
  app.config.agents.policy.deny = ["key:demo"];
  const { job, subjects, events } = await task("ingest", "ingest");
  expect(job.profileId).toBe(login.id);
  expect(subjects.payerId).toBe(member);
  expect(events).toMatch(/角色配置的后端不可用.*key:demo.*改用 login/);
});

it("关掉优先选共享后端，归档沿用成员顺序，精读仍先找成员登录", async () => {
  const a = app.config.agents;
  a.members.backgroundShared = false;
  a.roles.archivist = key.id;
  a.members.order.unshift({ profile: key.id, use: "shared", model: "member-pick" });
  expect((await task("archive", "archivist")).result.ai).toMatchObject({ profile: key.id, model: "member-pick" });
  expect((await task("ingest", "ingest")).job.profileId).toBe(login.id);
});

it("归档的共享后端暂停时，成员顺序只允许自己的登录就不能借用本人登录", async () => {
  const a = app.config.agents;
  a.roles.archivist = key.id;
  a.disabled[key.source!] = {};
  await run(app.db, "delete from kv where key='agent_account:member:login'");
  await expect(task("archive", "archivist")).rejects.toThrow(/成员没登录/);
  expect(dispatch.runBackend).not.toHaveBeenCalled();
});

it.each(["没配密钥", "暂停", "并发满", "每日上限", "限流"] as const)("%s 后改用成员登录，再由本人的登录接手", async reason => {
  const a = app.config.agents;
  if (reason === "没配密钥") setKey(app.home, "demo", null);
  if (reason === "暂停") a.disabled[key.source!] = {};
  if (reason === "每日上限") a.capacity.limits = [{ profile: key.id, model: "reader", max: 1, perDay: 0 }];
  a.capacity.perModel = 1;
  const slot = reason === "并发满" ? await acquire(app, [{ ...key, model: "reader" }], { runId: null }) : undefined;
  const why = { 没配密钥: "API key", 暂停: "停用", 并发满: "并发已满", 每日上限: "每天 0 次", 限流: "429" }[reason];
  try {
    for (const payer of [member, "owner"]) {
      if (payer === "owner") await run(app.db, "delete from kv where key='agent_account:member:login'");
      if (reason === "限流") vi.mocked(dispatch.runBackend).mockRejectedValueOnce(new Error("429 请求限流"));
      const { job, events, subjects } = await task("ingest", "ingest");
      expect(job.profileId).toBe(login.id);
      expect(subjects.payerId).toBe(payer);
      expect(events).toMatch(new RegExp("角色配置的后端不可用，原因是.*" + why + ".*改用 login"));
      if (reason === "限流") expect((await runEvents(app, job.id)).map(e => e.data)).toContainEqual(expect.objectContaining({
        failover: expect.objectContaining({ from: "shared · reader · low", to: "login · local" }),
      }));
    }
  } finally { slot?.release(); }
});

it("通道达到当日上限后仍要等到次日", async () => {
  app.config.agents.capacity.lanes = { P2: { perDay: 0 } };
  await expect(task("ingest", "ingest")).rejects.toBeInstanceOf(ResumeAfterSendBudget);
  expect(dispatch.runBackend).not.toHaveBeenCalled();
});

it.each(["关闭", "没设角色", "按人登录", "点名", "对话", "成员交办", "本人"] as const)("%s 仍走原来的账号选择", async scenario => {
  const a = app.config.agents;
  if (scenario === "关闭") a.members.backgroundShared = false;
  if (scenario === "没设角色") { a.roles = {}; a.roleModels = {}; a.default = key.id; }
  if (scenario === "按人登录") a.roles.ingest = login.id;
  a.roles.assistant = key.id;
  const { events, job, subjects } = scenario === "对话" ? await task("ask", "assistant", { input: { answer: true } })
    : scenario === "成员交办" ? await task("agent", "assistant")
    : await task("ingest", "ingest", { userId: scenario === "本人" ? "owner" : member, profileId: scenario === "点名" ? login.id : undefined });
  expect(job.profileId).toBe(scenario === "本人" ? key.id : login.id);
  expect(subjects.payerId).toBe(scenario === "本人" ? "owner" : member);
  expect(events).not.toContain("角色配置的");
});

it("事项跟进只在例行推进允许共享时优先用角色后端", async () => {
  app.config.agents.roles["item-follow"] = key.id;
  const follow = (input: Record<string, unknown>) => task("item-follow", "item-follow", { input });
  expect((await follow({ routine: true, accountUses: ["own", "shared"] })).job.profileId).toBe(key.id);
  expect((await follow({ routine: true, accountUses: ["own"] })).job.profileId).toBe(login.id);
  expect((await follow({ accountUses: ["own", "shared"] })).job.profileId).toBe(login.id);
});

it("看共同的线先用看线角色配置的共享后端，不管线主人许用哪些来源；没有时按他的来源", async () => {
  const a = app.config.agents;
  const look = (accountUses: string[]) => task("agent", "assistant", { input: { sharedLine: true, routine: true, accountUses } });
  a.roles.assistant = key.id;
  const { job, subjects } = await look(["own"]);
  expect(job.profileId).toBe(key.id);
  expect(subjects).toEqual({ beneficiaryId: member, identityId: member, payerId: "owner" });
  expect((await task("agent", "assistant", { input: { routine: true, accountUses: ["own", "shared"] } })).job.profileId).toBe(login.id);
  // 跑起来才限流的，回到线主人许用的来源。
  vi.mocked(dispatch.runBackend).mockRejectedValueOnce(new Error("429 请求限流"));
  expect((await look(["own"])).job.profileId).toBe(login.id);
  delete a.roles.assistant;
  expect((await look(["own"])).job.profileId).toBe(login.id);
});

it("例行跟进限流后只用允许的登录来源", async () => {
  app.config.agents.roles["item-follow"] = key.id;
  app.config.agents.members.order = [];
  const follow = (accountUses: string[]) => task("item-follow", "item-follow", { input: { routine: true, accountUses } });
  vi.mocked(dispatch.runBackend).mockRejectedValueOnce(new Error("429 请求限流"));
  const { job, subjects } = await follow(["own", "shared"]);
  expect(job.profileId).toBe(login.id);
  expect(subjects.payerId).toBe(member);
  vi.mocked(dispatch.runBackend).mockRejectedValueOnce(new Error("429 请求限流"));
  await expect(follow(["shared"])).rejects.toThrow(/429/);
});
