import { afterEach, expect, it } from "vitest";
import { atAsker } from "../../../src/loops/mentions/mention-reply.ts";
import { realMentions } from "../../../src/adapters/channels/lark/identity/lark-people.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { testApp } from "../../helpers.ts";
import { one } from "../../../src/core/db.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { setLarkClient(null); for (const app of apps.splice(0)) app.db.close(); });

it("@s the asker once: the handler's own “@名字” becomes the real mention, otherwise one goes in front", () => {
  expect(atAsker("@小王 这个口径对上了", "小王", "ou_w")).toBe("<at id=ou_w></at> 这个口径对上了");
  expect(atAsker("对上了，辛苦 @小王 带一下", "小王", "ou_w")).toBe("对上了，辛苦 <at id=ou_w></at> 带一下");
  expect(atAsker("这个口径对上了", "小王", "ou_w")).toBe("<at id=ou_w></at> 这个口径对上了");
  expect(atAsker("<at id=ou_w></at> 好", "小王", "ou_w")).toBe("<at id=ou_w></at> 好");
  expect(atAsker("@小王 好", "小王", null)).toBe("@小王 好");
});

it("every @名字 the bot posts into a group becomes a real mention when the person is known or in the chat", async () => {
  const app = await testApp(); apps.push(app);
  const members = [{ member_id: "ou_yf", name: "一帆" }, { member_id: "ou_li", name: "小李" }];
  let scans = 0;
  setLarkClient({ im: { chatMembers: { get: async () => (scans++, { code: 0, data: { items: members, has_more: false } }) } } });
  const text = "@小王 查过了。@一帆 确认下今天按 30% 还是 50%，@小李确认下管理员时间；@路人甲 不在群里。再提一次 @一帆。";
  const out = await realMentions(app, text, "oc_team", { 小王: "ou_w" });
  expect(out).toBe("<at id=ou_w></at> 查过了。<at id=ou_yf></at> 确认下今天按 30% 还是 50%，<at id=ou_li></at>确认下管理员时间；@路人甲 不在群里。再提一次 一帆。");
  expect(scans).toBeGreaterThan(0);
  // No chat (a private chat): only the people already known.
  expect(await realMentions(app, "@小王 和 @一帆", null, { 小王: "ou_w" })).toBe("<at id=ou_w></at> 和 @一帆");
});

it("an @ already put in front is not followed by the same name again as plain text", async () => {
  const app = await testApp(); apps.push(app);
  setLarkClient({ im: { chatMembers: { get: async () => ({ code: 0, data: { items: [{ member_id: "ou_w", name: "小王" }], has_more: false } }) } } });
  expect(await realMentions(app, "<at id=ou_w></at> @小王 已改好", "oc_team")).toBe("<at id=ou_w></at> 已改好");
  expect(await realMentions(app, "<at id=ou_w></at> 已改好，@小王 看下", "oc_team")).toBe("<at id=ou_w></at> 已改好，小王 看下");
});

it("sendLark turns @名字 into real mentions for every path, and leaves code and emails alone", async () => {
  const app = await testApp(); apps.push(app);
  const { sendLark, setMentionResolver } = await import("../../../src/adapters/channels/lark/messages/lark-send.ts");
  const sent: string[] = [];
  setLarkClient({ im: {
    chatMembers: { get: async () => ({ code: 0, data: { items: [{ member_id: "ou_yq", name: "杨祺" }], has_more: false } }) },
    message: { create: async ({ data }: any) => (sent.push(data.content), { code: 0, data: { message_id: "om_1" } }) },
  } });
  setMentionResolver((md, where) => realMentions(app, md, where.chatId ?? null));
  try {
    await sendLark({ chatId: "oc_team" }, { markdown: "@杨祺 申请单已取消。写法见 `@Component`，邮件发 a@杨祺.com" });
    expect(sent[0]).toContain("<at id=ou_yq></at> 申请单已取消");
    expect(sent[0]).toContain("`@Component`");
    expect(sent[0]).toContain("a@杨祺.com");
  } finally {
    setMentionResolver(null);
  }
});

it("cards too: @名字 in a card's Markdown, when sent and when the card is updated (the answer written into a progress card)", async () => {
  const app = await testApp(); apps.push(app);
  const { sendLark, updateLarkCard, buildCard, setMentionResolver } = await import("../../../src/adapters/channels/lark/messages/lark-send.ts");
  const { run } = await import("../../../src/core/db.ts");
  const posted: string[] = [];
  setLarkClient({ im: {
    chatMembers: { get: async () => ({ code: 0, data: { items: [{ member_id: "ou_yq", name: "杨祺" }, { member_id: "ou_zx", name: "张欣" }], has_more: false } }) },
    message: {
      create: async ({ data }: any) => (posted.push(data.content), { code: 0, data: { message_id: "om_card" } }),
      patch: async ({ data }: any) => (posted.push(data.content), { code: 0, data: {} }),
    },
  } });
  setMentionResolver(async (md, where) => {
    const chatId = where.chatId ?? (where.replyTo ? (await one<{ chat_id?: string }>(app.db, "select chat_id from lark_sent where message_id = ?", where.replyTo))?.chat_id : undefined);
    return realMentions(app, md, chatId ?? null);
  });
  try {
    await sendLark({ chatId: "oc_ops" }, { card: buildCard({ title: "处理中", blocks: [{ markdown: "请 @杨祺 和 @张欣 看一下" }] }) });
    expect(posted[0]).toContain("<at id=ou_yq></at> 和 <at id=ou_zx></at> 看一下");
    await run(app.db, "insert into lark_sent(message_id, chat_id, purpose, bot, at) values('om_card','oc_ops','progress','main',?)", new Date().toISOString());
    await updateLarkCard("om_card", buildCard({ blocks: [{ markdown: "@杨祺 申请单已取消，@张欣 跟进一下" }] }));
    expect(posted[1]).toContain("<at id=ou_yq></at> 申请单已取消，<at id=ou_zx></at> 跟进一下");
  } finally {
    setMentionResolver(null);
  }
});

it("a card update Lark refuses for frequency is tried again instead of leaving the card stale", async () => {
  const app = await testApp(); apps.push(app);
  const { updateLarkCard, buildCard, cardRetryWaits } = await import("../../../src/adapters/channels/lark/messages/lark-send.ts");
  const waits = cardRetryWaits.splice(0, cardRetryWaits.length, 1, 1);
  let tries = 0;
  const limited = () => Object.assign(new Error("Request failed with status code 400"), { response: { data: { code: 230020 } } });
  setLarkClient({ im: { message: { patch: async () => { if (++tries < 3) throw limited(); return { code: 0, data: {} }; } } } });
  try {
    await updateLarkCard("om_old", buildCard({ blocks: [{ markdown: "已失效" }] }));
    expect(tries).toBe(3);
    // Any other refusal is not retried, and the limit is not retried for ever.
    tries = 0;
    setLarkClient({ im: { message: { patch: async () => { tries++; throw Object.assign(new Error("no"), { response: { data: { code: 230001 } } }); } } } });
    await expect(updateLarkCard("om_old", buildCard({ blocks: [{ markdown: "已失效" }] }))).rejects.toThrow();
    expect(tries).toBe(1);
    tries = 0;
    setLarkClient({ im: { message: { patch: async () => { tries++; throw limited(); } } } });
    await expect(updateLarkCard("om_old", buildCard({ blocks: [{ markdown: "已失效" }] }))).rejects.toThrow();
    expect(tries).toBe(3);
  } finally {
    cardRetryWaits.splice(0, cardRetryWaits.length, ...waits);
  }
});
