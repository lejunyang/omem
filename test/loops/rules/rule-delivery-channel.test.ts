import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import type { App } from "../../../src/core/app.ts";
import { run } from "../../../src/core/db.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { sendLark, setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { reportRuleFailure } from "../../../src/loops/rules/failure.ts";
import { ruleToContext } from "../../../src/loops/rules/listen/to-listen.ts";
import { saveRule } from "../../../src/loops/rules/store.ts";
import { watchChannel } from "../../../src/loops/intake/channel-points.ts";
import * as listen from "../../../src/loops/intake/listen.ts";
import { testApp } from "../../helpers.ts";

let app: App;
const undo: (() => void)[] = [];
beforeEach(async () => { app = await testApp(); });
afterEach(() => {
  for (const remove of undo.splice(0)) remove();
  vi.restoreAllMocks(); setLarkClient(null); setLarkCliForTests(null); syncModules({ modules: { disabled: [] } });
  app.db.close(); rmSync(app.home, { recursive: true, force: true });
});
const failureRun = (failureBot?: string) => createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "项目 A",
  input: { rule: { id: "rule_project", name: "项目 A", failureTo: "chat", failureChatId: "oc_project", failureBot } } });

it("失败通知经飞书实例发送，与原 Markdown 出口的请求逐字段相同", async () => {
  const create = vi.fn(async (_args: unknown) => ({ code: 0, data: { message_id: "om_failure" } }));
  setLarkClient({ im: { message: { create } } });
  const job = await failureRun();
  const body = "规则「项目 A」执行失败：\n查询失败";
  await sendLark({ chatId: "oc_project", runId: job.id, purpose: "answer" }, { markdown: body });
  const original = create.mock.calls[0][0];
  undo.push(registerChannel(app, larkChannelInstance(app, "main")));
  expect(await reportRuleFailure(app, job.id, "查询失败")).toBe("失败已发到规则指定群聊，最终回答不会再发送到群里。");
  expect(create.mock.calls[1][0]).toEqual(original);
  expect((await getRun(app, job.id)).output.ruleFailure).toMatchObject({ to: "chat", summary: "查询失败" });
  expect(await listNotifications(app, "owner")).toHaveLength(0);
});

it.each([undefined, "main", "project"])("失败通知按原机器人选择实例 %s，保留正文、元数据和并发去重", async bot => {
  const id = !bot || bot === "main" ? "lark" : `lark:${bot}`;
  const send = vi.fn(async () => ({ channel: id, chatId: "oc_project", messageId: "om_failure" }));
  undo.push(registerChannel(app, { id, provider: "lark", label: "项目 A", maxLength: 18000, caps: {}, direct: () => null, notice: false, send }));
  const job = await failureRun(bot);
  const calls = await Promise.all([reportRuleFailure(app, job.id, "查询失败"), reportRuleFailure(app, job.id, "重复失败")]);
  expect(calls[0]).toBe(calls[1]);
  expect(send).toHaveBeenCalledExactlyOnceWith({ channel: id, chatId: "oc_project", kind: "group" }, "规则「项目 A」执行失败：\n查询失败", { runId: job.id, purpose: "answer" });
  expect(await reportRuleFailure(app, job.id, "再次失败")).toBe("这次运行的失败已经通知，不重复发送。");
  expect(send).toHaveBeenCalledOnce();
});

it("群发送失败时沿用通知本人和同规则聚合", async () => {
  const send = vi.fn(async () => { throw new Error("群不可达"); });
  undo.push(registerChannel(app, { id: "lark", provider: "lark", label: "项目 A", maxLength: 18000, caps: {}, direct: () => null, notice: false, send }));
  await reportRuleFailure(app, (await failureRun()).id, "查询失败");
  const again = await failureRun();
  expect(await reportRuleFailure(app, again.id, "查询仍失败")).toBe("失败已通知本人，最终回答不会再发送到群里。");
  expect(await listNotifications(app, "owner")).toEqual([expect.objectContaining({ title: "规则「项目 A」执行失败（第 2 次）", body: expect.stringMatching(/^查询仍失败\n\n.*以来第 2 次/), times: 2 })]);
});

it("飞书关闭没有实例时失败通知本人，保留原正文", async () => {
  syncModules({ modules: { disabled: ["lark"] } });
  const job = await failureRun();
  expect(await reportRuleFailure(app, job.id, "查询失败")).toBe("失败已通知本人，最终回答不会再发送到群里。");
  expect(await listNotifications(app, "owner")).toEqual([expect.objectContaining({ title: "规则「项目 A」执行失败", body: "查询失败" })]);
});

async function groupRule() {
  return saveRule(app, { name: "项目 A", description: "关注项目消息", enabled: true, trigger: { event: "message" },
    conditions: { field: "chat.id", op: "equals", value: "oc_project" }, actions: [{ type: "agent", spec: "assistant", task: "查看进度", reply: "silent" }] } as never, "user", "owner");
}

it("规则转关注的群名和上下文播种都由 watchChannels 的原处理者提供", async () => {
  const channel = watchChannel("lark")!;
  const name = vi.spyOn(channel, "groupName");
  const seed = vi.spyOn(channel, "seedContext").mockResolvedValue(0);
  const save = vi.spyOn(listen, "saveContext");
  await run(app.db, "insert into lark_cursors(chat_id,name) values(?,?)", "oc_project", "项目 A 讨论");
  const rule = await groupRule();
  const got = await ruleToContext(app, rule.id);
  expect(await save.mock.calls[0][2]!("oc_project")).toBe("项目 A 讨论");
  expect(name).toHaveBeenCalledExactlyOnceWith(app, "oc_project");
  expect(seed).toHaveBeenCalledExactlyOnceWith(app, got.context);
  expect(got).toMatchObject({ outcome: "disabled", reused: false, context: { chats: ["oc_project"], note: "关注项目消息\n要做的：查看进度", knobs: { reply: "auto", backlog: "off" } }, rule: { enabled: false, actions: [{ type: "context", context: got.context.id }] } });
});

it("飞书关闭时转关注仍完成，群名回到原 id，跳过播种", async () => {
  const channel = watchChannel("lark")!;
  const name = vi.spyOn(channel, "groupName");
  const seed = vi.spyOn(channel, "seedContext");
  const save = vi.spyOn(listen, "saveContext");
  const rule = await groupRule();
  syncModules({ modules: { disabled: ["lark"] } });
  expect(watchChannel("lark")).toBeNull();
  const got = await ruleToContext(app, rule.id);
  expect(await save.mock.calls[0][2]!("oc_project")).toBe("oc_project");
  expect(name).not.toHaveBeenCalled(); expect(seed).not.toHaveBeenCalled();
  expect(got).toMatchObject({ outcome: "disabled", context: { name: "项目 A", chats: ["oc_project"] }, rule: { enabled: false } });
});
