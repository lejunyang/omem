import { describe, expect, it } from "vitest";
import { countsAsUnread, listNotifications, markPushed, markQuiet, notify, setNotificationCard } from "../../../../src/kernel/asks/notify.ts";
import { markCardRead, syncNotificationReads } from "../../../../src/kernel/asks/notify-read.ts";
import { larkChannelInstance } from "../../../../src/adapters/channels/lark/channel/instance.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { addMessage, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { one, run } from "../../../../src/core/db.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

const unreadOf = async (app: Awaited<ReturnType<typeof testApp>>) => (await listNotifications(app, "owner", 50)).filter((n) => n.unread).map((n) => n.title).sort();
const readAt = async (app: Awaited<ReturnType<typeof testApp>>, id: string) => (await one<{ read_at: string | null }>(app.db, "select read_at from notifications where id = ?", id))!.read_at;

describe("web notifications follow Feishu", () => {
  it("counts as unread only what reached the person nowhere else", () => {
    expect(countsAsUnread({ readAt: null })).toBe(true);
    expect(countsAsUnread({ readAt: "2026-11-11T00:00:00Z" })).toBe(false);
    expect(countsAsUnread({ readAt: null, pushed: { channel: "lark", at: "x" } })).toBe(false);
    expect(countsAsUnread({ readAt: null, larkMessageId: "om_1" })).toBe(false);
    expect(countsAsUnread({ readAt: null, quiet: "免提醒规则" })).toBe(false);
    expect(countsAsUnread({ readAt: null, urgency: "silent" })).toBe(false);
  });

  it("pushed, kept quiet and in-app-only ones leave the bell; the list still has them all", async () => {
    const app = await testApp();
    try {
      const pushed = await notify(app, { userId: "owner", title: "已推送" });
      const card = await notify(app, { userId: "owner", title: "发了卡片" });
      const quiet = await notify(app, { userId: "owner", title: "没推" });
      await notify(app, { userId: "owner", title: "只在应用内", urgency: "silent" });
      await notify(app, { userId: "owner", title: "没能推到" });
      await markPushed(app, pushed.id, "lark", "om_a");
      await setNotificationCard(app, card.id, "om_b", "main");
      await markQuiet(app, quiet.id, "按免提醒规则没有推");
      expect(await unreadOf(app)).toEqual(["没能推到"]);
      const list = await listNotifications(app, "owner", 50);
      expect(list).toHaveLength(5);
      expect(list.find((n) => n.id === card.id)?.pushed).toMatchObject({ channel: "lark", messageId: "om_b" });
    } finally { app.db.close(); }
  });

  it("read in Feishu: a reply quoting the card, a reaction on it, a click on its buttons", async () => {
    const app = await testApp();
    try {
      const replied = await notify(app, { userId: "owner", title: "回复过" });
      const reacted = await notify(app, { userId: "owner", title: "点过表情" });
      const clicked = await notify(app, { userId: "owner", title: "点了按钮" });
      const untouched = await notify(app, { userId: "owner", title: "没动" });
      await markPushed(app, replied.id, "lark", "om_r");
      await markPushed(app, reacted.id, "lark", "om_e");
      await markPushed(app, clicked.id, "lark", "om_c");
      await markPushed(app, untouched.id, "lark", "om_u");
      const t = await createThread(app, { spaceId: "personal", channel: "lark", userId: "owner" });
      await addMessage(app, t.id, "user", "这个我看过了", null, { quote: { messageId: "om_r" } });
      await run(app.db, "insert into feedback(id,message_id,actor_id,actor_kind,emoji,polarity,at) values('f1','om_e','ou_owner','owner','DONE','ack',?)", new Date().toISOString());
      // lark is off in tests: read state is not asked for, nothing is guessed.
      expect(await syncNotificationReads(app)).toBe(2);
      expect(await readAt(app, replied.id)).toBeTruthy();
      expect(await readAt(app, reacted.id)).toBeTruthy();
      expect(await markCardRead(app, "om_c")).toBe(1);
      expect(await readAt(app, clicked.id)).toBeTruthy();
      expect(await readAt(app, untouched.id)).toBeNull();
    } finally { app.db.close(); }
  });

  it("read state of the cards comes in one batch, not a request per notification", async () => {
    const app = await testApp();
    testLarkConfig(app).enabled = true;
    const unregister = registerChannel(app, larkChannelInstance(app, "main"));
    const calls: string[][] = [];
    try {
      setLarkCliForTests(async (args: string[]) => {
        calls.push(args);
        return { data: { items: [{ message_id: "om_1", is_read: true }, { message_id: "om_2", is_read: false }] } };
      });
      const a = await notify(app, { userId: "owner", title: "读过" });
      const b = await notify(app, { userId: "owner", title: "没读" });
      const c = await notify(app, { userId: "owner", title: "也没读" });
      await markPushed(app, a.id, "lark", "om_1");
      await markPushed(app, b.id, "lark", "om_2");
      await markPushed(app, c.id, "lark", "om_3");
      expect(await syncNotificationReads(app)).toBe(1);
      expect(await readAt(app, a.id)).toBeTruthy();
      expect(await readAt(app, b.id)).toBeNull();
      expect(calls).toHaveLength(1);
      expect(calls[0].join(" ")).toContain("+messages-read-status");
    } finally {
      unregister();
      setLarkCliForTests(null);
      app.db.close();
    }
  });
});
