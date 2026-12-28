import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createUser, noteOwnerLarkName, updateUser } from "../../../../src/core/users.ts";
import { ensureAccountHome, selectedMemberAccount } from "../../../../src/kernel/agent/accounts/accounts.ts";
import { aiLoginChannel } from "../../../../src/kernel/agent/accounts/channel-points.ts";
import { selectMemberRunAccount } from "../../../../src/kernel/agent/accounts/member-run-ai.ts";
import { markOutOfQuota } from "../../../../src/kernel/agent/backends/capacity.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { testApp } from "../../../helpers.ts";

const app = await testApp();
const userId = "lin";
const profile = agentProfileSchema.parse({ id: "codex", command: process.execPath, transport: "acp", model: "demo" });
const pinned = async () => selectedMemberAccount(await selectMemberRunAccount(app, profile, { userId, runId: null, pinned: true }));
setSandboxSupportForTests({ ok: true, bwrap: "unused-fixture" });
await createUser(app, { id: userId, name: "小林" });
await ensureAccountHome(app, userId);
await run(app.db, "insert into kv(key,value) values(?,?)", "agent_account:lin:codex", JSON.stringify({ state: "logged-in" }));
await markOutOfQuota(app, profile, "usage limit reached");
const status = vi.spyOn(aiLoginChannel()!, "status").mockResolvedValue(true);

beforeEach(() => {
  status.mockClear();
  app.config.agents.members.order = [];
  app.config.agents.accounts.codex = "owner";
  app.config.agents.accountIsolation = "prefer";
  app.config.credentials.lending = "auto";
});
afterAll(() => {
  status.mockRestore();
  setSandboxSupportForTests(undefined);
  app.db.close();
});

it.each(["own", "own-or-other", "order", "isolation", "lending"] as const)("成员点名模型，本来就用自己的登录，不提别人的额度：%s", async rule => {
  if (rule === "order") app.config.agents.members.order = [{ profile: profile.id, use: "own" }, { profile: profile.id, use: "owner" }];
  else if (rule === "isolation") app.config.agents.accountIsolation = "require";
  else if (rule === "lending") app.config.credentials.lending = "off";
  else app.config.agents.accounts.codex = rule;
  const choice = await pinned();
  expect(choice?.holder).toBe(userId);
  expect(choice?.ownerPressure).toBeUndefined();
  expect(choice?.reason).not.toMatch(/本人|额度/);
  expect(status).not.toHaveBeenCalled();
});

it("确实因额度用完改用成员账号时，提示优先用设置的姓名，未设置时用飞书名", async () => {
  await noteOwnerLarkName(app, "小王");
  for (const name of ["小王", "小陈"]) {
    if (name === "小陈") await updateUser(app, "owner", { name });
    const choice = await pinned();
    expect(choice?.holder).toBe(userId);
    expect(choice?.reason).toContain(`${name}的 Codex 额度已用完`);
    expect(status.mock.calls.at(-1)?.[2]).toBe(`${name}的 Codex 额度已用完，这次用你自己的账号。`);
  }
  expect(status).toHaveBeenCalledTimes(2);
});

it("成员没有登录也收不到授权卡时，通知说明登录后重发，不转发内部账号选择理由", async () => {
  const userId = "web-only";
  await createUser(app, { id: userId, name: "网页成员" });
  app.config.agents.members.login = "wait";
  app.config.agents.accounts.codex = "own";
  const turn = await createRun(app, { kind: "ask", userId, title: "一轮对话", input: { answer: true } });
  const channel = vi.spyOn(aiLoginChannel()!, "reachable").mockResolvedValue(false);
  try {
    await expect(selectMemberRunAccount(app, profile, { userId, runId: turn.id, pinned: true })).rejects.toThrow(/Codex 只能用自己的账号/);
    const note = await one<{ body: string }>(app.db, "select body from notifications where user_id=? and title=?", userId, "请登录 Codex");
    expect(note?.body).toMatch(/我的 AI 账号.*登录你自己的 Codex 账号.*重发/);
    expect(note?.body).not.toMatch(/本人|额度|等待成员/);
  } finally { channel.mockRestore(); }
});
