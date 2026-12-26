import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { larkNotificationOutlet } from "../../../src/adapters/channels/lark/bot/notifications.ts";
import { persistChatMessages } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { itemEvents, upsertItem } from "../../../src/context/items/store.ts";
import { getSource } from "../../../src/context/sources/store.ts";
import { one, run } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { ownerReadsOf } from "../../../src/kernel/asks/channel-points.ts";
import { addNotificationSink, listNotifications, takeDeferred } from "../../../src/kernel/asks/notify.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

type Kind = "heartbeat" | "ingest";
let app: Awaited<ReturnType<typeof testApp>>;
const send = vi.fn(async () => ({ code: 0, data: { message_id: "om_card" } }));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
  app = await testApp();
  app.config.timezone = "UTC";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  send.mockClear();
  setLarkClient({ im: {
    message: { create: send },
    chatMembers: { get: async () => ({ code: 0, data: { items: [{ member_id: "ou_owner" }] } }) },
  } });
  vi.spyOn(ownerReadsOf("lark"), "readIds").mockResolvedValue(new Set());
  vi.spyOn(ownerReadsOf("lark"), "reactions").mockResolvedValue([]);
});

afterEach(() => {
  setLarkClient(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
  app.db.close();
});

async function fixture(replied = false) {
  const chatId = "oc_project";
  const message = (id: string, name: string, content: string, minutes: number) => ({
    message_id: `om_${id}`, chat_id: chatId, msg_type: "text", content, create_time: String(Date.now() - minutes * 60_000),
    sender: { id: `ou_${id}`, name, sender_type: "user" },
  });
  const messages = [message("reply", "小王", "项目 A 可以上线了，请确认时间", 10)];
  if (replied) messages.push(message("owner", "小林", "我来确认", 5));
  const { id } = await persistChatMessages(app, { chatId, spaceId: "personal", name: "项目 A", messages, owner: "ou_owner" });
  await run(app.db, "insert into lark_cursors(chat_id,name,chat_mode,kind) values(?,?,'group','group')", chatId, "项目 A");
  const refs = [`src:${id}#L1`];
  const item = await upsertItem(app, undefined, { title: "等上线结果", kind: "waiting", waitingOn: "小王", sourceRefs: refs });
  const parts = [{ sourceId: id, from: 1, to: 1, version: (await getSource(app, id!)).updatedAt }];
  const start = async (kind: Kind): Promise<ToolContext> => {
    const input = kind === "ingest" ? { sourceIds: [id], watchItems: [{ itemId: item.id, parts }] } : {};
    const job = await createRun(app, { userId: "owner", kind, title: kind, spaceId: "personal", input });
    await run(app.db, "update runs set status='running', started_at=created_at where id=?", job.id);
    return { app, userId: "owner", runId: job.id, actor: "agent", role: kind, spaceId: "personal", spaces: null, tools: null };
  };
  const args = { entity: "item", entity_id: item.id, need: "act", title: "小王回复了", body: "项目 A 可以上线了",
    did: "核对了小王的答复", ask: "请确认上线时间", source_refs: refs };
  return { start, args };
}

describe.each(["heartbeat", "ingest"] as const)("%s 对关注和等待事项的提醒", kind => {
  it("安静时段只留下待补发的通知", async () => {
    const { start, args } = await fixture();
    app.config.notify.quietStart = 11;
    app.config.notify.quietEnd = 13;
    const outlet = larkNotificationOutlet(app);
    const pushes: Promise<void>[] = [];
    const stop = addNotificationSink(n => { pushes.push(outlet.push(n)); });
    try {
      const ctx = await start(kind);
      const result = await callTool(ctx, "notify", args);
      expect(result.isError, result.text).toBe(false);
      await Promise.all(pushes);
      expect(send).not.toHaveBeenCalled();
      expect(await takeDeferred(app)).toMatchObject([{ runId: ctx.runId, entityId: args.entity_id, agentInitiated: true }]);
    } finally { stop(); }
  });

  it.each(["已读", "已回复"])("本人%s，第一次调用退回复核", async signal => {
    const { start, args } = await fixture(signal === "已回复");
    if (signal === "已读") vi.mocked(ownerReadsOf("lark").readIds).mockResolvedValue(new Set(["om_reply"]));
    const result = await callTool(await start(kind), "notify", args);
    expect(result.text).toContain("本人已经看过");
    expect(await listNotifications(app, "owner")).toHaveLength(0);
    expect(await one(app.db, "select 1 from runs where kind='mention'")).toBeUndefined();
  });

  it("关闭事项推送时只留在网页", async () => {
    const { start, args } = await fixture();
    app.config.notify.itemPush.owner = false;
    const result = await callTool(await start(kind), "notify", args);
    expect(result.isError, result.text).toBe(false);
    expect(await listNotifications(app, "owner")).toMatchObject([{ quiet: expect.stringContaining("只记在这里"), unread: false }]);
  });

  it("首次提醒还在宽限期，先不发", async () => {
    const { start, args } = await fixture();
    app.config.notify.firstNudgeDelayMinutes = 30;
    const result = await callTool(await start(kind), "notify", args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("首次提醒宽限期");
    expect(await listNotifications(app, "owner")).toHaveLength(0);
  });

  it("另一路换个问题引用同一条消息，仍只提醒一次", async () => {
    const { start, args } = await fixture();
    const first = await start(kind);
    const sent = await callTool(first, "notify", args);
    expect(sent.isError, sent.text).toBe(false);
    const second = await start(kind === "ingest" ? "heartbeat" : "ingest");
    const repeat = await callTool(second, "notify", { ...args, ask: "请回复小王" });
    expect(repeat.isError).toBe(true);
    expect(repeat.text).toContain("已经提醒过本人");
    expect(await listNotifications(app, "owner")).toMatchObject([{ runId: first.runId, entityId: args.entity_id }]);
    if (kind === "ingest") expect((await itemEvents(app, args.entity_id)).filter(e => e.kind === "note")).toMatchObject([{ sourceRefs: args.source_refs }]);
    expect(await one(app.db, "select 1 from runs where kind='mention'")).toBeUndefined();
  });
});

it("同批里未交给精读盯的事项仍转给有人找你", async () => {
  const { start, args } = await fixture();
  const other = await upsertItem(app, undefined, { title: "项目 A 验收", kind: "watch", sourceRefs: args.source_refs });
  const result = await callTool(await start("ingest"), "notify", { ...args, entity_id: other.id });
  expect(result.text).toContain("有人找你");
  expect(await one(app.db, "select 1 from runs where kind='mention'")).toBeDefined();
  expect(await listNotifications(app, "owner")).toHaveLength(0);
});
