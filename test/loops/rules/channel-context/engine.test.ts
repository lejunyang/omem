import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import * as connections from "../../../../src/kernel/identity/connections/connections.ts";
import * as inbox from "../../../../src/kernel/agent/session/inbox.ts";
import { larkActor, setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import * as docs from "../../../../src/adapters/channels/lark/docs/lark-doc-events.ts";
import * as groups from "../../../../src/adapters/channels/lark/identity/forward-group.ts";
import * as personal from "../../../../src/adapters/channels/lark/lark-personal.ts";
import * as meetings from "../../../../src/adapters/channels/lark/lark-meetings.ts";
import * as points from "../../../../src/loops/rules/channel-points.ts";
import { dispatchRuleEvent, judge, testRule } from "../../../../src/loops/rules/engine.ts";
import { listFirings, saveRule } from "../../../../src/loops/rules/store.ts";
import { listSituations, requireInstance, routeSituation } from "../../../../src/loops/situations/instances.ts";
import { saveSituation } from "../../../../src/loops/situations/settings.ts";
import { ruleInputSchema, type RuleEvent, type RuleInput } from "../../../../src/loops/rules/types.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

let app: App;
const at = Date.UTC(2026, 0, 15, 12);
const chatId = "oc_context";
const link = "https://tenant.larkoffice.com/wiki/WikiProjectA";
const input = (over: Partial<RuleInput> = {}) => ruleInputSchema.parse({
  name: "项目 A 规则", description: "检查项目 A", judge: "code",
  conditions: { field: "message.mentionsOwner", op: "is", value: true },
  actions: [{ type: "notify", urgent: false }], ...over,
});
const channel = () => points.ruleContext("lark")! as Required<points.RuleContextChannel>;
const event = (): RuleEvent => ({
  key: "lark:om_context", kind: "message", at: new Date(at).toISOString(), via: "capture",
  chat: { id: chatId, name: "项目 A", kind: "group" },
  sender: { name: "小王", kind: "user" },
  message: { id: "om_context", text: "请查看", type: "text", mentionsOwner: true, mentionsBot: false },
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
  app = await testApp();
  testLarkConfig(app).appId = "cli_project";
  groups.forgetChatBots(chatId);
  // Every CLI read in these tests uses a fake client, including unexpected reads.
  setLarkCliForTests(async () => { throw new Error("没有安排这次读取"); });
});
afterEach(() => {
  vi.restoreAllMocks();
  setLarkCliForTests(null);
  groups.forgetChatBots(chatId);
  syncModules({ modules: { disabled: [] } });
  app.db.close();
  vi.useRealTimers();
});
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

function docEvent(token = "DocProjectA"): RuleEvent {
  return { key: `doc:${token}`, kind: "doc", at: new Date(at).toISOString(), via: "doc",
    doc: { token, type: "docx", title: "项目 A 方案", url: link } };
}
async function dispatchDoc(token = "DocProjectA") {
  const rule = await saveRule(app, input({ enabled: true, trigger: { event: "doc", docs: [link] }, conditions: null }), "user", "owner");
  await dispatchRuleEvent(app, docEvent(token), candidate => candidate.id === rule.id);
  return listFirings(app, rule.id);
}
async function seedMessages() {
  await run(app.db, "insert into lark_cursors(chat_id,name,chat_mode) values(?,?,?)", chatId, "项目 A", "group");
  for (const [id, kind, mentions, time] of [
    ["om_older", "user", '[{"id":"ou_capture"}]', at - 1000],
    ["om_owner", "owner", '[{"id":"ou_capture"}]', at],
    ["om_other", "user", '[{"id":"ou_other"}]', at + 1000],
    ["om_system", "system", '[{"id":"ou_capture"}]', at],
    ["om_outside", "user", '[{"id":"ou_capture"}]', at - 4 * 86400_000],
  ] as const) {
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_id,sender_name,sender_kind,msg_type,content,create_ms,mentions) values(?,?,?,?,?,?,?,?,?)",
      id, chatId, kind === "owner" ? "ou_capture" : "ou_wang", kind === "owner" ? "本人" : "小王", kind, "text", "请查看", time, mentions);
  }
}
async function seedMeetings() {
  for (let i = 0; i < 35; i++) {
    const started = new Date(at - i * 86400_000).toISOString();
    await run(app.db, "insert into lark_meetings(meeting_id,topic,status,started_at,updated_at,participants,invited,owner_in,chat_id,chat_name) values(?,?,?,?,?,?,?,?,?,?)",
      `m_${i}`, `项目 A 评审 ${i}`, "seen", started, started,
      JSON.stringify([{ id: "ou_wang", name: "小王" }, { id: "ou_lin", name: "小林" }]), 3, i === 0 ? 0 : 1, i === 0 ? chatId : null, i === 0 ? "项目 A" : null);
  }
}

