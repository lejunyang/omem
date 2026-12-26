import { afterEach, expect, it, vi } from "vitest";
import { notificationCard } from "../../../../src/adapters/channels/lark/cards/notification-cards.ts";
import { larkNotificationOutlet } from "../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { sendLark, setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { notify } from "../../../../src/kernel/asks/notify.ts";
import { run } from "../../../../src/core/db.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const fresh = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(() => {
  setLarkClient(null);
  for (const app of apps.splice(0)) app.db.close();
});

it("delivers a notification link as a URL button even when the body has no URL", async () => {
  const app = await fresh();
  const link = "https://example.com/authorize?request=demo&region=cn";
  const n = await notify(app, { userId: "owner", title: "登录授权", body: "请打开链接完成授权。", link });
  const create = vi.fn().mockResolvedValue({ code: 0, data: { message_id: "om_notice" } });
  setLarkClient({ im: { message: { create } } });
  await sendLark({ chatId: "oc_owner" }, { card: await notificationCard(app, n) });
  const content = JSON.parse(create.mock.calls[0][0].data.content);
  expect(content.header.title.content).toBe(n.title);
  expect(content.body.elements[0].content).toBe(n.body);
  expect(content.body.elements[1].columns[0].elements[0]).toMatchObject({
    tag: "button", text: { content: "打开链接" },
    behaviors: [{ type: "open_url", default_url: link }],
  });
});

it.each([null, "#/runs/demo", "/runs/demo", "//example.com", "javascript:alert(1)", "file:///tmp/demo", "https://", "not a URL"])("does not emit unusable notification buttons for %s", async (link) => {
  const app = await fresh();
  const card = await notificationCard(app, await notify(app, { userId: "owner", title: "通知", body: "正文", link }));
  expect(JSON.stringify(card)).not.toContain("open_url");
  expect(JSON.stringify(card)).toContain("正文");
});

it("keeps item actions and avoids repeating a link already in the item body", async () => {
  const app = await fresh();
  const item = await upsertItem(app, undefined, { title: "确认方案" });
  const link = "https://example.com/plan";
  const n = await notify(app, { userId: "owner", title: item.title, body: "方案待确认", link, entityId: item.id });
  const card = JSON.stringify(await notificationCard(app, n));
  // The feedback list settles the item (这件事办完了 / 不用再跟这件事) in place of 已处理 / 忽略.
  expect(card).toContain('"value":"done"');
  expect(card).toContain('"value":"drop"');
  expect(card).toContain(`(${link})`);
  const repeated = JSON.stringify(await notificationCard(app, { ...n, body: `[方案](${link})` }));
  expect(repeated.split(link)).toHaveLength(2);
  expect(repeated).not.toContain("open_url");
});

it("a flow progress card: bold line, long note folded, flow and next steps open, only the flow page button", async () => {
  const app = await fresh();
  app.config.webUrl = "https://omem.example.com";
  const item = await upsertItem(app, undefined, { title: "评审退款改造" });
  const long = Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 段：${"核对退款回调和重试。".repeat(14)}`).join("\n\n");
  const body = `**「评审结论」卡住了，等你**\n\n${long}\n\n**流程**\n1. 上下文：已完成\n2. **评审结论：卡住了**\n3. 挑问题：还没到\n\n**接下来**\n- 「评审结论」等你：在流程页写一句话让它重做，或直接标做完、跳过。`;
  const n = await notify(app, { userId: "owner", title: item.title, body, entityId: item.id, link: `#/items/${item.id}/flow`, view: "flow", tone: "warning" });
  const card = await notificationCard(app, n) as { header: { template: string }; body: { elements: Record<string, unknown>[] } };
  const text = JSON.stringify(card);
  expect(card.header.template).toBe("orange");
  expect(text).not.toContain("item:done");
  expect(text).not.toContain("item:cancel");
  expect(text).toContain("打开流程页");
  const [first] = card.body.elements as { content?: string }[];
  expect(first.content).toMatch(/^\*\*「评审结论」卡住了，等你\*\*\n\n第 1 段/);
  expect(first.content).not.toContain("第 8 段");
  const fold = card.body.elements.find((e) => e.tag === "collapsible_panel");
  expect(JSON.stringify(fold)).toContain("第 8 段");
  const tail = card.body.elements.findIndex((e) => typeof e.content === "string" && (e.content as string).startsWith("**流程**"));
  expect(tail).toBeGreaterThan(card.body.elements.indexOf(fold!));
  expect(card.body.elements[tail].content).toContain("**接下来**");
});

