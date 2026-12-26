import { afterEach, describe, expect, it } from "vitest";
import { attachmentNote, describeLarkContent, firstDelivery, messageText } from "../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { notificationOrigins } from "../../../../src/kernel/channels/common.ts";
import { refExcerpt } from "../../../../src/context/items/work/evidence.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { addMessage, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  for (const a of apps.splice(0)) a.db.close();
});
const fresh = async () => {
  const app = await testApp();
  apps.push(app);
  return app;
};
const look = (names: Record<string, string | null> = {}) => ({
  chatName: async (id: string) => names[id] ?? null,
  userName: async (id: string) => (id === "ou_w" ? "小王" : id),
  children: async () => [
    { sender: "小王", type: "text", content: JSON.stringify({ text: "接口周三给" }) },
    { sender: "小张", type: "post", content: JSON.stringify({ title: "", content: [[{ tag: "text", text: "收到" }]] }) },
  ],
});

describe("feishu bot message content", () => {
  it("names a shared group and says whether its messages are already captured", async () => {
    const app = await fresh();
    const content = JSON.stringify({ chat_id: "oc_project" });
    const before = await describeLarkContent(app, { messageId: "om_1", type: "share_chat", content }, look({ oc_project: "项目 A 发布群" }));
    expect(before).toMatch(/「项目 A 发布群」chat_id=oc_project/);
    expect(before).toMatch(/set_lark_subscription/);
    const src = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_project", title: "项目 A 发布群", text: "[2026-10-19 10:00] 小王: 明天发版 (om_a)" });
    const after = await describeLarkContent(app, { messageId: "om_1", type: "share_chat", content }, look({ oc_project: "项目 A 发布群" }));
    expect(after).toContain(`(src:${src.id})`);
    // Unreadable group: still the id, never a bare placeholder.
    expect(await describeLarkContent(app, { messageId: "om_2", type: "share_chat", content }, look())).toMatch(/读不到群名.*oc_project/);
  });

  it("reads merged forwards, contact cards and quoted cards", async () => {
    const app = await fresh();
    expect(await describeLarkContent(app, { messageId: "om_3", type: "merge_forward", content: "{}" }, look())).toBe("[合并转发] 2 条\n- 小王: 接口周三给\n- 小张: 收到");
    expect(await describeLarkContent(app, { messageId: "om_4", type: "share_user", content: JSON.stringify({ user_id: "ou_w" }) }, look())).toBe("[分享名片] 小王");
    const card = JSON.stringify({ title: null, elements: [[{ tag: "img", image_key: "img_1" }, { tag: "text", text: "请升级至最新版本客户端，以查看内容" }]] });
    expect(messageText(card, "interactive")).toBe("[卡片]");
    expect(messageText(JSON.stringify({ header: { title: { content: "周报" } }, elements: [{ tag: "markdown", content: "本周完成 3 项" }] }), "interactive")).toBe("[卡片] 周报 本周完成 3 项");
  });

  it("handles a redelivered event once, also after a restart", async () => {
    const app = await fresh();
    expect(await firstDelivery(app, "om_x")).toBe(true);
    expect(await firstDelivery(app, "om_x")).toBe(false);
    expect(await firstDelivery(app, "om_y")).toBe(true);
  });
});

describe("reference excerpts", () => {
  it("shows what the cited lines say instead of 原文1/原文2", async () => {
    const app = await fresh();
    const chat = await upsertSource(app, {
      spaceId: "personal",
      kind: "chat",
      uri: "lark:oc_p2p",
      title: "与 小王 的私聊",
      text: ["[2026-10-19 07:00] 小王: 你在吗 (om_1)", "[2026-10-19 07:02] 小王: 整理一份《差旅报销制度》的说明 ⏎ a. 适用范围 (om_2)"].join("\n"),
    });
    const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://example.com/plan", title: "发布计划", text: "第一行\n周五发版" });
    expect(await refExcerpt(app, `src:${chat.id}#L2-L2`, undefined, "owner")).toMatchObject({ title: "与 小王 的私聊", text: "小王: 整理一份《差旅报销制度》的说明 a. 适用范围" });
    expect(await refExcerpt(app, "src:missing#L1", undefined, "owner")).toBeNull();
    const md = await notificationOrigins(app, [`src:${doc.id}#L2-L2`, `src:${chat.id}#L1-L1`, `src:${chat.id}#L2-L2`], "owner");
    // One link per final URL, labelled with the title, followed by the excerpts.
    expect(md).toContain("- [发布计划](https://example.com/plan)：「周五发版」");
    expect(md.match(/applink\.feishu\.cn/g)).toHaveLength(1);
    expect(md).toContain("「小王: 你在吗」 「小王: 整理一份《差旅报销制度》的说明 a. 适用范围」");
    expect(md).not.toMatch(/原文\d/);
  });
});

