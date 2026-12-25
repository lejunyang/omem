import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { all, run } from "../../../../../src/core/db.ts";
import { allProfiles } from "../../../../../src/core/config.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import * as accounts from "../../../../../src/kernel/agent/accounts/accounts.ts";
import { selectMemberRunAccount } from "../../../../../src/kernel/agent/accounts/member-run-ai.ts";
import { aiLoginWait, waitForBackendLogin } from "../../../../../src/kernel/agent/credentials/credential-wait.ts";
import { ResumeAfterAiLogin, createRun, getRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";

/**
 * A member's AI login with the Feishu module off, from member-run-ai.ts's real entry (the owner's decision of
 * 12-18: with the module off there is no Feishu). Nothing reaches him on Feishu, no card, no timeout note, no
 * "无法在飞书发起": he is sent to the account page, as a member Feishu cannot reach is. ai-login-on.test.ts holds
 * the same cases with the module on, where the card goes out as before.
 */
let app: Awaited<ReturnType<typeof testApp>>;
const sent: { api: string; a: { params?: unknown; data?: { receive_id?: string; content?: string } } }[] = [];
let fail = false;
const entry = { id: "demo-ai", name: "示例 AI", account: { login: { args: ["login"] } } } as unknown as accounts.AccountEntry;
beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).ownerOpenId = "ou_owner";
  app.config.modules.disabled = ["lark"];
  syncModules(app.config);
  app.config.agents.members = { ...app.config.agents.members, login: "wait" };
  await createUser(app, { id: "ann", name: "小安" });
  await linkIdentity(app, "ann", "lark", "ou_ann");
  sent.length = 0;
  fail = false;
  const create = async (a: never) => {
    if (fail) throw new Error("发送失败");
    sent.push({ api: "create", a });
    return { code: 0, data: { message_id: "om_" + sent.length } };
  };
  setLarkClient({ im: { message: { create, reply: create } } } as never);
  vi.spyOn(accounts, "memberAccountPlan").mockResolvedValue({ kind: "login", entry, reason: "成员没登录示例 AI" });
  vi.spyOn(accounts, "startLogin").mockResolvedValue({ url: "https://auth.example.test/device", code: "DEMO-1234" } as never);
  vi.spyOn(accounts, "loggedIn").mockResolvedValue(false);
});
afterEach(() => { vi.restoreAllMocks(); setLarkClient(null); syncModules({}); app.db.close(); });

const profile = () => allProfiles(app.config)[0];
async function memberRun() {
  const id = (await createRun(app, { userId: "ann", kind: "ask", spaceId: "personal", title: "示例请求", input: { answer: true } })).id;
  await run(app.db, "update runs set status='running' where id=?", id);
  return id;
}

const notices = () => all<{ title: string; link: string | null }>(app.db, "select title, link from notifications");

it("飞书模块关着：成员 AI 登录不发授权卡、不起登录、不登记等待，提醒他去账号页登录", async () => {
  const runId = await memberRun();
  await expect(selectMemberRunAccount(app, profile(), { userId: "ann", runId })).rejects.toThrow("成员没登录示例 AI");
  expect(sent).toEqual([]);
  expect(accounts.startLogin).not.toHaveBeenCalled();
  expect(await aiLoginWait(app, runId)).toBeFalsy();
  expect(await notices()).toEqual([{ title: "请登录 示例 AI", link: "#/account" }]);
});

it("飞书模块关着：不等登录的运行不再报“无法在飞书发起”，等登录的直接退到账号页提醒并登记等待", async () => {
  fail = true;
  await expect(selectMemberRunAccount(app, profile(), { userId: "ann", runId: await memberRun() })).rejects.toThrow("成员没登录示例 AI");
  const waiting = await memberRun();
  await expect(selectMemberRunAccount(app, profile(), { userId: "ann", runId: waiting, waitForLogin: true })).rejects.toBeInstanceOf(ResumeAfterAiLogin);
  expect(await notices()).toContainEqual({ title: "等待登录 示例 AI", link: "#/account" });
  expect(await aiLoginWait(app, waiting)).toMatchObject({ userId: "ann", backend: "demo-ai", name: "示例 AI" });
  expect(sent).toEqual([]);
  expect(accounts.startLogin).not.toHaveBeenCalled();
});

it("飞书模块关着：登录等待超时的提示不发到飞书，运行不记为已在渠道送达，报错照旧", async () => {
  const runId = await memberRun();
  await waitForBackendLogin(app, runId, { userId: "ann", backend: "demo-ai", name: "示例 AI", pick: { profile: profile().id }, deadline: "2000-01-01T00:00:00.000Z" });
  await expect(selectMemberRunAccount(app, profile(), { userId: "ann", runId })).rejects.toThrow("示例 AI 登录等待已超时。这次运行已停止，重发请求可以重新登录。");
  expect(sent).toEqual([]);
  expect((await getRun(app, runId))?.output?.channelDelivered).toBeUndefined();
});