it("文档范围经扩展点调用原链接匹配，保留知识库订阅和未命中的结果", async () => {
  await run(app.db, "insert into lark_doc_subscriptions(file_token,file_type,link,node_token,status,attempted_at) values(?,?,?,?,?,?)", "DocProjectA", "docx", link, "WikiProjectA", "subscribed", new Date(at).toISOString());
  const handler = vi.spyOn(channel(), "matchesDoc");
  const original = vi.spyOn(docs, "linkIsDoc");
  expect(await dispatchDoc()).toHaveLength(1);
  expect(handler).toHaveBeenCalledWith(app, link, "DocProjectA");
  expect(original).toHaveBeenCalledWith(app, link, "DocProjectA");
  expect(await dispatchDoc("DocOther")).toEqual([]);
});

it("群机器人经扩展点调用原读取，保留一天缓存、命令和当前登录上下文", async () => {
  const calls: { args: string[]; actor?: string }[] = [];
  setLarkCliForTests(async (args, _cwd, actor) => {
    calls.push({ args, actor });
    return { data: { bots: [{ app_id: "cli_project", bot_name: "项目 A 助手" }] } };
  });
  const handler = vi.spyOn(channel(), "chatBots");
  const original = vi.spyOn(groups, "chatBots");
  const rule = { id: "r_context", ...input({ conditions: { all: [
    { field: "chat.hasOwnBot", op: "is", value: true }, { field: "chat.bots", op: "contains", value: "项目 A 助手" },
  ] } }) };
  expect((await judge(app, rule, event())).match).toBe(true);
  vi.setSystemTime(at + 86400_000 - 1);
  expect((await judge(app, rule, event())).match).toBe(true);
  expect(calls).toEqual([{ args: ["im", "+chat-members-list", "--chat-id", chatId, "--member-types", "bot", "--page-all", "--as", "user", "--format", "json"], actor: undefined }]);
  vi.setSystemTime(at + 86400_000);
  expect((await judge(app, rule, event())).match).toBe(true);
  expect(calls).toHaveLength(2);
  expect(handler).toHaveBeenCalledWith(app, chatId);
  expect(original).toHaveBeenCalledWith(app, chatId);
  groups.forgetChatBots(chatId);
  vi.spyOn(connections, "accessToken").mockResolvedValue("test-token");
  await larkActor.run({ app, userId: "reader" }, () => judge(app, rule, event()));
  expect(calls.at(-1)?.actor).toBe("reader");
});

it("非本机 previewUser 不调用群机器人处理者", async () => {
  const member = await createUser(app, { name: "小林", role: "member" });
  const handler = vi.spyOn(channel(), "chatBots");
  const rule = { id: "r_context", ...input({ conditions: { field: "chat.hasOwnBot", op: "is", value: false } }) };
  expect((await judge(app, rule, event(), { previewUser: member.id })).match).toBe(false);
  expect(handler).not.toHaveBeenCalled();
});

it("读取群机器人失败仍是读不到，负向条件也不命中", async () => {
  const cli = vi.fn(async () => { throw new Error("读取失败"); });
  setLarkCliForTests(cli);
  const rule = { id: "r_context", ...input({ conditions: { field: "chat.hasOwnBot", op: "is", value: false } }) };
  expect((await judge(app, rule, event())).match).toBe(false);
  expect((await judge(app, rule, event())).match).toBe(false);
  expect(cli).toHaveBeenCalledOnce();
});