it("holds a push back during quiet hours and gives it back once, unless it was read or is old", async () => {
  const { deferNotification, takeDeferred, markRead } = await import("../../../../src/kernel/asks/notify.ts");
  const { run } = await import("../../../../src/core/db.ts");
  const app = await fresh();
  const waiting = await notify(app, { userId: "owner", title: "分支评审要求修改：退款", body: "严重 1" });
  const read = await notify(app, { userId: "owner", title: "已经看过", body: "" });
  const old = await notify(app, { userId: "owner", title: "前天的", body: "" });
  for (const n of [waiting, read, old]) await deferNotification(app, n.id);
  await markRead(app, read.id, "owner");
  await run(app.db, "update notifications set at = ? where id = ?", new Date(Date.now() - 2 * 86400_000).toISOString(), old.id);
  expect((await takeDeferred(app)).map((n) => n.title)).toEqual(["分支评审要求修改：退款"]);
  expect(await takeDeferred(app)).toEqual([]);
});

it("lets a later notification stand for an earlier one: the earlier card is the one to edit", async () => {
  const { notificationCardOf, setNotificationCard } = await import("../../../../src/kernel/asks/notify.ts");
  const { one } = await import("../../../../src/core/db.ts");
  const app = await fresh();
  const asked = await notify(app, { userId: "owner", title: "飞书授权：读周报目录", body: "请打开链接完成授权。", link: "https://example.com/authorize" });
  await setNotificationCard(app, asked.id, "om_auth", null);
  const done = await notify(app, { userId: "owner", title: "飞书授权已完成", body: "已恢复周报目录核对。", replaces: asked.id });
  expect(done.replaces).toBe(asked.id);
  expect(await notificationCardOf(app, done.replaces!)).toEqual({ messageId: "om_auth", bot: null });
  const before = (await one<{ read_at: string | null; context: string }>(app.db, "select read_at, context from notifications where id = ?", asked.id))!;
  expect(before.read_at).toBeTruthy();
  expect(JSON.parse(before.context).replacedBy).toBe(done.id);
  await expect(() => notify(app, { userId: "owner", title: "别人的", body: "", replaces: "n_missing" })).rejects.toThrow(/没有可以更新的通知/);
});

it("updates the first authorization card even when the second requirement arrives before it was sent", async () => {
  const app = await fresh();
  testLarkConfig(app).ownerOpenId = "ou_example";
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  const create = vi.fn(async () => {
    await paused;
    return { code: 0, data: { message_id: "om_auth" } };
  });
  const patch = vi.fn().mockResolvedValue({ code: 0 });
  setLarkClient({ im: { message: { create, patch } } });
  const outlet = larkNotificationOutlet(app);
  const first = await notify(app, { userId: "owner", title: "请授权读取", link: "https://omem.example.com/#/login?features=docs" }, { push: false });
  const sending = outlet.push(first);
  let updating: Promise<void> | undefined;
  try {
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    const next = await notify(app, { userId: "owner", title: "请授权读取和复制", link: "https://omem.example.com/#/login?features=docs,doc-write", replaces: first.id }, { push: false });
    updating = outlet.push(next);
  } finally {
    release();
    await Promise.all([sending, updating]);
  }
  expect(create).toHaveBeenCalledOnce();
  expect(patch).toHaveBeenCalledOnce();
  expect(patch.mock.calls[0][0]).toMatchObject({ path: { message_id: "om_auth" }, data: { content: expect.stringContaining("features=docs,doc-write") } });
});

