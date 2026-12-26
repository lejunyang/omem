import { rmSync } from "node:fs";
import { afterAll, expect, it, vi } from "vitest";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { run } from "../../../../src/core/db.ts";
import { seqMap } from "../../../../src/core/seq.ts";
import { createUser, OWNER, personalSpaceId } from "../../../../src/core/users.ts";
import { accountEntry, ensureAccountHome, selectedMemberAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { memberRunOrder, selectMemberRunAccount } from "../../../../src/kernel/agent/accounts/member-run-ai.ts";
import { acquire, clearDown, markDown } from "../../../../src/kernel/agent/backends/capacity.ts";
import { policySchema } from "../../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { policyReason, policyScope, validatePolicy } from "../../../../src/kernel/agent/prompt/ai-policy.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import { recordIsolation, startingAccount } from "../../../../src/kernel/agent/run/profiles.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { runSubjects } from "../../../../src/kernel/identity/run-subjects.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { testApp } from "../../../helpers.ts";

const member = "wang";
const login = agentProfileSchema.parse({ id: "login", command: process.execPath, transport: "acp", account: { owns: [".demo"], tokenEnv: "DEMO_TOKEN" }, model: "local" });
const app = await testApp();
await createUser(app, { id: member, name: "小王" });
Object.assign(app.config.agents, { profiles: [login], default: login.id });
app.config.agents.members.order = [{ profile: login.id, use: "own" }];
setSandboxSupportForTests({ ok: true, bwrap: "unused-fixture" });
await ensureAccountHome(app, member, accountEntry(app, login.id)!);
await run(app.db, "insert into kv(key,value) values('agent_account:wang:login','{\"state\":\"logged-in\"}')");
afterAll(() => {
  setSandboxSupportForTests(undefined);
  app.db.close();
  closeVault(app.home);
  rmSync(app.home, { recursive: true, force: true });
});

it.each([["按成员顺序选", false], ["后台静默选", true]])("成员自己的登录只是占满了：%s时等空位，不直接失败，后台先不再起新的；出了故障照旧报出来", async (_name, quiet) => {
  const choose = async () => selectMemberRunAccount(app, login, { userId: member, runId: null, quiet, order: await memberRunOrder(app) });
  const start = () => startingAccount(app, "wiki-writer", member);
  expect(await start()).toEqual({ payer: member, pages: 2 });
  const taken: (() => void)[] = [];
  for (let i = 0; i < app.config.agents.capacity.perModel; i++) taken.push((await acquire(app, [await choose()], { runId: null })).release);

  const waiting = await choose();
  expect(waiting.id).toBe(login.id);
  await expect(acquire(app, [waiting], { runId: null, noWait: true })).rejects.toThrow("没有空位");
  expect(await start()).toHaveProperty("problem");

  markDown(app, waiting, "测试故障");
  await expect(choose()).rejects.toThrow();
  await clearDown(app, waiting);
  for (const release of taken) release();
  expect(await start()).toEqual({ payer: member, pages: 2 });
});

it("规则不用本人登录的那个后端：本人的不起，没登录的成员也不再借，成员自己登录的照用", async () => {
  const guest = "li";
  await createUser(app, { id: guest, name: "小李" });
  app.config.agents.members.order = [{ profile: login.id, use: "own" }, { profile: login.id, use: "owner" }];
  const payers = () => seqMap([OWNER, guest, member], async userId => { const r = await startingAccount(app, "wiki-writer", userId); return "payer" in r ? r.payer : null; });
  const rule = (deny: string[]) => policySchema.parse({ classes: { writing: { use: ["ai:" + login.id], deny, order: "fixed", strict: true } } });
  app.config.agents.policy = rule([]);
  expect(await payers()).toEqual([OWNER, OWNER, member]);

  app.config.agents.policy = rule(["login:" + login.id]);
  validatePolicy(app, app.config.agents.policy);
  expect(await payers()).toEqual([null, null, member]);
  // 选定以后再对一遍规则（点名的 AI 换备选时），认得出这是成员自己的登录。
  const scope = policyScope(app, "wiki-write", "wiki-writer")!;
  const picked = await selectMemberRunAccount(app, login, { userId: member, runId: null, order: await memberRunOrder(app, scope) });
  expect(selectedMemberAccount(picked)?.holder).toBe(member);
  expect(await policyReason(scope, picked)).toBeUndefined();
  expect(await policyReason(scope, login)).toContain("不用 login:" + login.id);
});

it("规则让这类任务先用本人的账号：后端定了只能用自己的也借，占满时等空位，额度用完再用成员自己的，自己也没登录就当场说没有 AI 能用；别的类别不借，收回就不再借", async () => {
  const codex = agentProfileSchema.parse({ id: "codex", command: process.execPath, transport: "acp", model: "local" });
  app.config.agents.profiles = [login, codex];
  await ensureAccountHome(app, member, accountEntry(app, codex.id)!);
  await run(app.db, "insert into kv(key,value) values('agent_account:wang:codex','{\"state\":\"logged-in\"}')");
  const used = (usedPercent: number) => run(app.db, "insert into kv(key,value) values('agent_quota',?) on conflict(key) do update set value = excluded.value", JSON.stringify({ codex: {
    at: new Date().toISOString(), via: "command", windows: [{ name: "7d", usedPercent, windowMinutes: 10080, resetsAt: new Date(Date.now() + 5 * 86400_000).toISOString() }] } }));
  const rule = (lend: boolean, strict = true) => policySchema.parse({ classes: { writing: { use: ["ai:" + codex.id], order: "fixed", strict, lend } } });
  const payer = async () => { const r = await startingAccount(app, "wiki-writer", member); return "payer" in r ? r.payer : r.problem; };
  await used(20);
  Object.assign(app.config.agents, { accounts: { [codex.id]: "own" }, policy: rule(false) });
  app.config.agents.members.order = [{ profile: codex.id, use: "own" }];
  expect(await payer()).toBe(member);

  app.config.agents.policy = rule(true);
  expect(await payer()).toBe(OWNER);
  expect((await memberRunOrder(app, policyScope(app, "ingest", "ingest"))).map(i => i.use)).toEqual(["own"]);
  const pick = async () => selectMemberRunAccount(app, codex, { userId: member, runId: null, order: await memberRunOrder(app, policyScope(app, "wiki-write", "wiki-writer")) });
  const picked = await pick();
  expect(selectedMemberAccount(picked)).toMatchObject({ holder: OWNER, use: "owner" });
  const spaceId = personalSpaceId(member), page = () => createRun(app, { kind: "wiki-write", userId: member, spaceId, title: "写一页" });
  const { id } = await page();
  await recordIsolation(app, id, member, picked);
  app.config.agents.policy = rule(false);
  await expect(recordIsolation(app, id, member, picked)).rejects.toThrow("改用成员的 AI 账号");
  app.config.agents.policy = rule(true);

  // 占满了等本人的空位，不去花成员自己的；空出来就接着跑。跑起来才说额度用完的，换成员自己的。
  app.baseUrl = "http://127.0.0.1:1";
  const backend = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ text: "完成", agent: "demo", stopReason: "end_turn" });
  const write = async () => {
    const run = await page(), said: string[] = [];
    const done = runRole(app, { role: "wiki-writer", runId: run.id, spaceId, task: "写一页", onEvent: e => { if (e.type === "status") said.push(e.text); } });
    return { said, payer: async () => { await done; return (await runSubjects(app, run.id))?.payerId; } };
  };
  const taken = await seqMap(Array(app.config.agents.capacity.perModel).fill(picked), async (p: typeof picked) => (await acquire(app, [p], { runId: null })).release);
  expect(await payer()).toBe(OWNER);
  expect(selectedMemberAccount(await pick())?.holder).toBe(OWNER);
  await expect((await write()).payer()).rejects.toThrow("等待下一次检查"); // 只用这些时回到队列里等
  app.config.agents.policy = rule(true, false);
  const waiting = await write();
  await vi.waitFor(() => expect(waiting.said.join()).toContain("等模型空位"), { timeout: 5000 });
  expect(backend).not.toHaveBeenCalled();
  for (const release of taken) release();
  expect(await waiting.payer()).toBe(OWNER);
  backend.mockRejectedValueOnce(new Error("You've hit your usage limit"));
  expect(await (await write()).payer()).toBe(member);
  backend.mockRestore();

  await used(100);
  expect(await payer()).toBe(member);
  await createUser(app, { id: "zhao", name: "小赵" });
  // 默认的那个后端还能用，可是规则写了“只用这些”，或者点名不用它：都不换过去。
  for (const policy of [rule(true), policySchema.parse({ classes: { writing: { use: ["ai:" + codex.id], deny: ["ai:" + login.id], order: "fixed", lend: true } } })]) {
    app.config.agents.policy = policy;
    const none = await createRun(app, { kind: "wiki-write", userId: "zhao", spaceId: personalSpaceId("zhao"), title: "写一页" });
    await expect(runRole(app, { role: "wiki-writer", runId: none.id, spaceId: none.spaceId!, task: "写一页" })).rejects.toThrow(/^成员没有能用的 AI：/);
  }
}, 20_000);
