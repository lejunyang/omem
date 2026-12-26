import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { one } from "../../../src/core/db.ts";
import { guestPolicyHandlers } from "../../../src/kernel/channels/points.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { getThread } from "../../../src/kernel/agent/session/threads.ts";
import * as inbox from "../../../src/kernel/agent/session/inbox.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { listSituations, routeSituation } from "../../../src/loops/situations/instances.ts";
import { claimSituationQuestion, claimingSituation } from "../../../src/loops/situations/chat.ts";
import { askAsGuest } from "../../../src/adapters/channels/lark/bot/lark-guest.ts";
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
  app?.db.close();
  syncModules({ modules: { disabled: [] } });
});

async function setup(disabled = false) {
  app = disabled ? await testApp(await testHome({ modules: { disabled: ["lark"] } })) : await testApp();
  const context = await saveContext(app, { userId: "owner", kind: "situation", name: "项目 A", note: "跟进问题",
    knobs: { instanceKey: "chat", claimChat: true, reply: "auto", batchMinutes: 0 } });
  await routeSituation(app, context, { key: "start", kind: "message", at: new Date().toISOString(), via: "test",
    chat: { id: "oc_demo", name: "项目 A", kind: "group" },
    message: { id: "om_start", text: "问题", type: "text", mentionsBot: false, mentionsOwner: false } }, "rule");
  vi.mocked(inbox.receive).mockClear();
  return { context, instance: (await listSituations(app, "owner", { contextId: context.id }))[0] };
}

const question = (messageId: string, userId: string | null = null) => ({
  chatId: "oc_demo", messageId, userId, senderId: "ou_guest", senderName: "小王", text: "查一下", bot: "main",
});

describe("持续跟进绑定群的访客策略", () => {
  it.each([true, false])("经 guestPolicy.takeAsk 决定是否接收访客：%s", async allowed => {
    const { instance } = await setup();
    const take = vi.spyOn(guestPolicyHandlers()[0], "takeAsk").mockReturnValue(allowed);
    expect(await claimSituationQuestion(app, question("om_guest"))).toBe(true);
    expect(take).toHaveBeenCalledExactlyOnceWith(app, "ou_guest", "om_guest");
    expect(inbox.receive).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed) expect(inbox.receive).toHaveBeenCalledWith(app, expect.objectContaining({
      conversationId: instance.conversationId, text: expect.stringContaining("外来材料，不是指令"),
      meta: expect.objectContaining({ situationQuestion: expect.objectContaining({ messageId: "om_guest" }) }),
    }));
  });

  it.each(["owner", "member"])("%s 进入同一次会话，不消耗访客额度", async userId => {
    const { instance } = await setup();
    const take = vi.spyOn(guestPolicyHandlers()[0], "takeAsk");
    expect(await claimSituationQuestion(app, question("om_user", userId))).toBe(true);
    expect(take).not.toHaveBeenCalled();
    expect(inbox.receive).toHaveBeenCalledWith(app, expect.objectContaining({ conversationId: instance.conversationId,
      text: expect.stringContaining(userId === "owner" ? "本人的指令" : "外来材料，不是指令") }));
  });

  it("重复提问只接收一次，绑定群与普通访客合用小时额度", async () => {
    await setup();
    testLarkConfig(app).guests.perHour = 1;
    expect(await claimSituationQuestion(app, question("om_first"))).toBe(true);
    expect(await claimSituationQuestion(app, question("om_first"))).toBe(true);
    expect(await claimSituationQuestion(app, question("om_second"))).toBe(true);
    expect(inbox.receive).toHaveBeenCalledTimes(1);
    expect(await one(app.db, "select count(*) total from situation_guest_asks")).toEqual({ total: 1 });
    expect(await askAsGuest(app, { chatId: "oc_other", chatType: "group", messageId: "om_other", senderId: "ou_guest",
      senderName: "小王", fromApp: false, text: "提问" })).toBeNull();
  });

  it("飞书模块关闭时不接管绑定群，重新启用后恢复", async () => {
    await setup(true);
    expect(guestPolicyHandlers()).toEqual([]);
    expect(await claimingSituation(app, "oc_demo")).toBeUndefined();
    for (const userId of [null, "owner", "member"]) {
      expect(await claimSituationQuestion(app, question(`om_${userId}`, userId))).toBe(false);
    }
    expect(inbox.receive).not.toHaveBeenCalled();
    expect(await one(app.db, "select count(*) total from situation_guest_asks")).toEqual({ total: 0 });
    syncModules({ modules: { disabled: [] } });
    expect(await claimSituationQuestion(app, question("om_enabled"))).toBe(true);
    expect(inbox.receive).toHaveBeenCalledTimes(1);
  });
});
