import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { one } from "../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import { guestIdentityOf, guestPolicyHandlers } from "../../../src/kernel/channels/points.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { getThread } from "../../../src/kernel/agent/session/threads.ts";
import * as inbox from "../../../src/kernel/agent/session/inbox.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { listSituations, routeSituation } from "../../../src/loops/situations/instances.ts";
import { claimSituationQuestion } from "../../../src/loops/situations/chat.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { testApp, testHome, testLarkConfig } from "../../helpers.ts";

let app: App;
beforeEach(() => {
  vi.spyOn(inbox, "receive").mockImplementation(async (app, input) => ({
    thread: await getThread(app, input.conversationId!), messageId: null, merged: false, reply: null, started: "new",
    runId: (await createRun(app, { kind: "ask", userId: input.userId, title: "测试处理", lane: input.conversationId,
      input: { conversationId: input.conversationId } })).id,
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  setLarkCliForTests(null);
  app?.db.close();
  syncModules({ modules: { disabled: [] } });
});
const event = (id: string): RuleEvent => ({ key: id, kind: "message", at: new Date().toISOString(), via: "test",
  chat: { id: "oc_demo", name: "项目 A", kind: "group" }, sender: { id: "ou_demo", name: "小王", kind: "user" },
  message: { id, text: "查一下", type: "text", mentionsBot: true, mentionsOwner: false } });
async function setup(claimChat = false, disabled = false) {
  app = disabled ? await testApp(await testHome({ modules: { disabled: ["lark"] } })) : await testApp();
  testLarkConfig(app).guests.enabled = false;
  const context = await saveContext(app, { userId: "owner", kind: "situation", name: "项目 A", note: "调查问题", spec: "assistant",
    knobs: { instanceKey: "chat", claimChat, reply: "auto", batchMinutes: 0 } });
  const start = event("om_start");
  start.message!.mentionsBot = false;
  await routeSituation(app, context, start, "rule");
  vi.mocked(inbox.receive).mockClear();
  return { context, instance: (await listSituations(app, "owner", { contextId: context.id }))[0] };
}

describe("持续跟进的群提问归属经渠道策略", () => {
  it.each([true, false])("guestPolicy.answersGroupAsk 的结果决定让给当场回答：%s", async allowed => {
    const { context } = await setup();
    const answer = vi.spyOn(guestPolicyHandlers()[0], "answersGroupAsk").mockReturnValue(allowed);
    const result = await routeSituation(app, context, event("om_question"), "rule");
    expect(answer).toHaveBeenCalledExactlyOnceWith(app, null);
    expect(!!result.yielded).toBe(allowed);
    expect(inbox.receive).toHaveBeenCalledTimes(allowed ? 0 : 1);
    expect(await one(app.db, "select instance_id from situation_seen where context_id=? and key=?", context.id, "lark:om_question"))
      .toMatchObject({ instance_id: allowed ? null : expect.any(String) });
  });

  it.each([
    ["本人", false, "owner", true], ["成员", false, "member", true],
    ["访客关闭", false, null, false], ["访客开启", true, null, true],
  ] as const)("%s 与原访客判断相同", async (_label, guests, userId, yielded) => {
    const { context } = await setup();
    testLarkConfig(app).guests.enabled = guests;
    const e = event("om_question");
    if (userId === "owner") e.sender!.kind = "owner";
    if (userId === "member") {
      await createUser(app, { id: userId, name: "小王" });
      await linkIdentity(app, userId, "lark", "ou_demo");
    }
    const answer = vi.spyOn(guestPolicyHandlers()[0], "answersGroupAsk");
    expect(!!(await routeSituation(app, context, e, "rule")).yielded).toBe(yielded);
    expect(answer).toHaveBeenCalledExactlyOnceWith(app, userId);
  });

  it("额外机器人的主人经飞书侧身份解析，其他应用的已登记身份仍是访客", async () => {
    const { context } = await setup();
    await createUser(app, { id: "member-a", name: "小林" });
    testLarkConfig(app).bots.push({ id: "helper", enabled: true, appId: "cli_demo", agent: "assistant",
      ownerOpenId: "ou_helper_owner", userId: "member-a" });
    await linkIdentity(app, "member-a", "lark", "ou_other_app");
    const identity = vi.spyOn(guestIdentityOf("lark")!, "userOf");
    const answer = vi.spyOn(guestPolicyHandlers()[0], "answersGroupAsk");
    for (const [id, yielded] of [["ou_helper_owner", true], ["ou_other_app", false]] as const) {
      const e = event(`om_${id}`);
      e.bot = "helper";
      e.sender!.id = id;
      const result = await routeSituation(app, context, e, "rule");
      expect(identity).toHaveBeenLastCalledWith(app, id, "helper");
      expect(answer).toHaveBeenLastCalledWith(app, yielded ? "member-a" : null);
      expect(!!result.yielded).toBe(yielded);
    }
  });

  it("claimChat 绑定群优先交给原会话和档案，访客可读空间不改变跟进空间", async () => {
    const { context, instance } = await setup(true);
    const policy = guestPolicyHandlers()[0];
    const answer = vi.spyOn(policy, "answersGroupAsk").mockReturnValue(false);
    const spaces = vi.spyOn(policy, "spaces");
    const empty = vi.spyOn(policy, "emptySpace");
    expect((await routeSituation(app, context, event("om_question"), "rule")).yielded).toBe(true);
    expect(answer).not.toHaveBeenCalled();
    expect(await claimSituationQuestion(app, { chatId: "oc_demo", messageId: "om_question", senderId: "ou_demo",
      senderName: "小王", userId: null, text: "查一下", bot: "main" })).toBe(true);
    expect(inbox.receive).toHaveBeenCalledExactlyOnceWith(app, expect.objectContaining({ conversationId: instance.conversationId,
      meta: expect.objectContaining({ sourceSpaces: [instance.spaceId], situationQuestion: expect.objectContaining({ messageId: "om_question" }) }) }));
    expect((await getThread(app, instance.conversationId)).settings.spec ?? "assistant").toBe(context.spec);
    expect(spaces).not.toHaveBeenCalled();
    expect(empty).not.toHaveBeenCalled();
  });

  it("关闭飞书时不调用访客策略或身份解析，重新开启后恢复群提问归属", async () => {
    const { context } = await setup(false, true);
    expect(guestIdentityOf("lark")).toBeUndefined();
    expect(guestPolicyHandlers()).toEqual([]);
    expect((await routeSituation(app, context, event("om_disabled"), "rule")).yielded).toBeUndefined();
    expect(inbox.receive).toHaveBeenCalledTimes(1);
    syncModules({ modules: { disabled: [] } });
    const answer = vi.spyOn(guestPolicyHandlers()[0], "answersGroupAsk").mockReturnValue(true);
    expect((await routeSituation(app, context, event("om_enabled"), "rule")).yielded).toBe(true);
    expect(answer).toHaveBeenCalledExactlyOnceWith(app, null);
    expect(inbox.receive).toHaveBeenCalledTimes(1);
  });

  it("关闭飞书时绑群返回既有未连接提示，不读取群或改动绑定", async () => {
    const { instance } = await setup(false, true);
    const cli = vi.fn(async () => ({ code: 0, data: { name: "项目 A", chat_mode: "group", is_in_chat: true } }));
    setLarkCliForTests(cli);
    const runId = (await one<{ id: string }>(app.db, "select id from runs where lane=?", instance.conversationId))!.id;
    const result = await callTool({ app, userId: "owner", actor: "agent", role: "assistant", runId,
      spaceId: "personal", spaces: null, tools: null }, "update_situation", { chat: "oc_next" });
    expect(result).toMatchObject({ isError: true,
      text: expect.stringContaining("飞书机器人未连接：在 omem setup → 渠道 里配置飞书机器人并重启服务") });
    expect(cli).not.toHaveBeenCalled();
    expect(await one(app.db, "select chat_id from situation_instances where id=?", instance.id)).toEqual({ chat_id: "oc_demo" });
  });
});
