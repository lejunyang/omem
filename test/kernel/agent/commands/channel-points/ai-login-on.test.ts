import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { all, run } from "../../../../../src/core/db.ts";
import { allProfiles } from "../../../../../src/core/config.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import * as accounts from "../../../../../src/kernel/agent/accounts/accounts.ts";
import { aiLoginChannel } from "../../../../../src/kernel/agent/accounts/channel-points.ts";
import { selectMemberRunAccount } from "../../../../../src/kernel/agent/accounts/member-run-ai.ts";
import { aiLoginWait, waitForBackendLogin } from "../../../../../src/kernel/agent/credentials/credential-wait.ts";
import { ResumeAfterAiLogin, createRun, getRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";

/**
 * A member's AI login with the Feishu module on, from member-run-ai.ts's real entry, now that it reaches Feishu
 * through accounts/channel-points.ts (hooks/command-cards.ts): the card, the timeout note, the error of a card that
 * did not go out and the account-page fallback are what the direct calls gave (the expectations ai-login-off.test.ts
 * had for them before the owner's decision of 12-18, printed on 2af782d69).
 */
let app: Awaited<ReturnType<typeof testApp>>;
const sent: { api: string; a: { params?: unknown; data?: { receive_id?: string; content?: string } } }[] = [];
let fail = false;
const entry = { id: "demo-ai", name: "示例 AI", account: { login: { args: ["login"] } } } as unknown as accounts.AccountEntry;
beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).ownerOpenId = "ou_owner";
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

it("飞书模块开着：登录卡经扩展点由飞书发，成员在飞书里认得出时可达", async () => {
  expect(aiLoginChannel()).toBeDefined();
  expect(await aiLoginChannel()!.reachable(app, { userId: "ann" })).toBe(true);
  expect(await aiLoginChannel()!.reachable(app, { userId: "owner" })).toBe(false);
});

it("飞书模块开着：成员 AI 登录在私聊发授权卡，并登记等待登录", async () => {
  const runId = await memberRun();
  await expect(selectMemberRunAccount(app, profile(), { userId: "ann", runId })).rejects.toBeInstanceOf(ResumeAfterAiLogin);
  expect(sent).toHaveLength(1);
  expect(sent[0].a.params).toEqual({ receive_id_type: "open_id" });
  expect(sent[0].a.data?.receive_id).toBe("ou_ann");
  expect(sent[0].a.data?.content).toContain("登录 示例 AI");
  expect(sent[0].a.data?.content).toContain("DEMO-1234");
  expect(await aiLoginWait(app, runId)).toMatchObject({ userId: "ann", backend: "demo-ai", name: "示例 AI" });
});

it("飞书模块开着：授权卡发不出去时，不等登录的运行报“无法在飞书发起”，等登录的退到账号页提醒", async () => {
  fail = true;
  await expect(selectMemberRunAccount(app, profile(), { userId: "ann", runId: await memberRun() }))
    .rejects.toThrow("无法在飞书发起 示例 AI 登录，请重发请求再试");
  const waiting = await memberRun();
  await expect(selectMemberRunAccount(app, profile(), { userId: "ann", runId: waiting, waitForLogin: true })).rejects.toBeInstanceOf(ResumeAfterAiLogin);
  expect(await all<{ title: string; link: string | null }>(app.db, "select title, link from notifications"))
    .toContainEqual({ title: "等待登录 示例 AI", link: "#/account" });
});

it("飞书模块开着：登录等待超时的提示发到成员私聊，并记为已在渠道送达", async () => {
  const runId = await memberRun();
  await waitForBackendLogin(app, runId, { userId: "ann", backend: "demo-ai", name: "示例 AI", pick: { profile: profile().id }, deadline: "2000-01-01T00:00:00.000Z" });
  await expect(selectMemberRunAccount(app, profile(), { userId: "ann", runId })).rejects.toThrow("示例 AI 登录等待已超时。这次运行已停止，重发请求可以重新登录。");
  expect(sent.map((c) => [c.a.data?.receive_id, c.a.data?.content])).toEqual([["ou_ann", JSON.stringify({ text: "示例 AI 登录等待已超时。这次运行已停止，重发请求可以重新登录。" })]]);
  expect((await getRun(app, runId))?.output).toMatchObject({ channelDelivered: true });
});