it("an update about an item (a suggestion, a metric, a moved deadline) offers no button that closes or cancels it", async () => {
  const app = await fresh();
  const item = await upsertItem(app, undefined, { title: "评审消息中心" });
  const card = JSON.stringify(await notificationCard(app, await notify(app, { userId: "owner", title: "前端还有 11 个讨论没清", body: "建议先交 AI 改已认可的 5 条。", entityId: item.id, plain: true })));
  expect(card).not.toContain("item:done");
  expect(card).not.toContain("item:cancel");
  expect(card).toContain("前端还有 11 个讨论没清");
});

it("never sends an in-app-only notification to Feishu, by day or by night; as the newer state of a card it only edits that card", async () => {
  const app = await fresh();
  testLarkConfig(app).ownerOpenId = "ou_example";
  // No quiet hours at all: it is the urgency that keeps it in the app, not the hour.
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  const create = vi.fn().mockResolvedValue({ code: 0, data: { message_id: "om_card" } });
  const patch = vi.fn().mockResolvedValue({ code: 0 });
  setLarkClient({ im: { message: { create, patch } } });
  const outlet = larkNotificationOutlet(app);
  const { one } = await import("../../../../src/core/db.ts");
  const pushedOf = async (id: string) => (await one<{ p: string | null }>(app.db, "select json_extract(context, '$.pushed') p from notifications where id = ?", id))?.p ?? null;

  const record = await notify(app, { userId: "owner", title: "飞书知识库读取完成：《示例知识库》", body: "读了 0 篇，36 篇空间里已有、没再读。", urgency: "silent" }, { push: false });
  await outlet.push(record);
  expect(create).not.toHaveBeenCalled();
  expect(await pushedOf(record.id)).toBeNull();

  const waiting = await notify(app, { userId: "owner", title: "等小王批准脚本", body: "规则「示例」" }, { push: false });
  await outlet.push(waiting);
  expect(create).toHaveBeenCalledOnce();
  const settled = await notify(app, { userId: "owner", title: "小王批准了脚本", body: "已经执行。", urgency: "silent", replaces: waiting.id }, { push: false });
  await outlet.push(settled);
  expect(create).toHaveBeenCalledOnce();
  expect(patch).toHaveBeenCalledOnce();
  expect(patch.mock.calls[0][0]).toMatchObject({ path: { message_id: "om_card" }, data: { content: expect.stringContaining("小王批准了脚本") } });

  // The card it would edit is gone (the edit fails): still nothing new is sent.
  patch.mockRejectedValueOnce(new Error("message recalled"));
  const again = await notify(app, { userId: "owner", title: "脚本的结果已记下", urgency: "silent", replaces: settled.id }, { push: false });
  await outlet.push(again);
  expect(create).toHaveBeenCalledOnce();
});

