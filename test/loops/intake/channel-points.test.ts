import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { run, one } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { watchChannel, watchChannels } from "../../../src/loops/intake/channel-points.ts";
import { getContext } from "../../../src/loops/intake/listen.ts";
import * as sessions from "../../../src/kernel/agent/session/sessions.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";
import "../../../src/adapters/channels/lark/hooks/intake-chats.ts";

let app: App;
beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).enabled = true;
  testLarkConfig(app).capture.attachments = false;
  vi.spyOn(sessions, "maybeSummarize").mockImplementation(async () => null);
});
afterEach(() => {
  setLarkCliForTests(null);
  vi.restoreAllMocks();
  syncModules({ modules: { disabled: [] } });
  app.db.close();
});

it("飞书关注处理者随模块关闭消失，重新打开恢复同一处理者", () => {
  const channel = watchChannel("lark")!;
  expect(watchChannels()).toEqual([channel]);
  expect(channel).toMatchObject({ id: "lark", label: "飞书" });
  for (const key of ["watch", "unwatch", "groupName", "seedContext", "captureNow"] as const) expect(channel[key]).toBeTypeOf("function");
  syncModules({ modules: { disabled: ["lark"] } });
  expect(watchChannels()).toEqual([]);
  expect(watchChannel("lark")).toBeNull();
  syncModules({ modules: { disabled: [] } });
  expect(watchChannels()).toEqual([channel]);
});

it("watch、groupName 和 unwatch 使用现有关注实现并保留参数", async () => {
  const channel = watchChannel("lark")!;
  await run(app.db, "insert into lark_cursors(chat_id,name,chat_mode,last_time,last_ids,updated_at) values(?,?,?,?,?,?)", "oc_project", "项目 A", "group", 0, "[]", new Date().toISOString());
  expect(await channel.groupName(app, "oc_project")).toBe("项目 A");
  expect(await channel.groupName(app, "oc_unknown")).toBe("oc_unknown");
  const context = await channel.watch(app, "owner", "oc_project", { spec: "assistant", on: "keyword", pattern: "退款", reply: "draft", note: "关注退款" });
  expect(context).toMatchObject({ userId: "owner", chats: ["oc_project"], spec: "assistant", note: "关注退款", knobs: { pattern: "退款", reply: "draft" } });
  expect(await channel.unwatch(app, "owner", context.id)).toBe(1);
  expect((await getContext(app, context.id))?.status).toBe("paused");
});

it("seedContext 使用现有采集背景入口，汇总步骤用桩避免启动 Agent", async () => {
  const channel = watchChannel("lark")!;
  const context = await channel.watch(app, "owner", "oc_seed", { spec: "assistant", on: "all", reply: "none" });
  context.knobs.backlog = "off";
  await run(app.db, "insert into lark_messages(message_id,chat_id,sender_name,sender_kind,msg_type,content,create_ms,mentions) values(?,?,?,?,?,?,?,?)", "om_seed", "oc_seed", "小王", "user", "text", "退款方案已确定", Date.parse(context.since) - 1000, "[]");
  expect(await channel.seedContext(app, context)).toBe(0);
  const row = await one<{ text: string }>(app.db, "select text from messages where conversation_id=? and text like ? order by created_at desc limit 1", context.conversationId, "%退款方案已确定%");
  expect(row?.text).toContain("关注开始前各群最近的消息");
  expect(sessions.maybeSummarize).toHaveBeenCalledWith(app, context.conversationId, 1);
});

it("captureNow 调用原有即时采集，CLI 使用假登录和假消息", async () => {
  const cli = vi.fn(async (args: string[]) => args.includes("auth") ? { identities: { user: { openId: "ou_owner", available: true } } } : { data: { messages: [], has_more: false } });
  setLarkCliForTests(cli);
  expect(await watchChannel("lark")!.captureNow(app, "owner", "oc_capture", "项目 A")).toBe(0);
  expect(cli.mock.calls.some(([args]) => args.includes("+chat-messages-list") && args.includes("oc_capture") && args.includes("user"))).toBe(true);
});

it("个人采集和单群关注要求显式传入本机账号，不借用其他成员身份", async () => {
  const member = await createUser(app, { name: "小林" });
  const channel = watchChannel("lark")!;
  const cli = vi.fn();
  setLarkCliForTests(cli);
  await expect(() => channel.watch(app, member.id, "oc_project", { spec: "assistant", on: "all", reply: "none" })).rejects.toThrow("只有这台机器的主人");
  await expect(() => channel.unwatch(app, member.id, "oc_project")).rejects.toThrow("只有这台机器的主人");
  await expect(() => channel.captureNow(app, member.id, "oc_project", "项目 A")).rejects.toThrow("只有这台机器的主人");
  expect(cli).not.toHaveBeenCalled();
});
