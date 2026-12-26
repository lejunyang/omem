import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import type { App } from "../../../src/core/app.ts";
import { one, run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import * as connections from "../../../src/kernel/identity/connections/connections.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { larkActor, setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import * as personal from "../../../src/adapters/channels/lark/lark-personal.ts";
import { ruleContext, type RuleChannelIdentity } from "../../../src/loops/rules/channel-points.ts";
import { discussion, engagement } from "../../../src/loops/rules/context.ts";
import { pollFastRules } from "../../../src/loops/rules/fast.ts";
import { saveRule } from "../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import * as engine from "../../../src/loops/rules/engine.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

let app: App;
const identity: RuleChannelIdentity = { userId: "owner", loginUserId: "owner", decisionUserId: "owner" };
const at = Date.parse("2026-12-13T01:00:00Z");
const event: RuleEvent = { key: "lark:om_trigger", kind: "message", at: new Date(at).toISOString(), via: "capture",
  chat: { id: "oc_project", name: "项目 A", kind: "group" }, sender: { name: "小王", kind: "user" },
  message: { id: "om_trigger", text: "请查看", type: "text", mentionsOwner: true, mentionsBot: false } };
const message = (id: string, text: string, sender = "ou_wang", time = at) => ({ message_id: id, chat_id: "oc_project", msg_type: "text",
  create_time: String(time), sender: { id: sender, name: sender === "ou_owner" ? "本人" : "小王", sender_type: "user" }, content: JSON.stringify({ text }) });

beforeEach(async () => { app = await testApp(); testLarkConfig(app).appId = "cli_project"; });
afterEach(() => {
  vi.restoreAllMocks(); setLarkCliForTests(null); syncModules({ modules: { disabled: [] } });
  app.db.close(); rmSync(app.home, { recursive: true, force: true });
});

it.each([null, "omt_project"])("讨论经处理者保留原列表命令和消息字段（话题 %s）", async topicId => {
  const calls: string[][] = [];
  setLarkCliForTests(async args => {
    calls.push(args);
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    return { data: { messages: [message("om_owner", "我来查看", "ou_owner"),
      { ...message("om_bot", "正在处理"), sender: { id: "cli_project", name: "项目 A 助手", sender_type: "app" } },
      { ...message("om_deleted", "已删"), deleted: true }, { ...message("om_system", "系统"), msg_type: "system" }] } };
  });
  const got = await ruleContext("lark")!.discussion(app, identity, "oc_project", topicId, at - 60_000);
  expect(got).toEqual([
    { id: "om_owner", at, who: "本人", kind: "owner", text: "我来查看", parentId: null, topicId },
    { id: "om_bot", at, who: "omem 机器人", kind: "bot", text: "正在处理", parentId: null, topicId },
  ]);
  const args = topicId ? ["im", "+threads-messages-list", "--thread", topicId, "--order", "desc"]
    : ["im", "+chat-messages-list", "--chat-id", "oc_project", "--order", "desc", "--start", "2026-12-13T00:59:00+00:00", "--end", expect.any(String)];
  expect(calls[0]).toEqual([...args, "--page-size", "50", "--no-reactions", "--as", "user", "--format", "json"]);
});

it("讨论仍在规则层合并存储、覆盖重复消息、排序和判参与", async () => {
  await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms,sender_name,sender_kind,content) values(?,?,?,?,?,?)",
    "om_trigger", "oc_project", at, "小王", "user", "旧内容");
  setLarkCliForTests(async args => args[0] === "auth" ? { data: { identities: { user: { openId: "ou_owner" } } } }
    : { data: { messages: [message("om_trigger", "请查看"), message("om_owner", "我来查看", "ou_owner", at - 1000), message("om_old", "窗外", "ou_wang", at - 3600_000)] } });
  const got = await discussion(app, event);
  expect(got.map(m => [m.id, m.text])).toEqual([["om_owner", "我来查看"], ["om_trigger", "请查看"]]);
  expect(engagement(event, got)).toEqual({ ownerEngaged: true, answered: false });
});

it("搜索经处理者保留群点名、私聊命令和原规则事件字段", async () => {
  const calls: string[][] = [];
  setLarkCliForTests(async args => {
    calls.push(args);
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    return { data: { has_more: false, messages: args.includes("p2p") ? [message("om_request", "请查看")] : [] } };
  });
  const got = await ruleContext("lark")!.search(app, identity, ["查看"], at - 60_000, at);
  expect(got).toEqual([{ key: "lark:om_request", kind: "message", at: new Date(at).toISOString(), via: "capture", sourceSpaces: ["personal"],
    chat: { id: "oc_project", name: "小王", kind: "p2p" }, sender: { id: "ou_wang", name: "小王", email: null, kind: "user", guest: true },
    message: { id: "om_request", text: "请查看", type: "text", mentionsOwner: false, mentionsBot: false, topicId: null, cardTitle: null } }]);
  const tail = ["--start", "2026-12-13T00:59:00+00:00", "--end", "2026-12-13T01:00:00+00:00", "--page-size", "50", "--no-reactions", "--as", "user", "--format", "json"];
  expect(calls.filter(args => args[0] === "im")).toEqual([
    ["im", "+messages-search", "--query", "查看", "--at-chatter-ids", "ou_owner", "--chat-type", "group", ...tail],
    ["im", "+messages-search", "--query", "查看", "--chat-type", "p2p", ...tail],
  ]);
});

