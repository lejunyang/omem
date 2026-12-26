import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../src/core/app.ts";
import { one, run } from "../../../src/core/db.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import * as invites from "../../../src/adapters/channels/lark/identity/lark-invite.ts";
import * as personal from "../../../src/adapters/channels/lark/lark-personal.ts";
import * as meetings from "../../../src/adapters/channels/lark/lark-meetings.ts";
import * as forwardGroups from "../../../src/adapters/channels/lark/identity/forward-group.ts";
import * as watching from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { runActions } from "../../../src/loops/rules/actions.ts";
import { targetChat } from "../../../src/loops/rules/forward.ts";
import { permissionCheck, ruleAction } from "../../../src/loops/rules/channel-points.ts";
import { permissionText, rulePermissions } from "../../../src/loops/rules/permissions.ts";
import { larkRulePermissions } from "../../../src/adapters/channels/lark/identity/rule-permissions.ts";
import { actionSchema, type Rule, type RuleAction, type RuleEvent } from "../../../src/loops/rules/types.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

let app: App;
const lark: (() => void)[] = [];

const message: RuleEvent = {
  key: "lark:om_a", kind: "message", at: "2026-12-13T02:00:00Z", via: "test",
  chat: { id: "oc_project", name: "项目 A 群", kind: "group" },
  sender: { id: "ou_wang", name: "小王", kind: "user" },
  message: { id: "om_a", text: "项目 A 今天上线", type: "text", mentionsOwner: false, mentionsBot: false, topicId: null, cardTitle: null },
};
const meeting: RuleEvent = {
  key: "meeting:m_a", kind: "meeting", at: "2026-12-13T02:00:00Z", via: "test",
  meeting: { id: "m_a", no: "123456789", title: "项目 A 评审", participants: [] },
};
const ruleWith = (...actions: unknown[]): Rule => ({
  id: "rule_a", name: "项目 A", description: "项目 A 的群", temporary: null,
  actions: actions.map(a => actionSchema.parse(a)) as RuleAction[],
} as unknown as Rule);

beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).appId = "cli_project";
  mkdirSync(join(app.libraryDir, "_agents"), { recursive: true });
  writeFileSync(join(app.libraryDir, "_agents", "qa.md"), "---\ndescription: 回答项目 A 的问题\n---\n回答问题。\n");
});
afterEach(() => {
  for (const stop of lark.splice(0)) stop();
  setLarkCliForTests(null);
  setLarkClient(null);
  vi.restoreAllMocks();
  syncModules({ modules: { disabled: [] } });
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

it("invite-bot、capture、watch、meeting-bot 经飞书处理者执行，飞书函数收到的参数和结果文字照旧", async () => {
  const invite = vi.spyOn(invites, "inviteOwnBot").mockResolvedValue(undefined);
  const capture = vi.spyOn(personal, "captureChatNow").mockResolvedValue(3);
  const watch = vi.spyOn(watching, "watchChat").mockResolvedValue({} as never);
  const join = vi.spyOn(meetings, "meetingAction").mockResolvedValue("已把机器人拉进会议");
  const execute = (["invite-bot", "capture", "watch", "meeting-bot"] as const).map(type => vi.spyOn(ruleAction("lark", type)!, "execute"));

  const rule = ruleWith(
    { type: "invite-bot" }, { type: "capture" }, { type: "watch", spec: "qa", on: "all", reply: "draft" },
  );
  expect(await runActions(app, rule, message, "")).toEqual([
    { action: "invite-bot", ok: true, detail: "已把机器人加进 项目 A 群" },
    { action: "capture", ok: true, detail: "已设为与本人有关并采集（3 条新消息）" },
    { action: "watch", ok: true, detail: "之后的消息交给 qa（回复：draft）" },
  ]);
  expect(invite).toHaveBeenCalledExactlyOnceWith(app, "oc_project");
  expect(capture).toHaveBeenCalledExactlyOnceWith(app, "oc_project", "项目 A 群");
  expect(watch).toHaveBeenCalledExactlyOnceWith(app, "oc_project", { spec: "qa", on: "all", pattern: undefined, reply: "draft", note: "规则「项目 A」" });

  const plan = { type: "meeting-bot", bots: ["main"], confirm: false, record: false, spec: "", leaveWithOwner: false };
  const meetingRule = ruleWith(plan);
  expect(await runActions(app, meetingRule, meeting, "")).toEqual([{ action: "meeting-bot", ok: true, detail: "已把机器人拉进会议" }]);
  expect(join).toHaveBeenCalledExactlyOnceWith(app, { ...meetingRule.actions[0], ruleId: "rule_a", ruleName: "项目 A", ruleDescription: "项目 A 的群", ruleSpace: undefined }, meeting);

  // Each went through its handler once, for the installation's account on all three counts.
  const identity = { userId: "owner", loginUserId: "owner", decisionUserId: "owner" };
  for (const spy of execute) expect(spy).toHaveBeenCalledOnce();
  for (const spy of execute) expect(spy.mock.calls[0][1]).toEqual(identity);
});

it("飞书模块关着时这几个动作都没有处理者：各自记一条失败，后面的动作照做，飞书函数不调用", async () => {
  syncModules({ modules: { disabled: ["lark"] } });
  const invite = vi.spyOn(invites, "inviteOwnBot");
  const capture = vi.spyOn(personal, "captureChatNow");
  const watch = vi.spyOn(watching, "watchChat");
  const join = vi.spyOn(meetings, "meetingAction");
  const cli = vi.fn();
  setLarkCliForTests(cli);
  const rule = ruleWith(
    { type: "invite-bot" }, { type: "capture" }, { type: "watch", spec: "qa", on: "all", reply: "draft" },
    { type: "meeting-bot", bots: ["main"], confirm: false, record: false, spec: "", leaveWithOwner: false },
  );
  const results = await runActions(app, rule, { ...message, meeting: meeting.meeting }, "");
  expect(results).toEqual(["invite-bot", "capture", "watch", "meeting-bot"].map(action => ({
    action, ok: false, detail: `没有启用飞书，规则动作「${action}」没法执行`,
  })));
  for (const spy of [invite, capture, watch, join]) expect(spy).not.toHaveBeenCalled();
  expect(cli).not.toHaveBeenCalled();
});

function fakeLark() {
  const sent: { chat: string; uuid?: string }[] = [];
  const cli: string[][] = [];
  setLarkClient({ im: { message: { create: async ({ data }: { data: { receive_id: string; uuid?: string } }) => {
    sent.push({ chat: data.receive_id, uuid: data.uuid });
    return { code: 0, data: { message_id: `om_sent_${sent.length}` } };
  } } } });
  setLarkCliForTests(async (args) => {
    cli.push(args);
    if (args.includes("+chat-members-list")) return { data: { bots: [] } };
    if (args.includes("+chat-create")) return { data: { chat_id: "oc_made" } };
    return { data: {} };
  });
  // The main bot's channel instance, as startLarkBot registers it: forwards post through it.
  lark.push(registerChannel(app, larkChannelInstance(app, "main")));
  return { sent, cli };
}
const audits = async () => (await one<{ n: number }>(app.db, "select count(*) n from audit_events"))!.n;

it("forward 经飞书处理者找目标：拉机器人进群、建三人群只建一次，审计和搬迁前一样不写", async () => {
  const { sent, cli } = fakeLark();
  const groups = vi.spyOn(forwardGroups, "forwardGroup");
  const execute = vi.spyOn(ruleAction("lark", "forward")!, "execute");
  const before = await audits();

  const toGroup = ruleWith({ type: "forward", to: { chatId: "oc_duty", name: "值班群", kind: "group" }, note: "" });
  expect(await runActions(app, toGroup, message, "")).toEqual([
    { action: "forward", ok: true, detail: "已转发到「值班群」，已用你的身份把机器人拉进「值班群」" },
  ]);
  expect(groups).toHaveBeenLastCalledWith(app, "项目 A", { chatId: "oc_duty", name: "值班群", kind: "group" }, undefined);
  expect(cli.filter(a => a.includes("chat.members"))).toHaveLength(1);

  const toPerson = ruleWith({ type: "forward", to: { chatId: "oc_wang", name: "小王", kind: "p2p" }, note: "" });
  await run(app.db, "insert into lark_messages(message_id, chat_id, sender_id, sender_name, sender_kind, msg_type, content, create_ms, mentions) values('om_p','oc_wang','ou_wang','小王','user','text','在吗',1,'[]')");
  const first = await runActions(app, toPerson, message, "");
  expect(first[0]).toMatchObject({ ok: true, detail: "已转发到「小王」，已用你的身份建群「项目 A：小王」（你、小王 和机器人）" });
  const again = await runActions(app, toPerson, { ...message, key: "lark:om_b", message: { ...message.message!, id: "om_b" } }, "");
  expect(again[0]).toMatchObject({ ok: true, detail: "已转发到「小王」" });
  expect(cli.filter(a => a.includes("+chat-create"))).toHaveLength(1);
  expect(sent.map(s => s.chat)).toEqual(["oc_duty", "oc_made", "oc_made"]);
  expect(new Set(sent.map(s => s.uuid)).size).toBe(3);
  expect(await audits()).toBe(before);

  const identity = { userId: "owner", loginUserId: "owner", decisionUserId: "owner" };
  expect(execute).toHaveBeenCalledTimes(3);
  for (const call of execute.mock.calls) expect(call[1]).toEqual(identity);
  // 有人找你 borrows the same lookup, for the installation's account.
  expect(await targetChat(app, "有人找你", { chatId: "oc_wang", name: "小王", kind: "p2p" })).toEqual({ chatId: "oc_made", note: "" });
  expect(execute.mock.calls[3][1]).toEqual(identity);
});

it("飞书模块关着时 forward 没有处理者：和没配飞书一样记失败，不建群、不发消息", async () => {
  const { sent, cli } = fakeLark();
  syncModules({ modules: { disabled: ["lark"] } });
  const rule = ruleWith({ type: "forward", to: { chatId: "oc_wang", name: "小王", kind: "p2p" }, note: "" });
  expect(await runActions(app, rule, message, "")).toEqual([
    { action: "forward", ok: false, detail: "没有配置飞书机器人（lark.appId），没法转发" },
  ]);
  await expect(targetChat(app, "有人找你", { chatId: "oc_duty", name: "值班群", kind: "group" })).rejects.toThrow("没有配置飞书机器人");
  expect(cli).toEqual([]);
  expect(sent).toEqual([]);
});

const meetingRule = {
  trigger: { event: "meeting", once: "event", waitMinutes: 0, unless: [], meetingFrom: "both" },
  actions: [actionSchema.parse({ type: "meeting-bot", bots: ["main"], confirm: false, record: false, spec: "", leaveWithOwner: false, answer: true })],
  enabled: true,
} as never;

it("权限检查经飞书登记的 permissionChecks：报告和直接调用飞书的检查相同", async () => {
  setLarkCliForTests(async (args) => (args[0] === "auth" && args[1] === "scopes" ? { userScopes: [] } : { data: {} }));
  const check = vi.spyOn(permissionCheck("lark")!, "check");
  const direct = await larkRulePermissions(app, meetingRule);
  const report = await rulePermissions(app, meetingRule);
  expect(report).toEqual(direct);
  expect(report.issues.length + report.notes.length).toBeGreaterThan(0);
  expect(check).toHaveBeenCalledOnce();
  expect(check.mock.calls[0][1]).toEqual({ userId: "owner", loginUserId: "owner", decisionUserId: "owner" });
});

it("飞书模块关着时没有权限检查：返回空报告，不调 lark-cli", async () => {
  const cli = vi.fn();
  setLarkCliForTests(cli);
  syncModules({ modules: { disabled: ["lark"] } });
  const report = await rulePermissions(app, meetingRule);
  expect(report).toEqual({ issues: [], notes: [], ok: [] });
  expect(permissionText(report)).toBe("权限检查：需要的权限都在");
  expect(cli).not.toHaveBeenCalled();
});
