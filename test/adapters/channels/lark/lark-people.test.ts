import { afterEach, describe, expect, it } from "vitest";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { cleanUpLarkIds, formatLine, learnPeople, sourceMessages, storeMessages } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { applyCardMentions, applyMentions, learnCliPeople, peopleByCliIds, rememberPerson, resolveMention } from "../../../../src/adapters/channels/lark/identity/lark-people.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { one } from "../../../../src/core/db.ts";
import { withBot } from "../../../../src/adapters/channels/lark/bot-context.ts";
import { setLarkBotClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { search } from "../../../../src/context/search/search.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp } from "../../../helpers.ts";

const A = "ou_" + "a".repeat(32);
const B = "ou_" + "b".repeat(32);
const C = "ou_" + "c".repeat(32);

/** lark-cli's contact search: its own open_ids → name and enterprise email. */
function fakeContacts(users: Record<string, { name: string; email: string }>) {
  const calls: string[][] = [];
  setLarkCliForTests(async (args) => {
    calls.push(args);
    if (args[0] === "contact" && args[1] === "+search-user") {
      const ids = args[args.indexOf("--user-ids") + 1].split(",");
      return { ok: true, data: { users: ids.filter((id) => users[id]).map((id) => ({ open_id: id, localized_name: users[id].name, enterprise_email: users[id].email })) } };
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  return calls;
}

/** The bot: email → user_id, and messages it sends. */
function fakeBot(userIds: Record<string, string>, opts: { noPermission?: boolean; members?: { member_id: string; name: string }[] } = {}) {
  const sent: any[] = [];
  setLarkClient({
    contact: {
      user: {
        batchGetId: async ({ data }: any) => {
          if (opts.noPermission) throw Object.assign(new Error("403"), { response: { data: { code: 99991672, msg: "Access denied. contact:user.id:readonly" } } });
          return { code: 0, data: { user_list: data.emails.map((e: string) => ({ email: e, user_id: userIds[e] })) } };
        },
      },
    },
    im: { chatMembers: { get: async () => ({ code: 0, data: { items: opts.members ?? [], has_more: false } }) }, message: { create: async (args: any) => (sent.push(args), { code: 0, data: { message_id: "om_sent" } }) } },
  });
  return sent;
}

afterEach(() => {
  setLarkCliForTests(null);
  setLarkClient(null);
});

describe("people across Feishu apps", () => {
  it("learns names and emails for lark-cli's ids once, in batches", async () => {
    const app = testApp();
    const calls = fakeContacts({ [A]: { name: "小王", email: "wang@example.com" }, [B]: { name: "小李", email: "li@example.com" } });
    await learnCliPeople(app, [A, B, A]);
    await learnCliPeople(app, [A]);
    expect(calls).toHaveLength(1);
    expect(peopleByCliIds(app, [A, B]).get(B)).toMatchObject({ name: "小李", email: "li@example.com" });
  });

  it("resolves who to @ by name or email, and says which one when names repeat", async () => {
    const app = testApp();
    rememberPerson(app, { cliOpenId: A, name: "小王", email: "wang@example.com" });
    rememberPerson(app, { cliOpenId: B, name: "小李", email: "li1@example.com" });
    rememberPerson(app, { cliOpenId: C, name: "小李", email: "li2@example.com" });
    fakeBot({ "wang@example.com": "u_wang", "li2@example.com": "u_li2", "new@example.com": "u_new" });
    expect(await resolveMention(app, "小王")).toEqual({ name: "小王", userId: "u_wang", email: "wang@example.com" });
    // Remembered: no second lookup needed.
    expect(one(app.db, "select user_id from lark_people where email = 'wang@example.com'")).toEqual({ user_id: "u_wang" });
    await expect(resolveMention(app, "小李")).rejects.toThrow(/“小李”有 2 条同名联系人记录，尚未核实是否同一人：小李（li1@example.com）、小李（li2@example.com）/);
    expect(await resolveMention(app, "li2@example.com")).toMatchObject({ userId: "u_li2" });
    expect(await resolveMention(app, "new@example.com")).toMatchObject({ userId: "u_new" });
    await expect(resolveMention(app, "陌生人")).rejects.toThrow(/给出邮箱/);
    expect(await resolveMention(app, "all")).toEqual({ all: true });
    fakeBot({}, { noPermission: true });
    await expect(resolveMention(app, "li1@example.com")).rejects.toThrow(/omem lark bot-permissions/);
  });

  it("writes mentions as text and card tags", () => {
    const p = { name: "小王", userId: "u_wang", email: "wang@example.com" };
    expect(applyMentions("@小王 看下这个", [p], "text")).toBe('<at user_id="u_wang">小王</at> 看下这个');
    expect(applyMentions("看下这个", [p, { all: true }], "text")).toBe('<at user_id="u_wang">小王</at> <at user_id="all"></at> 看下这个');
    expect(applyMentions("请 @wang@example.com 确认", [p], "card")).toBe("请 <at id=u_wang></at> 确认");
    // A card that already writes @名字 gets the real mention there, not a second one on top.
    const card = { body: { elements: [{ tag: "markdown", content: "@小王 请审批" }, { tag: "column_set", columns: [{ elements: [{ tag: "markdown", content: "抄送 @所有人" }] }] }] } };
    const out = applyCardMentions(card, [p, { all: true }]) as typeof card;
    expect(out.body.elements[0]).toEqual({ tag: "markdown", content: "<at id=u_wang></at> 请审批" });
    expect(JSON.stringify(out)).toContain("抄送 <at id=all></at>");
    expect(JSON.stringify(out).match(/<at id=u_wang>/g)).toHaveLength(1);
    expect(card.body.elements[0].content).toBe("@小王 请审批");
    expect((applyCardMentions(card, [{ name: "小李", userId: "u_li", email: null }]) as typeof card).body.elements[0]).toEqual({ tag: "markdown", content: "<at id=u_li></at>" });
  });

  it("@s people through lark_send", async () => {
    const app = testApp();
    rememberPerson(app, { cliOpenId: A, name: "小王", email: "wang@example.com" });
    const sent = fakeBot({ "wang@example.com": "u_wang" }, { members: [{ member_id: B, name: "小王" }] });
    createThread(app, { userId: "owner", spaceId: "personal", channel: "lark-watch", key: "oc_g" });
    const ctx = toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", larkChats: ["oc_g"] }))!;
    expect((await callTool(ctx, "lark_send", { chat_id: "oc_g", text: "@小王 发布清单好了吗", mentions: ["小王"] })).text).toMatch(/已发送/);
    expect(JSON.parse(sent[0].data.content).text).toBe(`<at user_id="${B}">小王</at> 发布清单好了吗`);
    await callTool(ctx, "lark_send", { chat_id: "oc_g", markdown: "**提醒**", mentions: ["wang@example.com"] });
    expect(JSON.parse(sent[1].data.content).body.elements[0].content).toBe("<at id=u_wang></at> **提醒**");
  });

  it("uses known bot-side open_ids for people and bots, never capture ids or app ids", async () => {
    const app = testApp();
    rememberPerson(app, { botOpenId: B, name: "协作机器人" });
    rememberPerson(app, { cliOpenId: A, name: "小王" });
    fakeBot({});
    expect(await resolveMention(app, "协作机器人")).toMatchObject({ userId: B });
    expect(await resolveMention(app, B)).toMatchObject({ userId: B });
    expect(await resolveMention(app, "协作机器人", "oc_g")).toMatchObject({ userId: B });
    await expect(resolveMention(app, A)).rejects.toThrow(/给出邮箱/);
    await expect(resolveMention(app, A, "oc_g")).rejects.toThrow(/不能用采集应用/);
    await expect(resolveMention(app, "cli_test")).rejects.toThrow(/app_id 不能/);
  });

  it("resolves split name records from the target group without joining identities by name", async () => {
    const app = testApp();
    rememberPerson(app, { cliOpenId: A, name: "小王", email: "wang@example.com" });
    rememberPerson(app, { botOpenId: B, name: "小王" });
    const pages: any[] = [];
    setLarkClient({ im: { chatMembers: { get: async (args: any) => {
      pages.push(args);
      return { code: 0, data: args.params.page_token
        ? { items: [{ member_id: B, name: "小王" }], has_more: false }
        : { items: [{ member_id: C, name: "小李" }], has_more: true, page_token: "next" } };
    } } } });
    expect(await resolveMention(app, "小王", "oc_g")).toEqual({ name: "小王", userId: B, email: null });
    expect(pages).toHaveLength(2);
    expect(pages[1]).toMatchObject({ path: { chat_id: "oc_g" }, params: { member_id_type: "open_id", page_token: "next" } });
    expect(peopleByCliIds(app, [A]).get(A)?.botOpenId).toBeNull();
  });

  it("finds a bot in historical mentions without requiring another simultaneous @", async () => {
    const app = testApp();
    rememberPerson(app, { cliOpenId: A, name: "协作机器人" });
    const reads: any[] = [];
    const client = (id: string) => ({ im: {
      chatMembers: { get: async () => ({ code: 0, data: { items: [], has_more: false } }) },
      message: { list: async (args: any) => {
        reads.push(args);
        return { code: 0, data: args.params.page_token
          ? { items: [{ chat_id: "oc_g", mentions: [{ id, id_type: "open_id", name: "协作机器人" }] }], has_more: false }
          : { items: [], has_more: true, page_token: "next" } };
      } },
    } });
    setLarkClient(client(B));
    expect(await resolveMention(app, "协作机器人", "oc_g")).toEqual({ name: "协作机器人", userId: B, email: null, bot: true });
    expect(reads).toHaveLength(2);
    expect(reads[0].params).toMatchObject({ container_id: "oc_g", container_id_type: "chat" });
    expect(await resolveMention(app, "协作机器人", "oc_g")).toMatchObject({ userId: B });
    expect(reads).toHaveLength(2);
    expect(peopleByCliIds(app, [A]).get(A)?.botOpenId).toBeNull();
    setLarkBotClient("second", client(C));
    try {
      expect(await withBot("second", () => resolveMention(app, "协作机器人", "oc_g"))).toMatchObject({ userId: C });
    } finally {
      setLarkBotClient("second", null);
    }
  });

  it("rejects ambiguous or incomplete historical mentions, and never trusts capture ids", async () => {
    const app = testApp();
    let mode = "duplicate";
    setLarkClient({ im: {
      chatMembers: { get: async () => ({ code: 0, data: { items: [], has_more: false } }) },
      message: { list: async () => ({ code: mode === "permission" ? 99991672 : 0, data: {
        items: [B, ...(mode === "duplicate" ? [C] : [])].map(id => ({ mentions: [{ id, id_type: "open_id", name: "协作机器人" }] })),
        has_more: mode === "incomplete", page_token: mode === "incomplete" ? "repeat" : undefined,
      } }) },
    } });
    await expect(resolveMention(app, "协作机器人", "oc_g")).rejects.toThrow(/不同身份/);
    mode = "incomplete";
    await expect(resolveMention(app, "协作机器人", "oc_g")).rejects.toThrow(/分页不完整/);
    mode = "permission";
    await expect(resolveMention(app, "协作机器人", "oc_g")).rejects.toThrow(/发送机器人的群消息读取权限/);
    mode = "single";
    await expect(resolveMention(app, A, "oc_g")).rejects.toThrow(/不能用采集应用/);
    expect(await resolveMention(app, B, "oc_g")).toMatchObject({ userId: B });
  });

  it("rejects namesakes on a later page and incomplete member lists", async () => {
    const app = testApp();
    let mode = "duplicate";
    setLarkClient({ im: { chatMembers: { get: async ({ params }: any) => ({ code: 0, data: params.page_token
      ? { items: [{ member_id: C, name: "小王" }], has_more: mode !== "duplicate", page_token: "next" }
      : { items: [{ member_id: B, name: "小王" }], has_more: true, page_token: "next" } }) } } });
    await expect(resolveMention(app, "小王", "oc_g")).rejects.toThrow(/目标群有 2 位/);
    mode = "incomplete";
    await expect(resolveMention(app, "小王", "oc_g")).rejects.toThrow(/分页未完成/);
  });

  it("checks sending scope before looking up a target group's people", async () => {
    const app = testApp();
    let reads = 0;
    setLarkClient({ im: { message: { get: async () => ({ data: { items: [{ chat_id: "oc_other" }] } }) }, chatMembers: { get: async () => { reads++; throw new Error("should not read"); } } } });
    const ctx = toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", larkChats: ["oc_allowed"] }))!;
    expect(await callTool(ctx, "lark_send", { chat_id: "oc_other", text: "请确认", mentions: ["小王"] })).toMatchObject({ isError: true });
    expect(await callTool(ctx, "lark_send", { chat_id: "oc_allowed", reply_to: "om_other", text: "请确认", mentions: ["小王"] })).toMatchObject({ isError: true });
    expect(await callTool(ctx, "lark_send", { user_id: "oc_allowed", reply_to: "om_other", text: "请确认", mentions: ["小王"] })).toMatchObject({ isError: true });
    expect(reads).toBe(0);
  });

  it("reports a nonzero directory response as a permission error, not an unknown person", async () => {
    const app = testApp();
    setLarkClient({ contact: { user: { batchGetId: async () => ({ code: 99991672, msg: "Access denied" }) } } });
    await expect(resolveMention(app, "wang@example.com")).rejects.toThrow(/bot-permissions/);
  });

  it("skips absent names instead of falling back to global namesakes or email and sends the other mentions", async () => {
    const app = testApp();
    rememberPerson(app, { cliOpenId: A, name: "小李", email: "li@example.com" });
    rememberPerson(app, { botOpenId: B, name: "小李", userId: "u_li" });
    const sent: any[] = []; let directoryCalls = 0, pages = 0;
    setLarkClient({ contact: { user: { batchGetId: async () => { directoryCalls++; throw new Error("must not look up absent people"); } } },
      im: { chatMembers: { get: async ({ params }: any) => {
        pages++;
        return { code: 0, data: params.page_token ? { items: [{ member_id: C, name: "小王" }], has_more: false }
          : { items: [], has_more: true, page_token: "next" } };
      } }, message: { create: async (args: any) => { sent.push(args); return { code: 0, data: { message_id: "om_sent" } }; } } } });
    const ctx = toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", larkChats: ["oc_g"] }))!;
    const result = await callTool(ctx, "lark_send", { chat_id: "oc_g", text: "@小王 @小李 请核查", mentions: ["小王", "小李"] });
    expect(result.isError).toBe(false);
    expect(result.text).toMatch(/已发送.*已跳过不在目标群的 @ 对象：小李/);
    // The owner's run can bring the person in when they are needed there.
    expect(result.text).toContain("lark_invite");
    expect(result.text).not.toMatch(/重名|邮箱/);
    expect(directoryCalls).toBe(0); expect(pages).toBe(4); expect(sent).toHaveLength(1);
    const text = JSON.parse(sent[0].data.content).text;
    expect(text).toBe(`<at user_id="${C}">小王</at> 小李 请核查`);
    expect(text).not.toContain(B);
  });

  it("sends Markdown that @s another app's bot as a post, so the bot hears it", async () => {
    const app = testApp();
    const sent: any[] = [];
    setLarkClient({ im: {
      chatMembers: { get: async () => ({ code: 0, data: { items: [{ member_id: C, name: "小王" }], has_more: false } }) },
      message: {
        list: async () => ({ code: 0, data: { items: [{ chat_id: "oc_g", mentions: [{ id: B, id_type: "open_id", name: "构建管家" }] }], has_more: false } }),
        create: async (args: any) => { sent.push(args); return { code: 0, data: { message_id: "om_sent" } }; },
      },
    } });
    const ctx = toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", larkChats: ["oc_g"] }))!;
    const result = await callTool(ctx, "lark_send", { chat_id: "oc_g", markdown: "@构建管家 **编译失败**，请修复后告诉 @小王", mentions: ["构建管家", "小王"] });
    expect(result.isError, result.text).toBe(false);
    expect(sent[0].data.msg_type).toBe("post");
    const post = JSON.parse(sent[0].data.content).zh_cn;
    expect(post.content[0]).toEqual([{ tag: "at", user_id: B }, { tag: "at", user_id: C }, { tag: "text", text: " " }]);
    expect(post.content[1]).toEqual([{ tag: "md", text: "@构建管家 **编译失败**，请修复后告诉 @小王" }]);
    // People alone still go as a card.
    sent.length = 0;
    await callTool(ctx, "lark_send", { chat_id: "oc_g", markdown: "@小王 看下", mentions: ["小王"] });
    expect(sent[0].data.msg_type).toBe("interactive");
  });

  it("also checks a uniquely cached person's name and still posts when every ordinary mention is absent", async () => {
    const app = testApp();
    rememberPerson(app, { botOpenId: B, name: "小李", userId: "u_li" });
    const sent = fakeBot({});
    const ctx = toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", larkChats: ["oc_g"] }))!;
    const result = await callTool(ctx, "lark_send", { chat_id: "oc_g", markdown: "核查已完成", mentions: ["小李"] });
    expect(result.isError).toBe(false); expect(result.text).toContain("已跳过不在目标群");
    expect(JSON.stringify(sent[0].data)).not.toContain("<at");
    // Confidential / urgent delivery must not silently turn into ordinary group delivery.
    const privileged = { ...ctx, larkPowers: { urgent: true, private: true } };
    for (const delivery of [{ only_to: ["小李"] }, { urgent: ["小李"] }]) {
      expect((await callTool(privileged, "lark_send", { chat_id: "oc_g", text: "请处理", ...delivery })).isError).toBe(true);
    }
    expect(sent).toHaveLength(1);
  });

  it.each(["permission", "incomplete", "duplicate"])("does not turn %s member lookup errors into an absent-person skip", async mode => {
    const app = testApp(); let sends = 0;
    setLarkClient({ im: { chatMembers: { get: async () => mode === "permission" ? { code: 99991672 } : { code: 0, data: {
      items: mode === "duplicate" ? [{ member_id: B, name: "小李" }, { member_id: C, name: "小李" }] : [],
      has_more: mode === "incomplete", page_token: mode === "incomplete" ? "repeat" : undefined,
    } } }, message: { create: async () => { sends++; return { code: 0 }; } } } });
    const ctx = toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", larkChats: ["oc_g"] }))!;
    const result = await callTool(ctx, "lark_send", { chat_id: "oc_g", text: "核查结果", mentions: ["小李"] });
    expect(result.isError).toBe(true); expect(result.text).not.toContain("已跳过"); expect(sends).toBe(0);
  });

  it("keeps lark-cli's ids out of chat lines and shows emails on the page", async () => {
    const app = testApp();
    fakeContacts({ [A]: { name: "小王", email: "wang@example.com" }, [B]: { name: "小李", email: "li@example.com" } });
    const card = { message_id: "om_c", msg_type: "interactive", content: `<card title="待审批">\n提交人 @小王(${A}) 抄送 @Deng Zhou (周灯)(${C})\n</card>`, create_time: String(Date.now()), sender: { id: "cli_x", name: "审批", sender_type: "app" } };
    const text = { message_id: "om_t", msg_type: "text", content: "@小李 看下", create_time: String(Date.now()), sender: { id: A, name: "小王" }, mentions: [{ id: B, key: "@_user_1", name: "小李" }] };
    const line = formatLine(card as never, {});
    expect(line).toContain("提交人 @小王 抄送 @Deng Zhou (周灯)");
    expect(line).not.toContain("ou_");
    const src = upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_x", title: "群", text: [line, formatLine(text as never, {})].join("\n") });
    storeMessages(app, "oc_x", [card, text] as never, { sourceId: src.id, firstLine: 1 });
    await learnPeople(app, [card, text] as never);
    const view = sourceMessages(app, src.id);
    expect(view.messages[0].content).not.toContain("ou_");
    expect(view.messages[0].mentions).toEqual([
      { name: "小王", email: "wang@example.com" },
      { name: "Deng Zhou (周灯)", email: null },
    ]);
    expect(view.messages[1].mentions).toEqual([{ name: "小李", email: "li@example.com" }]);
    // The stored row keeps the id.
    expect(one<{ content: string }>(app.db, "select content from lark_messages where message_id = 'om_c'")!.content).toContain(A);
  });

  it("cleans ids out of chats captured before, once", async () => {
    const app = testApp();
    fakeContacts({ [A]: { name: "小王", email: "wang@example.com" } });
    const src = upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_old", title: "旧群", text: `[2026-10-10 10:00] 审批: <card> ⏎ @小王(${A}) 请审批 (om_1)\n[2026-10-10 10:01] 小王: 好 (om_2)` });
    storeMessages(app, "oc_old", [{ message_id: "om_1", msg_type: "interactive", content: `@小王(${A}) 请审批`, create_time: "1", sender: { id: "cli_x", sender_type: "app" } }] as never, {});
    expect((await search(app, A, { userId: "owner", limit: 5 })).length).toBeGreaterThan(0);
    await cleanUpLarkIds(app);
    const text = one<{ text: string }>(app.db, "select text from sources where id = ?", src.id)!.text;
    expect(text).toBe("[2026-10-10 10:00] 审批: <card> ⏎ @小王 请审批 (om_1)\n[2026-10-10 10:01] 小王: 好 (om_2)");
    // Search no longer finds the id.
    expect(await search(app, A, { userId: "owner", limit: 5 })).toEqual([]);
    expect((await search(app, "请审批", { userId: "owner", limit: 5 })).length).toBeGreaterThan(0);
    expect(peopleByCliIds(app, [A]).get(A)?.email).toBe("wang@example.com");
  });
});