it("处理者使用指定人的登录，三种读取都保留该身份", async () => {
  const member = await createUser(app, { name: "小林", role: "member" });
  vi.spyOn(connections, "accessToken").mockResolvedValue("test-token");
  const seen: string[] = [];
  setLarkCliForTests(async args => {
    seen.push(larkActor.getStore()!.userId);
    return args[0] === "auth" ? { data: { identities: { user: { openId: "ou_member" } } } } : { data: { messages: [], has_more: false } };
  });
  const as = { userId: member.id, loginUserId: member.id, decisionUserId: member.id };
  const channel = ruleContext("lark")!;
  await channel.discussion(app, as, "oc_project", null, at);
  await channel.search(app, as, ["查看"], at, at + 1000);
  await channel.waitMessages!(app, as, "oc_project", at, at + 1000);
  expect(seen.length).toBeGreaterThan(4);
  expect(new Set(seen)).toEqual(new Set([member.id]));
});

it.each(["group", "p2p"] as const)("搜索的 %s 消息跨词、跨页重复时只转换一次", async kind => {
  const convert = vi.spyOn(personal, "capturedRuleMessage");
  const searches: string[][] = [];
  const m = { ...message("om_request", "请查看进度"), mentions: [{ id: "ou_owner" }] };
  setLarkCliForTests(async args => {
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    searches.push(args);
    if (!args.includes(kind)) return { data: { messages: [], has_more: false } };
    return { data: { messages: [m, m], has_more: !args.includes("--page-token"), page_token: "next" } };
  });
  const got = await ruleContext("lark")!.search(app, identity, ["查看", "进度"], at - 60_000, at);
  expect(searches.filter(args => args.includes(kind))).toHaveLength(4);
  expect(convert).toHaveBeenCalledOnce();
  expect(got).toHaveLength(1);
  expect(got[0]).toMatchObject({ key: "lark:om_request", chat: { kind }, sourceSpaces: ["personal"],
    message: { id: "om_request", text: "请查看进度", mentionsOwner: true } });
});

it("未点名的群消息先占去重位置，后续搜索不再转换或分派", async () => {
  await fastRule();
  await saveRule(app, { name: "项目 A 进度", description: "查看进度", enabled: true, trigger: { event: "message", fast: true },
    conditions: { field: "message.text", op: "contains", value: "进度" }, actions: [{ type: "notify" }] } as never, "user", "owner");
  const convert = vi.spyOn(personal, "capturedRuleMessage");
  const dispatch = vi.spyOn(engine, "dispatchRuleEvent").mockResolvedValue(undefined);
  setLarkCliForTests(async args => {
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    const m = message("om_unaddressed", "请查看进度", "ou_wang", Date.now());
    return { data: { messages: [{ ...m, ...(args.includes("进度") ? { mentions: [{ id: "ou_owner" }] } : {}) }], has_more: false } };
  });
  const got = await ruleContext("lark")!.search(app, identity, ["查看", "进度"], at - 60_000, at);
  expect(got).toHaveLength(1);
  expect(got[0]).toMatchObject({ chat: { kind: "group" }, message: { id: "om_unaddressed", mentionsOwner: false } });
  expect(await pollFastRules(app)).toBe(0);
  expect(convert).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

async function fastRule() {
  return saveRule(app, { name: "项目 A", description: "查看消息", enabled: true, trigger: { event: "message", fast: true },
    conditions: { field: "message.text", op: "contains", value: "查看" }, actions: [{ type: "notify" }] } as never, "user", "owner");
}

it("快速搜索仍在规则层去重并只分派该批规则", async () => {
  const rule = await fastRule();
  const dispatch = vi.spyOn(engine, "dispatchRuleEvent").mockResolvedValue(undefined);
  setLarkCliForTests(async args => args[0] === "auth" ? { data: { identities: { user: { openId: "ou_owner" } } } }
    : { data: { messages: args.includes("p2p") ? [message("om_request", "请查看"), message("om_request", "请查看")] : [], has_more: false } });
  expect(await pollFastRules(app)).toBe(1);
  expect(dispatch).toHaveBeenCalledOnce();
  expect(dispatch.mock.calls[0][1].message?.id).toBe("om_request");
  expect(dispatch.mock.calls[0][2]!(rule)).toBe(true);
});

it("未登录时保留原快速检查游标", async () => {
  await fastRule(); setLarkCliForTests(async () => ({ data: {} }));
  expect(await pollFastRules(app)).toBe(0);
  expect(await one(app.db, "select value from kv where key='rule_fast_since_ms'")).toBeUndefined();
});

it("飞书关闭时讨论使用存储、快速检查不读取也不推进，重开恢复处理者", async () => {
  await fastRule();
  await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms,sender_name,sender_kind,content) values(?,?,?,?,?,?)", "om_trigger", "oc_project", at, "小王", "user", "请查看");
  const cli = vi.fn(); setLarkCliForTests(cli);
  const channel = ruleContext("lark");
  syncModules({ modules: { disabled: ["lark"] } });
  expect(ruleContext("lark")).toBeNull();
  expect((await discussion(app, event)).map(m => m.id)).toEqual(["om_trigger"]);
  expect(await pollFastRules(app)).toBe(0);
  expect(await one(app.db, "select value from kv where key='rule_fast_since_ms'")).toBeUndefined();
  expect(cli).not.toHaveBeenCalled();
  syncModules({ modules: { disabled: [] } });
  expect(ruleContext("lark")).toBe(channel);
});