describe("read_source for msg: and mem: refs", () => {
  it("用飞书消息 id 定位到有权限的聊天副本和行", async () => {
    const app = await fresh();
    await createSpace(app, { id: "project", name: "项目 A" });
    const primary = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_demo", title: "原会话", text: "早先的讨论\n私有副本" });
    const copy = await upsertSource(app, { spaceId: "project", kind: "chat", uri: "lark:oc_demo", title: "项目群", text: "项目会话\n另一个讨论\n验收结果已通过\n后续讨论" });
    const messageId = "om_example";
    await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms,source_id,line) values(?,?,?,?,?)", messageId, "oc_demo", 1, primary.id, 2);
    await run(app.db, "insert into lark_message_lines(source_id,message_id,line) values(?,?,?)", copy.id, messageId, 3);
    const ctx: ToolContext = { app, runId: null, spaceId: "project", spaces: ["project"], tools: null, actor: "agent", userId: "owner" };
    const r = await callTool(ctx, "read_source", { source: `msg:${messageId}` });
    expect(r.isError).toBe(false);
    expect(r.text).toContain(`src:${copy.id}#L3-L3`);
    expect(r.text).toContain("验收结果已通过");
    expect(r.text).not.toMatch(/另一个讨论|后续讨论|私有副本/);
    expect(await callTool({ ...ctx, spaces: [] }, "read_source", { source: `msg:${messageId}` })).toMatchObject({ isError: true });
    expect(await callTool(ctx, "read_source", { source: messageId })).toMatchObject({ isError: true, text: expect.stringContaining("source 填 msg:") });
  });

  it("reads conversation messages and memories instead of looking them up as sources", async () => {
    const app = await testApp();
    apps.push(app);
    const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const id = await addMessage(app, thread.id, "user", "用 osdk 下的 lark-cli，不要 .ai-devbox 的", null, {});
    const mem = await remember(app, { spaceId: "personal", kind: "fact", content: "lark-cli 用 osdk 的", sourceRefs: [`msg:${id}`] });
    const ctx: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
    expect((await callTool(ctx, "read_source", { source: `msg:${id}` })).text).toContain("用 osdk 下的 lark-cli");
    expect((await callTool(ctx, "read_source", { source: id })).text).toContain("用 osdk 下的 lark-cli"); // bare msg id also works
    const memText = (await callTool(ctx, "read_source", { source: `mem:${mem.id}` })).text;
    expect(memText).toContain("lark-cli 用 osdk 的");
    expect(memText).toContain(`msg:${id}`);
    await expect(callTool(ctx, "read_source", { source: "msg_nope" })).resolves.toMatchObject({ isError: true });
  });

  it("keeps the images of a rich-text message and says where to read them", () => {
    const content = JSON.stringify({ title: "", content: [[{ tag: "at", user_id: "@_user_1" }, { tag: "text", text: " 看下这个报错" }], [{ tag: "img", image_key: "img_v3_a" }], [{ tag: "media", file_key: "file_v3_b", image_key: "img_v3_cover" }]] });
    expect(messageText(content, "post")).toBe(" 看下这个报错\n![Image](img_v3_a)\n[Media: file_v3_b]");
    const note = attachmentNote({ messageId: "om_9", type: "post", content });
    expect(note).toContain("message_id=om_9");
    expect(note).toContain("img_v3_a、file_v3_b");
    expect(note).not.toContain("img_v3_cover");
    expect(attachmentNote({ messageId: "om_10", type: "text", content: JSON.stringify({ text: "你好" }) })).toBe("");
  });
});
