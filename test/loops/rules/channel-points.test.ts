import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import type { App } from "../../../src/core/app.ts";
import { one, run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { larkActor, setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import * as invites from "../../../src/adapters/channels/lark/identity/lark-invite.ts";
import * as personal from "../../../src/adapters/channels/lark/lark-personal.ts";
import * as meetings from "../../../src/adapters/channels/lark/lark-meetings.ts";
import {
  permissionCheck, permissionChecks, ruleAction, ruleActions, ruleContext, ruleContexts,
  type RuleChannelIdentity, type RuleMeetingRequest,
} from "../../../src/loops/rules/channel-points.ts";
import { actionSchema, type RuleAction, type RuleEvent } from "../../../src/loops/rules/types.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";
import "../../../src/adapters/channels/lark/hooks/rules-actions.ts";
import "../../../src/adapters/channels/lark/hooks/rules-context.ts";

let app: App;
const identity: RuleChannelIdentity = { userId: "owner", loginUserId: "owner", decisionUserId: "owner" };
const event: RuleEvent = {
  key: "meeting:m_project", kind: "meeting", at: "2026-12-13T01:00:00Z", via: "test",
  meeting: { id: "m_project", no: "123456789", title: "项目 A 评审", participants: [] },
};
const request = (confirm: boolean): RuleMeetingRequest => ({
  ...actionSchema.parse({ type: "meeting-bot", bots: ["main"], confirm, record: false, spec: "", leaveWithOwner: false }) as Extract<RuleAction, { type: "meeting-bot" }>,
  ruleId: "rule_project", ruleName: "项目 A 会议", ruleDescription: "评审时邀请机器人", ruleSpace: "personal",
});

beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).appId = "cli_project";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  testLarkConfig(app).capture.attachments = false;
});
afterEach(() => {
  setLarkCliForTests(null);
  setLarkClient(null);
  meetings.resetMeetingsForTests();
  vi.restoreAllMocks();
  syncModules({ modules: { disabled: [] } });
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

it("飞书规则动作随模块关闭消失，重新打开恢复同一处理者", () => {
  const handlers = ruleActions();
  expect(handlers.map(handler => handler.type)).toEqual(["invite-bot", "capture", "meeting-bot", "forward", "watch"]);
  for (const handler of handlers) {
    expect(handler).toMatchObject({ id: "lark", label: "飞书" });
    expect(ruleAction("lark", handler.type)).toBe(handler);
  }
  syncModules({ modules: { disabled: ["lark"] } });
  expect(ruleActions()).toEqual([]);
  for (const handler of handlers) expect(ruleAction("lark", handler.type)).toBeNull();
  syncModules({ modules: { disabled: [] } });
  expect(ruleActions()).toEqual(handlers);
  for (const handler of handlers) expect(ruleAction("lark", handler.type)).toBe(handler);
});

it("B1 的转发建群和权限检查随模块开关", () => {
  for (const disabled of [[], ["lark"], []]) {
    syncModules({ modules: { disabled } });
    const on = !disabled.length;
    expect(ruleAction("lark", "forward") !== null).toBe(on);
    expect(permissionChecks().length).toBe(on ? 1 : 0);
    expect(permissionCheck("lark") !== null).toBe(on);
  }
  expect(ruleAction("unknown", "invite-bot")).toBeNull();
});

it("B3 的飞书规则上下文登记三个方法，随模块关闭消失，重开恢复同一处理者", () => {
  const channel = ruleContext("lark");
  expect(ruleContexts()).toEqual([channel]);
  expect(channel).toMatchObject({
    id: "lark", label: "飞书",
    discussion: expect.any(Function), search: expect.any(Function), waitMessages: expect.any(Function),
  });
  syncModules({ modules: { disabled: ["lark"] } });
  expect(ruleContexts()).toEqual([]);
  expect(ruleContext("lark")).toBeNull();
  syncModules({ modules: { disabled: [] } });
  expect(ruleContexts()).toEqual([channel]);
  expect(ruleContext("lark")).toBe(channel);
});

it("invite-bot 调用 inviteOwnBot，假 CLI 只收到配置的机器人和指定群", async () => {
  const wrapped = vi.spyOn(invites, "inviteOwnBot");
  const cli = vi.fn(async (_args: string[], _cwd?: string, _as?: string) => ({ code: 0, data: {} }));
  setLarkCliForTests(cli);
  await ruleAction("lark", "invite-bot")!.execute(app, identity, "oc_project");
  expect(wrapped).toHaveBeenCalledExactlyOnceWith(app, "oc_project");
  expect(cli).toHaveBeenCalledExactlyOnceWith([
    "im", "chat.members", "create", "--chat-id", "oc_project", "--member-id-type", "app_id",
    "--succeed-type", "1", "--data", JSON.stringify({ id_list: ["cli_project"] }), "--as", "user",
  ], undefined, undefined);
});

it("capture 调用 captureChatNow，保留群名并使用原采集策略和只读消息入口", async () => {
  const wrapped = vi.spyOn(personal, "captureChatNow");
  const cli = vi.fn(async (_args: string[]) => ({ data: { messages: [], has_more: false } }));
  setLarkCliForTests(cli);
  expect(await ruleAction("lark", "capture")!.execute(app, identity, "oc_capture", "项目 A")).toBe(0);
  expect(wrapped).toHaveBeenCalledExactlyOnceWith(app, "oc_capture", "项目 A");
  expect(await personal.capturePolicyFor(app, { chatId: "oc_capture", kind: "group", muted: true }, "owner")).toBe("ingest");
  expect(cli.mock.calls.some(([args]) => args.includes("+chat-messages-list") && args.includes("oc_capture") && args.includes("user"))).toBe(true);
});

async function seedMeeting() {
  await run(app.db, "insert into lark_meetings(meeting_id,meeting_no,topic,status,started_at,updated_at) values(?,?,?,?,?,?)",
    "m_project", "123456789", "项目 A 评审", "seen", event.at, event.at);
}

it("meeting-bot 调用 meetingAction，原样传递规则信息和事件，用假机器人入会", async () => {
  const wrapped = vi.spyOn(meetings, "meetingAction");
  const botCall = vi.fn(async () => ({ code: 0, data: {} }));
  setLarkClient({ request: botCall }, "ou_bot", "项目 A 助手");
  setLarkCliForTests(async () => ({ data: {} }));
  await seedMeeting();
  const plan = request(false);
  expect(await ruleAction("lark", "meeting-bot")!.execute(app, identity, plan, event)).toContain("拉进会议");
  expect(wrapped).toHaveBeenCalledExactlyOnceWith(app, plan, event);
  expect(botCall).toHaveBeenCalledExactlyOnceWith({
    method: "POST", url: "/open-apis/vc/v1/bots/join", data: { join_type: 1, join_identify: { meeting_no: "123456789" } },
  });
  const row = (await one<{ plan: string; status: string }>(app.db, "select plan,status from lark_meetings where meeting_id=?", "m_project"))!;
  expect(JSON.parse(row.plan)).toMatchObject(plan);
  expect(row.status).toBe("joined");
});

it("meeting-bot 保留原确认分支：发给原决定人，批准前不调用入会 API", async () => {
  const botCall = vi.fn(async () => ({ code: 0, data: {} }));
  const create = vi.fn(async (_payload: unknown) => ({ code: 0, data: { message_id: "om_confirm" } }));
  setLarkClient({ request: botCall, im: { message: { create } } }, "ou_bot", "项目 A 助手");
  setLarkCliForTests(async () => ({ data: {} }));
  await seedMeeting();
  expect(await ruleAction("lark", "meeting-bot")!.execute(app, identity, request(true), event)).toContain("已发卡片问你");
  expect(botCall).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledOnce();
  expect(create.mock.calls[0][0]).toMatchObject({ data: { receive_id: "ou_owner", msg_type: "interactive" } });
  const row = (await one<{ status: string }>(app.db, "select status from lark_meetings where meeting_id=?", "m_project"))!;
  expect(row.status).toBe("asked");
});

it.each(["userId", "loginUserId", "decisionUserId"] as const)("三个现有入口拒绝非本机账号的 %s，包装目标和客户端都不执行", async (field) => {
  const member = await createUser(app, { name: "小林" });
  const supplied = { ...identity, [field]: member.id };
  const invite = vi.spyOn(invites, "inviteOwnBot");
  const capture = vi.spyOn(personal, "captureChatNow");
  const meeting = vi.spyOn(meetings, "meetingAction");
  const cli = vi.fn();
  setLarkCliForTests(cli);
  await expect(() => ruleAction("lark", "invite-bot")!.execute(app, supplied, "oc_project")).rejects.toThrow("只有这台机器的主人");
  await expect(() => ruleAction("lark", "capture")!.execute(app, supplied, "oc_project", "项目 A")).rejects.toThrow("只有这台机器的主人");
  await expect(() => ruleAction("lark", "meeting-bot")!.execute(app, supplied, request(false), event)).rejects.toThrow("只有这台机器的主人");
  expect(invite).not.toHaveBeenCalled();
  expect(capture).not.toHaveBeenCalled();
  expect(meeting).not.toHaveBeenCalled();
  expect(cli).not.toHaveBeenCalled();
});

it("显式登录身份覆盖环境里的成员身份，结束后恢复原环境", async () => {
  const member = await createUser(app, { name: "小林" });
  const cli = vi.fn(async (_args: string[], _cwd?: string, _as?: string) => ({ code: 0, data: {} }));
  setLarkCliForTests(cli);
  await larkActor.run({ app, userId: member.id }, async () => {
    await ruleAction("lark", "invite-bot")!.execute(app, identity, "oc_project");
    expect(larkActor.getStore()?.userId).toBe(member.id);
  });
  expect(cli.mock.calls[0][2]).toBeUndefined();
});

it("包装保留原函数的配置和事件错误", async () => {
  testLarkConfig(app).appId = "";
  await expect(ruleAction("lark", "invite-bot")!.execute(app, identity, "oc_project")).rejects.toThrow("没有配置飞书机器人");
  await expect(ruleAction("lark", "meeting-bot")!.execute(app, identity, request(false), { ...event, meeting: undefined })).rejects.toThrow("这次触发没有会议");
});
