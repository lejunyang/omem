import { describe, expect, it, vi } from "vitest";
import { listAssistants, overDailyLimit, removeAssistant, updateAssistant } from "../../../src/loops/chat/assistants.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { botSender } from "../../../src/adapters/channels/lark/bot/lark-bots.ts";
import { run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

/** The owner's second bot and a member's assistant, as the settings keep them. */
async function setup() {
  const app = await testApp();
  const wang = (await createUser(app, { name: "小王" })).id;
  testLarkConfig(app).bots = [
    { id: "oncall", appId: "cli_a1", agent: "assistant", enabled: true, ownerOpenId: "ou_owner_in_a1" },
    { id: "wang-helper", appId: "cli_b2", agent: "assistant", enabled: true, ownerOpenId: "ou_wang_in_b2", userId: wang, name: "小王的写作助手", description: "帮小王改周报", dailyRuns: 2 },
  ];
  return { app, wang };
}

describe("assistants: each bot is someone's", () => {
  it("a member's assistant knows its maker as that member, and says whose it is", async () => {
    const { app, wang } = await setup();
    const [mine, theirs] = testLarkConfig(app).bots;
    expect(await botSender(app, mine, { open_id: "ou_owner_in_a1" })).toBe("owner");
    expect(await botSender(app, theirs, { open_id: "ou_wang_in_b2" })).toBe(wang);
    expect(await botSender(app, theirs, { open_id: "ou_someone_else" })).toBeNull();
    const list = await listAssistants(app);
    expect(list.map((a) => [a.id, a.userId, a.name])).toEqual([["oncall", "owner", "oncall"], ["wang-helper", wang, "小王的写作助手"]]);
    expect(list[1]).toMatchObject({ userName: "小王", description: "帮小王改周报", dailyRuns: 2, todayRuns: 0 });
  });

  it("only its owner or the node's owner changes it; the daily limit is the node owner's to set", async () => {
    const { app, wang } = await setup();
    await expect(updateAssistant(app, wang, "oncall", { description: "x" })).rejects.toThrow(/只能管理自己的助手/);
    await expect(updateAssistant(app, wang, "wang-helper", { dailyRuns: 100 })).rejects.toThrow(/主人设置/);
    expect(await updateAssistant(app, wang, "wang-helper", { description: "改周报和邮件" })).toMatchObject({ description: "改周报和邮件" });
    expect(await updateAssistant(app, "owner", "wang-helper", { dailyRuns: 1 })).toMatchObject({ dailyRuns: 1 });
    await expect(updateAssistant(app, "owner", "wang-helper", { ownerOpenId: "ou_other" })).rejects.toThrow(/只有助手的主人/);
    expect(await updateAssistant(app, wang, "wang-helper", { ownerOpenId: "ou_new" })).toMatchObject({ ownerOpenId: "ou_new" });
    await expect(() => removeAssistant(app, wang, "oncall")).rejects.toThrow(/只能管理自己的助手/);
    await removeAssistant(app, wang, "wang-helper");
    expect(testLarkConfig(app).bots.map((b) => b.id)).toEqual(["oncall"]);
  });

  it("past its daily limit a turn does not run and the sender is told", async () => {
    const { app, wang } = await setup();
    await updateAssistant(app, "owner", "wang-helper", { dailyRuns: 1 });
    const to = { channel: "lark:wang-helper", chatId: "oc_p2p", isGroup: false, userId: wang, mergeMs: 0 };
    const first = await receive(app, { ...to, text: "帮我改一下周报" });
    expect(first.runId).toBeTruthy();
    // The turn has run (a message arriving while it still waits would join it).
    await run(app.db, "update runs set status = 'done' where id = ?", first.runId!);
    expect(await overDailyLimit(app, "lark:wang-helper")).toMatch(/每天 1 次/);
    const second = await receive(app, { ...to, text: "再改一版" });
    expect(second).toMatchObject({ runId: null, reply: expect.stringContaining("次数用完了") });
    // The main bot and bots without a limit are not counted.
    expect(await overDailyLimit(app, "lark")).toBeNull();
    expect(await overDailyLimit(app, "lark:oncall")).toBeNull();

    // 按配置时区的午夜计数，含零点整。两地的午夜不同，运行机器在哪个时区都应一样。
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-03-08T08:30:00Z"));
      for (const [zone, start] of [["Asia/Shanghai", "2026-03-07T16:00:00Z"], ["America/New_York", "2026-03-08T05:00:00Z"]]) {
        app.config.timezone = zone;
        const at = (offset: number) => run(app.db, "update runs set created_at = ? where id = ?", new Date(Date.parse(start) + offset).toISOString(), first.runId!);
        await at(-1);
        expect(await overDailyLimit(app, to.channel)).toBeNull();
        await at(0);
        expect((await listAssistants(app)).map(bot => bot.todayRuns)).toEqual([0, 1]);
        expect(await overDailyLimit(app, to.channel)).toMatch(/每天 1 次/);
      }
    } finally { vi.useRealTimers(); app.db.close(); }
  });
});