it("folds what happens again for the same cause into the card first sent: a count and the latest, no new message", async () => {
  const { notifyRecurring } = await import("../../../../src/kernel/asks/notify.ts");
  const { one, run } = await import("../../../../src/core/db.ts");
  const app = await fresh();
  testLarkConfig(app).ownerOpenId = "ou_example";
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  const create = vi.fn().mockResolvedValue({ code: 0, data: { message_id: "om_failed" } });
  const patch = vi.fn().mockResolvedValue({ code: 0 });
  setLarkClient({ im: { message: { create, patch } } });
  const outlet = larkNotificationOutlet(app);
  const fail = (summary: string, runId: string) => notifyRecurring(app, "rule-failed:rule_demo", { userId: "owner", title: "规则「报警处理」执行失败", body: summary, link: `#/runs/${runId}` });

  const first = await fail("监控入口打不开，没取到数据。", "r1");
  await outlet.push(first);
  expect(first).toMatchObject({ title: "规则「报警处理」执行失败", cause: "rule-failed:rule_demo", times: 1 });
  expect(first.replaces).toBeUndefined();

  const second = await fail("浏览器没连上，这一轮没查成。", "r2");
  await outlet.push(second);
  expect(second).toMatchObject({ title: "规则「报警处理」执行失败（第 2 次）", replaces: first.id, times: 2, since: first.since, link: "#/runs/r2" });
  expect(second.body).toMatch(/^浏览器没连上，这一轮没查成。\n\n\d\d:\d\d 以来第 2 次，上面是最近一次的情况。$/);
  const third = await fail("还是没查成。", "r3");
  await outlet.push(third);
  expect(third).toMatchObject({ title: "规则「报警处理」执行失败（第 3 次）", replaces: second.id, times: 3 });
  // One message in Feishu, edited twice.
  expect(create).toHaveBeenCalledOnce();
  expect(patch).toHaveBeenCalledTimes(2);
  expect(patch.mock.calls[1][0]).toMatchObject({ path: { message_id: "om_failed" }, data: { content: expect.stringContaining("第 3 次") } });
  // The earlier ones are history on the web, not unread.
  expect(await one(app.db, "select count(*) n from notifications where read_at is null")).toEqual({ n: 1 });

  // Another cause is its own notification; and past the window from the first time, this one is told anew.
  expect((await notifyRecurring(app, "rule-failed:rule_other", { userId: "owner", title: "规则「周报」执行失败", body: "没有权限。" })).replaces).toBeUndefined();
  const past = new Date(Date.now() - 7 * 3600_000).toISOString();
  await run(app.db, "update notifications set context = json_set(context, '$.since', ?) where id = ?", past, third.id);
  const anew = await fail("第二天又失败了。", "r4");
  expect(anew).toMatchObject({ title: "规则「报警处理」执行失败", times: 1 });
  expect(anew.replaces).toBeUndefined();
});

it("a reminder of someone @-ing the owner in a group goes into that group, only the owner sees it; the private chat when set so or when it cannot be sent there", async () => {
  const app = await fresh();
  testLarkConfig(app).ownerOpenId = "ou_owner";
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_owner')");
  const sent: string[] = [];
  const create = vi.fn(async ({ data }: { data: { receive_id: string } }) => { sent.push(data.receive_id); return { code: 0, data: { message_id: `om_dm${sent.length}` } }; });
  const request = vi.fn(async ({ url, data }: { url: string; data: { chat_id: string; open_id: string } }) => { sent.push(`${url}:${data.chat_id}:${data.open_id}`); return { code: 0, data: { message_id: `om_eph${sent.length}` } }; });
  setLarkClient({ im: { message: { create } }, request });
  const outlet = larkNotificationOutlet(app);
  const mention = { from: "r_x", chatId: "oc_team", chatName: "项目 A 讨论群", chatKind: "group", topicId: null, messageIds: ["om_1"], lastMessageId: "om_1", senderId: "ou_wang", senderName: "小王", refs: [], reply: "off", urgency: "normal", what: "问上线时间" };
  const reminder = async (title: string) => notify(app, { userId: "owner", title, body: "问上线时间", runId: (await createRun(app, { userId: "owner", kind: "agent", title: "处理", notBefore: new Date(Date.now() + 86400_000).toISOString(), input: { spec: "assistant", task: "", mention } })).id }, { push: false });
  await outlet.push(await reminder("小王 在「项目 A 讨论群」找你"));
  expect(sent).toEqual(["/open-apis/ephemeral/v1/send:oc_team:ou_owner"]);
  // Feishu refused it there (the bot is not in that group): the private chat, as before.
  request.mockRejectedValueOnce(new Error("bot is not in the chat"));
  await outlet.push(await reminder("小王 在「项目 A 讨论群」又找你"));
  expect(sent.at(-1)).toBe("oc_owner");
  app.config.mentions.to = "dm";
  await outlet.push(await reminder("小王 在「项目 A 讨论群」还在找你"));
  expect(sent.at(-1)).toBe("oc_owner");
  expect(request).toHaveBeenCalledTimes(2);
});