it("试消息规则经扩展点读取采集账号 id，保留抽样、本人和点名判断", async () => {
  await seedMessages();
  const actors: (string | undefined)[] = [];
  const cli = vi.fn(async (_args: string[], _cwd?: string, actor?: string) => {
    actors.push(actor);
    return { data: { identities: { user: { openId: "ou_capture" } } } };
  });
  setLarkCliForTests(cli);
  const handler = vi.spyOn(channel(), "capturedOwnerId");
  const original = vi.spyOn(personal, "ownerOpenId");
  const got = await testRule(app, "owner", input(), { limit: 2 });
  expect(got).toEqual({ checked: 2, matches: [{ messageId: "om_owner", chat: "项目 A", sender: "本人", text: "请查看", at: new Date(at).toISOString(), reason: "@ 了本人", by: "code" }], note: "" });
  expect(handler).toHaveBeenCalledOnce();
  expect(original).toHaveBeenCalledOnce();
  expect(cli).toHaveBeenCalledWith(["auth", "status", "--json", "--verify"], undefined, undefined);
  expect(actors).toEqual([undefined]);
  const mine = await testRule(app, "owner", input({ conditions: { field: "sender.kind", op: "equals", value: "owner" } }));
  expect(mine.matches.map(match => match.messageId)).toEqual(["om_owner"]);
  vi.spyOn(connections, "accessToken").mockResolvedValue("test-token");
  await larkActor.run({ app, userId: "reader" }, () => testRule(app, "owner", input()));
  expect(actors.at(-1)).toBe("reader");
});

it("没有样本或非本机试规则不读采集账号 id", async () => {
  const handler = vi.spyOn(channel(), "capturedOwnerId");
  expect((await testRule(app, "owner", input())).checked).toBe(0);
  await seedMessages();
  const member = await createUser(app, { name: "小林", role: "member" });
  await testRule(app, member.id, input());
  expect(handler).not.toHaveBeenCalled();
});

it("采集账号 id 读取失败仍为 undefined，试消息不命中点名条件", async () => {
  await seedMessages();
  vi.spyOn(channel(), "capturedOwnerId").mockRejectedValue(new Error("读取失败"));
  expect((await testRule(app, "owner", input())).matches).toEqual([]);
});

it("试会议规则经扩展点取最近 30 条，保留顺序、入会筛选和输出文字", async () => {
  await seedMeetings();
  const handler = vi.spyOn(channel(), "recentMeetings");
  const original = vi.spyOn(meetings, "recentMeetingEvents");
  const got = await testRule(app, "owner", input({ trigger: { event: "meeting" }, conditions: null }));
  expect(got.checked).toBe(30);
  expect(got.matches.map(match => match.messageId)).toEqual(Array.from({ length: 29 }, (_, i) => `m_${i + 1}`));
  expect(got.matches[0]).toEqual({ messageId: "m_1", chat: "项目 A 评审 1", sender: "在会 2 人 · 会邀 3 人", text: "小王、小林", at: new Date(at - 86400_000).toISOString(), reason: "每场会议", by: "code" });
  expect(got.note).toBe("");
  expect(handler).toHaveBeenCalledWith(app, 30);
  expect(original).toHaveBeenCalledWith(app, 30);
  const group = await testRule(app, "owner", input({ trigger: { event: "meeting", meetingFrom: "group" }, conditions: null }));
  expect(group.matches[0].chat).toBe("项目 A 评审 0（群「项目 A」，你不在会上）");
});

function disableLark() {
  syncModules({ modules: { disabled: ["lark"] } });
  expect(points.ruleContext("lark")).toBeNull();
}

it("飞书模块关着：文档链接不匹配", async () => {
  const original = vi.spyOn(docs, "linkIsDoc");
  disableLark();
  expect(await dispatchDoc()).toEqual([]);
  expect(original).not.toHaveBeenCalled();
});

it("飞书模块关着：群机器人按 null 处理，正负条件均不命中", async () => {
  const original = vi.spyOn(groups, "chatBots");
  disableLark();
  for (const value of [true, false]) {
    const rule = { id: "r_context", ...input({ conditions: { field: "chat.hasOwnBot", op: "is", value } }) };
    expect((await judge(app, rule, event())).match).toBe(false);
  }
  expect(original).not.toHaveBeenCalled();
});

it("飞书模块关着：采集账号 id 为 undefined，仍保留已有样本", async () => {
  await seedMessages();
  const original = vi.spyOn(personal, "ownerOpenId");
  disableLark();
  const got = await testRule(app, "owner", input());
  expect(got).toEqual({ checked: 3, matches: [], note: "" });
  expect(original).not.toHaveBeenCalled();
});

