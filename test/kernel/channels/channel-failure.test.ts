import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { answerFromChannel, failureReply } from "../../../src/kernel/channels/common.ts";
import { turnFailureReason } from "../../../src/kernel/channels/turn-failure.ts";
import { all } from "../../../src/core/db.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import * as accounts from "../../../src/kernel/agent/accounts/accounts.ts";
import { noteRateLimit } from "../../../src/kernel/agent/accounts/quota.ts";
import { clearOutOfQuota } from "../../../src/kernel/agent/backends/capacity.ts";
import { getRun, runEvents, startWorker, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import "../../../src/kernel/agent/jobs.ts";
import { rested, testApp } from "../../helpers.ts";

const log = "成员没登录 示例后端；示例后端：本人额度紧张（1440m 已用完）";

it.each([
  ["后端报错：exceeded retry limit, last status: 429 Too Many Requests", "限制了请求频率"],
  ["Internal error：{\"message\":\"Access to this model has been temporarily restricted (983)\"}", "暂时限制"],
  ["这台机器不能隔离成员的运行", "隔离环境"],
  ["Authentication required", "身份验证失败"],
  ["接口返回 unauthorized", "身份验证失败"],
  ["该 Agent 不支持设置 effort，无法使用指定值 high", "思考强度"],
  ["连不上 Agent 宿主", "连不上 AI"],
  ["Agent 没做完就结束了这一轮（cancelled）", "停止了"],
  ["成员没有能用的 AI：" + log, "没有可用的 AI"],
  ["等待 AI 超时：任务没有可用后端", "等待可用的 AI 超时"],
  ["Agent 卡在工具调用「示例工具」上，超过 600 秒没有任何活动", "工具调用"],
  ["模型 600 秒内没有开始回答", "开始回答"],
  ["Agent 长时间没有活动，已停止", "长时间没有响应"],
  ["指定的模型 示例 不可用", "指定的模型"],
  ["context_length_exceeded", "缩短内容"],
  ["HTTP 413", "分开发送"],
  ["unexpected status 403 Forbidden", "访问权限"],
  ["HTTP 503", "暂时无法响应"],
  ["ACP connection closed", "连接出现问题"],
  ["ETIMEDOUT", "等待响应超时"],
  ["usageLimitExceeded", "用量已达上限"],
  ["content_policy_violation", "拒绝了这次请求"],
  ["会话正有其他回复在生成", "上一条消息"],
  ["超过运行总时限", "运行时限"],
  ["image upload failed", "读取图片"],
  ["empty llm response", "没有返回回答内容"],
])("渠道只说能确认的原因：%s", (error, reason) => {
  const reply = turnFailureReason(error + " /private/example?key=DEMO-1234");
  expect(reply).toContain(reason);
  expect(reply).not.toMatch(/示例|private|DEMO/);
});

it("按运行保存的失败种类解释，区分凭据被拒和用量耗尽、服务故障和限流", () => {
  expect(turnFailureReason("内部错误", { setupFault: "missing-tools" })).toContain("必需的工具");
  expect(turnFailureReason("内部错误", { setupFault: "no-backend" })).toContain("这类任务");
  expect(turnFailureReason("内部错误", { agentFailure: "queue" })).toContain("排队");
  expect(turnFailureReason("内部错误", { agentFailure: "quota" })).toContain("用量");
  expect(turnFailureReason("API key 被提供方拒绝", { agentFailure: "quota" })).toContain("身份验证");
  expect(turnFailureReason("授权已失效", { agentFailure: "unavailable" })).toContain("身份验证");
  expect(turnFailureReason("last status: 503", { agentFailure: "rate-limit" })).toContain("暂时无法响应");
  expect(turnFailureReason("文件 example-429.txt")).toBeNull();
});

it("群聊和成员私聊都能看原因，远端状态未知时不催人重发，原始错误只通知本人", async () => {
  const app = await testApp();
  try {
    const error = "Local wait timed out (opened). Remote task completion is not confirmed. /private/example";
    for (const [id, userId, isGroup] of [["g", "owner", true], ["m", "member", false]] as const) {
      const reply = await failureReply(app, id, error, { userId, isGroup, text: "查一下" });
      expect(reply).toContain("任务可能还在运行");
      expect(reply).not.toMatch(/再试|重发|private/);
    }
    const guest = await failureReply(app, "guest", "HTTP 429 /private/example", { userId: "owner", asker: "访客", isGroup: false, text: "查一下" });
    expect(guest).toContain("限制了请求频率");
    expect(guest).not.toMatch(/private|已经告诉|私下发给你/);
    expect(await all(app.db, "select body from notifications where body=?", error)).toHaveLength(2);
  } finally {
    app.db.close();
  }
});

it("a failed turn's account log reaches only the owner, never a group or a member", async () => {
  const app = await testApp();
  try {
    expect(await failureReply(app, "r1", log, { userId: "owner", text: "x", isGroup: false })).toBe(`处理失败：${log}`);
    const group = await failureReply(app, "r2", log, { userId: "owner", text: "x", isGroup: true });
    expect(group).not.toContain("额度");
    expect(group).toContain("私下发给你");
    const member = await failureReply(app, "r3", log, { text: "x", userId: "u_member", isGroup: false });
    expect(member).not.toContain("额度");
    expect(member).toContain("已经告诉");
    const sent = await all<{ body: string }>(app.db, "select body from notifications order by id");
    expect(sent.map(n => n.body)).toEqual([expect.stringContaining(log), expect.stringContaining(log)]);
  } finally {
    app.db.close();
  }
});

it("成员缺登录，借来的账号也用完额度：私聊提示登录后重发，本人收到去重的原因", async () => {
  const app = await testApp();
  const userId = "member";
  const card = vi.fn(async () => ({ data: { message_id: "om_card" } }));
  setLarkClient({ im: { message: { create: card, reply: card } } } as never);
  setSandboxSupportForTests({ ok: true, bwrap: "unused-fixture" });
  vi.spyOn(accounts, "startLogin").mockResolvedValue({ url: "https://auth.example.test/device", code: "DEMO-1234" });
  try {
    await createUser(app, { id: userId, name: "小林" });
    await linkIdentity(app, userId, "lark", "ou_member");
    app.config.webUrl = "https://omem.example.test";
    app.baseUrl = "http://127.0.0.1:1";
    const profile = agentProfileSchema.parse({ id: "codex", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "thread", FAKE_LEGACY: "1", FAKE_QUOTA: "1" }, model: "m1" });
    const agents = app.config.agents;
    agents.profiles = [profile];
    agents.default = profile.id;
    agents.routing.choose.conversation = "off";
    agents.members.order = (["own", "owner"] as const).flatMap(use => ["m1", "m2"].map(model => ({ use, model, profile: profile.id })));
    await noteRateLimit(app, profile, { type: "rate-limit", window: "five_hour", usedPercent: 10, resetsAt: new Date(Date.now() + 3600000).toISOString() });
    await startWorker(app);
    const input = { userId, channel: "lark", chatId: "oc_example", text: "查一下", isGroup: false, mergeMs: 0 };
    let runId = "";
    const reply = await answerFromChannel(app, input, { onStart(id) { runId = id; } });
    const done = await getRun(app, runId);
    expect(done.error).toMatch(/^成员没有能用的 AI：/);
    expect(done.error?.match(/成员没登录 Codex/g)).toHaveLength(1);
    expect(done.error?.match(/本人的额度已用完/g)).toHaveLength(1);
    expect(reply).toContain("[我的 AI 账号](https://omem.example.test/#/account)");
    expect(reply).toMatch(/备用 AI 的用量已达上限.*登录自己的 Codex 账号.*再发一次/);
    expect(reply).not.toMatch(/额度|本人|DEMO-1234/);
    expect(await all(app.db, "select body from notifications where title = ?", "有一轮没处理成")).toEqual([{ body: done.error }]);
    const events = JSON.stringify(await runEvents(app, runId));
    expect(events.match(/已向成员发送 Codex 登录卡片/g)).toHaveLength(1);
    expect(events).not.toMatch(/DEMO-1234|auth\.example\.test/);
    expect(accounts.startLogin).toHaveBeenCalledTimes(1);
    for (const other of [{ ...input, isGroup: true }, { ...input, userId: "other" }]) {
      expect(await failureReply(app, runId, done.error!, other, done.output)).not.toMatch(/登录|Codex|额度|用量/);
    }
    app.config.webUrl = undefined;
    expect(await answerFromChannel(app, input)).toContain("账号 → 我的 AI 账号");
    expect(accounts.startLogin).toHaveBeenCalledTimes(1);
    agents.accountReminders.codex = false;
    expect(await answerFromChannel(app, input)).not.toMatch(/登录|Codex|额度/);

    // A terminal backend refusal, without a member login failure, carries its own classification.
    await clearOutOfQuota(app, profile.id);
    agents.profiles[0].env = { FAKE_MODE: "thread", FAKE_LEGACY: "1", FAKE_REFUSAL: "1" };
    const group = await answerFromChannel(app, { ...input, userId: "owner", isGroup: true, chatId: "oc_group" },
      { onStart(id) { runId = id; } });
    expect((await getRun(app, runId)).output.agentFailure).toBe("refused");
    expect(group).toContain("拒绝了这次请求");
    expect(group).not.toMatch(/Codex|safeguards|竞品/);
  } finally {
    stopWorker();
    await rested();
    vi.restoreAllMocks();
    setLarkClient(null);
    setSandboxSupportForTests(undefined);
    app.db.close();
  }
});
