import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { answerFromChannel, failureReply } from "../../../src/kernel/channels/common.ts";
import { all } from "../../../src/core/db.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import * as accounts from "../../../src/kernel/agent/accounts/accounts.ts";
import { noteRateLimit } from "../../../src/kernel/agent/accounts/quota.ts";
import { getRun, runEvents, startWorker, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import "../../../src/kernel/agent/jobs.ts";
import { rested, testApp } from "../../helpers.ts";

const log = "成员没登录 示例后端；示例后端：本人额度紧张（1440m 已用完）";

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
    expect(reply).toMatch(/登录自己的 Codex 账号.*再发一次/);
    expect(reply).not.toMatch(/额度|本人|DEMO-1234/);
    expect(await all(app.db, "select body from notifications where title = ?", "有一轮没处理成")).toEqual([{ body: done.error }]);
    const events = JSON.stringify(await runEvents(app, runId));
    expect(events.match(/已向成员发送 Codex 登录卡片/g)).toHaveLength(1);
    expect(events).not.toMatch(/DEMO-1234|auth\.example\.test/);
    expect(accounts.startLogin).toHaveBeenCalledTimes(1);
    for (const other of [{ ...input, isGroup: true }, { ...input, userId: "other" }]) {
      expect(await failureReply(app, runId, done.error!, other, done.output.memberLogin)).not.toMatch(/登录|Codex|额度/);
    }
    app.config.webUrl = undefined;
    expect(await answerFromChannel(app, input)).toContain("账号 → 我的 AI 账号");
    expect(accounts.startLogin).toHaveBeenCalledTimes(1);
    agents.accountReminders.codex = false;
    expect(await answerFromChannel(app, input)).not.toMatch(/登录|Codex|额度/);
  } finally {
    stopWorker();
    await rested();
    vi.restoreAllMocks();
    setLarkClient(null);
    setSandboxSupportForTests(undefined);
    app.db.close();
  }
});
