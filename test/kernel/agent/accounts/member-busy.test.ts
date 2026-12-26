import { rmSync } from "node:fs";
import { afterAll, expect, it } from "vitest";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser, OWNER } from "../../../../src/core/users.ts";
import { accountEntry, ensureAccountHome, selectedMemberAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { memberRunOrder, selectMemberRunAccount } from "../../../../src/kernel/agent/accounts/member-run-ai.ts";
import { acquire, clearDown, markDown } from "../../../../src/kernel/agent/backends/capacity.ts";
import { policySchema } from "../../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { policyReason, policyScope, validatePolicy } from "../../../../src/kernel/agent/prompt/ai-policy.ts";
import { startingAccount } from "../../../../src/kernel/agent/run/profiles.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { testApp } from "../../../helpers.ts";

const member = "wang";
const login = agentProfileSchema.parse({ id: "login", command: process.execPath, transport: "acp", account: { owns: [".demo"], tokenEnv: "DEMO_TOKEN" }, model: "local" });
const app = testApp();
createUser(app, { id: member, name: "小王" });
Object.assign(app.config.agents, { profiles: [login], default: login.id });
app.config.agents.members.order = [{ profile: login.id, use: "own" }];
setSandboxSupportForTests({ ok: true, bwrap: "unused-fixture" });
ensureAccountHome(app, member, accountEntry(app, login.id)!);
run(app.db, "insert into kv(key,value) values('agent_account:wang:login','{\"state\":\"logged-in\"}')");
afterAll(() => {
  setSandboxSupportForTests(undefined);
  app.db.close();
  closeVault(app.home);
  rmSync(app.home, { recursive: true, force: true });
});

it.each([["按成员顺序选", false], ["后台静默选", true]])("成员自己的登录只是占满了：%s时等空位，不直接失败，后台先不再起新的；出了故障照旧报出来", async (_name, quiet) => {
  const choose = () => selectMemberRunAccount(app, login, { userId: member, runId: null, quiet, order: memberRunOrder(app) });
  const start = () => startingAccount(app, "wiki-writer", member);
  expect(start()).toEqual({ payer: member });
  const taken: (() => void)[] = [];
  for (let i = 0; i < app.config.agents.capacity.perModel; i++) taken.push((await acquire(app, [await choose()], { runId: null })).release);

  const waiting = await choose();
  expect(waiting.id).toBe(login.id);
  await expect(acquire(app, [waiting], { runId: null, noWait: true })).rejects.toThrow("没有空位");
  expect(start()).toHaveProperty("problem");

  markDown(app, waiting, "测试故障");
  await expect(choose()).rejects.toThrow();
  clearDown(app, waiting);
  for (const release of taken) release();
  expect(start()).toEqual({ payer: member });
});

it("规则不用本人登录的那个后端：本人的不起，没登录的成员也不再借，成员自己登录的照用", async () => {
  const guest = "li";
  createUser(app, { id: guest, name: "小李" });
  app.config.agents.members.order = [{ profile: login.id, use: "own" }, { profile: login.id, use: "owner" }];
  const payer = (userId: string) => { const r = startingAccount(app, "wiki-writer", userId); return "payer" in r ? r.payer : null; };
  const rule = (deny: string[]) => policySchema.parse({ classes: { writing: { use: ["ai:" + login.id], deny, order: "fixed", strict: true } } });
  app.config.agents.policy = rule([]);
  expect([OWNER, guest, member].map(payer)).toEqual([OWNER, OWNER, member]);

  app.config.agents.policy = rule(["login:" + login.id]);
  validatePolicy(app, app.config.agents.policy);
  expect([OWNER, guest, member].map(payer)).toEqual([null, null, member]);
  // 选定以后再对一遍规则（点名的 AI 换备选时），认得出这是成员自己的登录。
  const scope = policyScope(app, "wiki-write", "wiki-writer")!;
  const picked = await selectMemberRunAccount(app, login, { userId: member, runId: null, order: memberRunOrder(app, scope) });
  expect(selectedMemberAccount(picked)?.holder).toBe(member);
  expect(policyReason(scope, picked)).toBeUndefined();
  expect(policyReason(scope, login)).toContain("不用 login:" + login.id);
});
