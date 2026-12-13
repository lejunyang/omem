import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../src/core/app.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import * as invites from "../../../src/adapters/channels/lark/identity/lark-invite.ts";
import * as personal from "../../../src/adapters/channels/lark/lark-personal.ts";
import * as meetings from "../../../src/adapters/channels/lark/lark-meetings.ts";
import * as watching from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { runActions } from "../../../src/loops/rules/actions.ts";
import { ruleAction } from "../../../src/loops/rules/channel-points.ts";
import { actionSchema, type Rule, type RuleAction, type RuleEvent } from "../../../src/loops/rules/types.ts";
import { testApp } from "../../helpers.ts";

let app: App;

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

beforeEach(() => {
  app = testApp();
  app.config.lark.enabled = true;
  app.config.lark.appId = "cli_project";
  mkdirSync(join(app.libraryDir, "_agents"), { recursive: true });
  writeFileSync(join(app.libraryDir, "_agents", "qa.md"), "---\ndescription: 回答项目 A 的问题\n---\n回答问题。\n");
});
afterEach(() => {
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