it("飞书模块关着：最近会议为空，保留原无会议提示", async () => {
  await seedMeetings();
  const original = vi.spyOn(meetings, "recentMeetingEvents");
  disableLark();
  expect(await testRule(app, "owner", input({ trigger: { event: "meeting" }, conditions: null }))).toEqual({
    checked: 0, matches: [], note: "还没有记录到会议（启用会议规则后，omem 才开始留意你入会和机器人所在的群里发起的会议）",
  });
  expect(original).not.toHaveBeenCalled();
});

it("已登记处理者省略四个可选方法时，规则入口同样返回约定空结果", async () => {
  vi.spyOn(points, "ruleContext").mockReturnValue({ id: "lark", label: "测试渠道", discussion: async () => [], search: async () => [] });
  await seedMessages();
  expect(await dispatchDoc()).toEqual([]);
  expect((await judge(app, { id: "r_context", ...input({ conditions: { field: "chat.bots", op: "contains", value: "项目 A 助手" } }) }, event())).match).toBe(false);
  expect((await testRule(app, "owner", input())).matches).toEqual([]);
  expect((await testRule(app, "owner", input({ trigger: { event: "meeting" }, conditions: null }))).checked).toBe(0);
});

it.each([true, false])("持续跟进结束条件经扩展点读群机器人，飞书启用 %s", async enabled => {
  // Starting and closing a turn is stubbed; the rule signal, extension and end condition run normally.
  vi.spyOn(inbox, "receive").mockResolvedValue({ runId: null } as Awaited<ReturnType<typeof inbox.receive>>);
  const { context } = await saveSituation(app, "owner", {
    name: "项目 A 跟进", note: "机器人入群后结束", knobs: { instanceKey: "chat", firstLook: false,
      endWhen: { field: "chat.hasOwnBot", op: "is", value: true } },
    rule: { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code", conditions: { field: "message.text", op: "contains", value: "请查看" } },
  });
  await routeSituation(app, context, event(), "r_context");
  const [instance] = await listSituations(app, "owner", { contextId: context.id });
  const handler = vi.spyOn(channel(), "chatBots");
  const cli = vi.fn(async (_args: string[], _cwd?: string, _actor?: string) => ({ data: { bots: [{ app_id: "cli_project", name: "项目 A 助手" }] } }));
  setLarkCliForTests(cli);
  if (!enabled) disableLark();
  await dispatchRuleEvent(app, { ...event(), key: "lark:om_end", message: { ...event().message!, id: "om_end" } }, () => false);
  expect((await requireInstance(app, "owner", instance.id)).status).toBe(enabled ? "ended" : "active");
  if (enabled) {
    expect(handler).toHaveBeenCalledWith(app, chatId);
    expect(cli).toHaveBeenCalledWith(expect.arrayContaining(["+chat-members-list", "--as", "user"]), undefined, undefined);
  } else {
    expect(handler).not.toHaveBeenCalled();
    expect(cli).not.toHaveBeenCalled();
  }
});

it("自有应用处理者只认主应用，额外机器人及缺少应用 id 都不命中", async () => {
  testLarkConfig(app).bots.push({ id: "helper", enabled: true, appId: "cli_helper", agent: "assistant" });
  const own = vi.spyOn(channel(), "isOwnApp");
  const bots = vi.spyOn(channel(), "chatBots");
  const rule = { id: "r_own", ...input({ conditions: { field: "chat.hasOwnBot", op: "is", value: true } }) };
  bots.mockResolvedValue([{ appId: "cli_helper", name: "项目 A 助手" }, { name: "其它机器人" }]);
  expect((await judge(app, rule, event())).match).toBe(false);
  expect(own).toHaveBeenCalledExactlyOnceWith(app, "cli_helper");
  bots.mockResolvedValue([{ appId: "cli_project", name: "项目 A 主助手" }]);
  expect((await judge(app, rule, event())).match).toBe(true);
  expect(own).toHaveBeenLastCalledWith(app, "cli_project");
});

it("没配主机器人的应用时，群里有没有自己的机器人保持未知，机器人送达事件仍命中", async () => {
  testLarkConfig(app).appId = undefined;
  const bots = vi.spyOn(channel(), "chatBots").mockResolvedValue([{ appId: "cli_other", name: "其它机器人" }]);
  const own = vi.spyOn(channel(), "isOwnApp");
  for (const value of [true, false]) {
    const rule = { id: "r_own", ...input({ conditions: { field: "chat.hasOwnBot", op: "is", value } }) };
    expect((await judge(app, rule, event())).match).toBe(false);
  }
  expect((await judge(app, { id: "r_own", ...input({ conditions: { field: "chat.hasOwnBot", op: "is", value: true } }) }, { ...event(), via: "bot" })).match).toBe(true);
  expect(bots).not.toHaveBeenCalled();
  expect(own).not.toHaveBeenCalled();
});

it("规则在模块关闭后仍认机器人送达事件，群列表命中旧主应用不再命中", async () => {
  const bots = vi.spyOn(channel(), "chatBots").mockResolvedValue([{ appId: "cli_project", name: "项目 A 助手" }]);
  const own = vi.spyOn(channel(), "isOwnApp");
  const rule = { id: "r_own", ...input({ conditions: { field: "chat.hasOwnBot", op: "is", value: true } }) };
  expect((await judge(app, rule, event())).match).toBe(true);
  bots.mockClear(); own.mockClear();
  disableLark();
  expect((await judge(app, rule, event())).match).toBe(false);
  expect((await judge(app, rule, { ...event(), via: "bot" })).match).toBe(true);
  expect(bots).not.toHaveBeenCalled();
  expect(own).not.toHaveBeenCalled();
});

it("规则处理者缺少 isOwnApp 时保持未知，机器人送达事件仍命中", async () => {
  const bots = vi.fn(async () => [{ appId: "cli_project", name: "项目 A 助手" }]);
  vi.spyOn(points, "ruleContext").mockReturnValue({ id: "lark", label: "测试渠道", chatBots: bots, discussion: async () => [], search: async () => [] });
  for (const value of [true, false]) {
    const rule = { id: "r_own", ...input({ conditions: { field: "chat.hasOwnBot", op: "is", value } }) };
    expect((await judge(app, rule, event())).match).toBe(false);
  }
  expect((await judge(app, { id: "r_own", ...input({ conditions: { field: "chat.hasOwnBot", op: "is", value: true } }) }, { ...event(), via: "bot" })).match).toBe(true);
  expect(bots).not.toHaveBeenCalled();
});

it.each([true, false])("持续跟进结束只认主应用，额外应用不结束，模块关闭 %s", async disabled => {
  vi.spyOn(inbox, "receive").mockResolvedValue({ runId: null } as Awaited<ReturnType<typeof inbox.receive>>);
  testLarkConfig(app).bots.push({ id: "helper", enabled: true, appId: "cli_helper", agent: "assistant" });
  const { context } = await saveSituation(app, "owner", {
    name: "项目 A 跟进", note: "主机器人入群后结束", knobs: { instanceKey: "chat", firstLook: false,
      endWhen: { field: "chat.hasOwnBot", op: "is", value: true } },
    rule: { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code", conditions: { field: "message.text", op: "contains", value: "请查看" } },
  });
  await routeSituation(app, context, event(), "r_own");
  const [instance] = await listSituations(app, "owner", { contextId: context.id });
  const bots = vi.spyOn(channel(), "chatBots").mockResolvedValue([{ appId: "cli_helper", name: "项目 A 助手" }]);
  const own = vi.spyOn(channel(), "isOwnApp");
  if (disabled) disableLark();
  const signal = (id: string, via: RuleEvent["via"] = "capture") => dispatchRuleEvent(app, { ...event(), via, key: `lark:${id}`, message: { ...event().message!, id } }, () => false);
  await signal("om_extra");
  expect((await requireInstance(app, "owner", instance.id)).status).toBe("active");
  bots.mockResolvedValue([{ appId: "cli_project", name: "项目 A 主助手" }]);
  await signal("om_main");
  expect((await requireInstance(app, "owner", instance.id)).status).toBe(disabled ? "active" : "ended");
  if (disabled) {
    await signal("om_bot", "bot");
    expect((await requireInstance(app, "owner", instance.id)).status).toBe("ended");
    expect(bots).not.toHaveBeenCalled();
    expect(own).not.toHaveBeenCalled();
  } else {
    expect(own).toHaveBeenCalledWith(app, "cli_helper");
    expect(own).toHaveBeenCalledWith(app, "cli_project");
  }
});
