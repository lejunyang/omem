import { afterEach, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { notify } from "../../../src/kernel/asks/notify.ts";
import { addItemEvent, getItem, itemEvents, upsertItem } from "../../../src/context/items/store.ts";
import { createUser } from "../../../src/core/users.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { persistChatMessages, type LarkMessage } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { handFound } from "../../../src/loops/mentions/mentions.ts";
import { citationProblem } from "../../../src/context/items/notice.ts";
import { namedCitations } from "../../../src/context/items/item-notification.ts";
import { itemNotificationCard } from "../../../src/adapters/channels/lark/cards/notification-cards.ts";
import { recordInteraction, setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { nextRunDone } from "../../../src/context/items/work/lines.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { setLarkClient(null); for (const a of apps.splice(0)) a.db.close(); });

async function fixture() {
  const app = await testApp(); apps.push(app);
  const msg = (id: string, text: string, sender = "小王"): LarkMessage => ({ message_id: id, chat_id: "oc_team", msg_type: "text", content: text, create_time: String(Date.now() - 3600_000), sender: { id: `ou_${id}`, name: sender, sender_type: "user" } });
  const chat = await persistChatMessages(app, { chatId: "oc_team", spaceId: "personal", name: "项目 A 讨论群", messages: [msg("om_a", "周三上线需要负责人点头"), msg("om_b", "白名单那批账号还没加回来")] });
  await run(app.db, "insert or replace into lark_cursors(chat_id,name,chat_mode,kind) values('oc_team','项目 A 讨论群','group','group')");
  const line = async (id: string) => (await one<{ line: number }>(app.db, "select line from lark_message_lines where message_id = ?", id))!.line;
  const ref = async (id: string) => `src:${chat.id}#L${await line(id)}`;
  const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://example.com/plan", title: "上线计划", text: "周三上线\n回滚预案已备好" });
  const item = await upsertItem(app, undefined, { title: "项目 A 周三上线", sourceRefs: [await ref("om_a"), await ref("om_b"), `src:${doc.id}#L2-L2`] });
  const as = async (kind: Parameters<typeof createRun>[1]["kind"]) => {
    const r = await createRun(app, { userId: "owner", kind, spaceId: "personal", title: kind, notBefore: "2999-01-01T00:00:00Z" });
    return { app, runId: r.id, spaceId: "personal", spaces: null, writable: undefined, tools: null, actor: "agent", userId: "owner", role: kind, larkChats: null } as ToolContext;
  };
  return { app, chat, ref, doc, item, as };
}

const latest = (app: Awaited<ReturnType<typeof testApp>>) => one<{ id: string; title: string; context: string }>(app.db, "select id, title, context from notifications order by rowid desc limit 1");

describe("事项通知：宿主按 need 决定推不推", () => {
  it("fyi 不推、记到时间线；result 进汇总；后台角色必须交结构", async () => {
    const { app, item, ref, as } = await fixture();
    const heartbeat = await as("heartbeat");
    // A background role must say what it is.
    const bare = await callTool(heartbeat, "notify", { entity: "item", entity_id: item.id, title: "上线有变化", body: "小王说要点头", source_refs: [await ref("om_a")] });
    expect(bare.isError).toBe(true);
    expect(bare.text).toContain("need");
    const fyi = await callTool(heartbeat, "notify", { entity: "item", entity_id: item.id, need: "fyi", title: "小王确认了回滚预案", body: "回滚预案备好了", source_refs: [await ref("om_a")] });
    expect(fyi.isError, fyi.text).toBe(false);
    expect(fyi.text).toContain("不推送");
    const n = JSON.parse((await latest(app))!.context);
    expect(n.urgency).toBe("silent");
    expect((await itemEvents(app, item.id)).some((e) => e.kind === "note" && e.text.includes("小王确认了回滚预案"))).toBe(true);
    // A result goes with the day's news, whatever urgency the agent asked for short of urgent.
    const result = await callTool(heartbeat, "notify", { entity: "item", entity_id: item.id, need: "result", urgency: "normal", title: "白名单已加回", body: "这批账号已加回", did: "查了白名单记录，已加回", source_refs: [await ref("om_b")] });
    expect(result.isError, result.text).toBe(false);
    expect(JSON.parse((await latest(app))!.context).urgency).toBe("later");
  });

  it("decide 要 ask 和选项，选项写动作；引用不能是数字或末尾的“原话：”", async () => {
    const { item, ref, as } = await fixture();
    const hb = await as("heartbeat");
    const base = { entity: "item", entity_id: item.id, title: "周三上线要你点头", body: "小王在等你点头", did: "核对了上线计划", source_refs: [await ref("om_a")] };
    expect((await callTool(hb, "notify", { ...base, need: "decide" })).text).toContain("ask");
    expect((await callTool(hb, "notify", { ...base, need: "decide", ask: "周三上线要你点头" })).text).toContain("options");
    expect((await callTool(hb, "notify", { ...base, need: "decide", ask: "周三上线要你点头", options: [{ label: "已处理" }] })).text).toContain("不是一个下一步");
    expect((await callTool(hb, "notify", { ...base, need: "act", ask: "周三上线要你点头", did: "" })).text).toContain("did");
    expect(citationProblem(`小王在等 [1](${await ref("om_a")})`)).toMatch(/数字/);
    expect(citationProblem(`小王在等。\n\n原话：「周三上线需要负责人点头」`)).toMatch(/原话/);
    expect(citationProblem(`小王在等。\n\n来源：[小王在项目群说的](${await ref("om_a")})`)).toMatch(/末尾/);
    expect(citationProblem(`小王在等你点头 [小王在项目群说的](${await ref("om_a")})。`)).toBeNull();
    // A conversation's assistant is not held to the structure.
    const chat = await callTool({ ...hb, runId: null }, "notify", { entity: "item", entity_id: item.id, title: "上线", body: "提醒一下" });
    expect(chat.isError, chat.text).toBe(false);
  });

  it("同一件事还没处理的卡片：后来的同一个问题更新它，不另发", async () => {
    const { app, item, ref, as } = await fixture();
    const hb = await as("heartbeat");
    const ask = { entity: "item", entity_id: item.id, need: "decide", ask: "周三上线要你点头", options: [{ label: "可以上", then: "回复小王周三可以上线" }, { label: "先不上" }], did: "核对了上线计划", source_refs: [await ref("om_a")] };
    expect((await callTool(hb, "notify", { ...ask, title: "周三上线要你点头", body: "小王在等" })).isError).toBe(false);
    const first = (await latest(app))!.id;
    const again = await callTool(await as("heartbeat"), "notify", { ...ask, title: "周三上线还在等你点头", body: "小王又问了" });
    expect(again.isError, again.text).toBe(false);
    expect(again.text).toContain("更新");
    expect(JSON.parse((await latest(app))!.context).replaces).toBe(first);
  });

  it("另一条路在处理这件事时，后台角色不再提醒，改记到事项上", async () => {
    const { app, item, ref, as } = await fixture();
    await createRun(app, { userId: "owner", kind: "mention", spaceId: "personal", title: "小王在「项目 A 讨论群」找你", notBefore: "2999-01-01T00:00:00Z", input: { channel: "lark", chatId: "oc_team", chatName: "项目 A 讨论群", chatKind: "group", topicId: null, messageIds: ["om_a"] } });
    const r = await callTool(await as("heartbeat"), "notify", { entity: "item", entity_id: item.id, need: "act", ask: "回复小王", did: "看了群消息", title: "小王在等你", body: "小王在等你回复", source_refs: [await ref("om_a")] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("upsert_item");
    expect(await one(app.db, "select 1 from notifications")).toBeUndefined();
  });
});

describe("整理不直接提醒：要本人定或做的交给“有人找你”", () => {
  it("交给有人找你的处理，同一条消息只交一次", async () => {
    const { app, item, ref, as } = await fixture();
    const ingest = await as("ingest");
    const r = await callTool(ingest, "notify", { entity: "item", entity_id: item.id, need: "decide", ask: "周三上线要你点头", options: [{ label: "可以上", then: "回复小王周三可以上线" }], did: "记成了事项", title: "周三上线要你点头", body: "小王在等你点头", source_refs: [await ref("om_a")] });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("有人找你");
    expect(await one(app.db, "select 1 from notifications")).toBeUndefined();
    const mention = (await one<{ id: string; input: string }>(app.db, "select id, input from runs where kind = 'mention'"))!;
    const input = JSON.parse(mention.input);
    expect(input.messageIds).toEqual(["om_a"]);
    expect(input.found).toMatchObject({ what: "周三上线要你点头", itemId: item.id, by: ingest.runId });
    // Handed already: the same message is not handed or told twice.
    expect(await handFound(app, { refs: [await ref("om_a")], what: "周三上线", by: "r_other" })).toMatchObject({ already: expect.any(String) });
    expect(await all(app.db, "select 1 from runs where kind = 'mention'")).toHaveLength(1);
    // A fyi from 整理 is only written down.
    const fyi = await callTool(await as("ingest"), "notify", { entity: "item", entity_id: item.id, need: "fyi", title: "小王说白名单还没加", body: "白名单还没加回来", source_refs: [await ref("om_b")] });
    expect(fyi.isError, fyi.text).toBe(false);
    expect(JSON.parse((await latest(app))!.context).urgency).toBe("silent");
  });

  it("交不过去（有人找你关着、引用的不是聊天）时照常提醒，不丢", async () => {
    const { app, item, doc, as } = await fixture();
    app.config.mentions.enabled = false;
    const r = await callTool(await as("ingest"), "notify", { entity: "item", entity_id: item.id, need: "act", ask: "确认回滚预案", did: "读了上线计划", title: "回滚预案要你确认", body: `计划里写了回滚预案 [上线计划](src:${doc.id}#L2-L2)`, source_refs: [`src:${doc.id}#L2-L2`] });
    expect(r.isError, r.text).toBe(false);
    const n = JSON.parse((await latest(app))!.context);
    expect(n.need).toBe("act");
    expect(n.urgency ?? "normal").toBe("normal");
    expect(await all(app.db, "select 1 from runs where kind = 'mention'")).toHaveLength(0);
  });
});

describe("卡片：结论、要你做、助手已经做了、具名引用、反馈", () => {
  it("decide 卡片有要你做和选项按钮，引用写成谁在哪说的，旧通知的数字引用和“原话：”换成名字", async () => {
    const { app, item, ref } = await fixture();
    const n = await notify(app, { userId: "owner", title: "周三上线要你点头", body: `小王在等你点头 [小王在项目群说的](${await ref("om_a")})。`, entity: "item", entityId: item.id, sourceRefs: [await ref("om_a")], need: "decide", ask: "周三上线要你点头", did: "核对了上线计划，回滚预案已备好", options: [{ label: "可以上", then: "回复小王周三可以上线" }, { label: "先不上" }] });
    const card = JSON.stringify(await itemNotificationCard(app, n));
    expect(card).toContain("要你定");
    expect(card).toContain("item:opt:0");
    expect(card).toContain("item:opt:1");
    expect(card).toContain("助手已经做了");
    expect(card).toContain("小王在项目群说的");
    expect(card).not.toMatch(/\[\(?1\)?\]/);
    expect(card).toContain('"name":"feedback"');
    expect(card).not.toContain("item:done:");
    // An older notice: numbered citation after 原话：, its long quote; named by who said it where.
    const old = `截止时间变了。\n原话：[1](${await ref("om_a")}) 「周三上线需要负责人点头，大家看一下有没有别的问题，没有就按这个走」`;
    const member = await createUser(app, { id: "notice-reader", name: "小林" });
    const recipient = { userId: member.id, sourceRefs: [await ref("om_a")] };
    const hidden = await namedCitations(app, recipient, old);
    expect(hidden).toContain("原文");
    expect(await namedCitations(app, recipient, old.replace(/「.*」/, "「内部消息」"))).not.toContain("内部消息");
    expect(hidden).not.toMatch(/项目 A 讨论群|src:|没有就按这个走/);
    const memberCard = JSON.stringify(await itemNotificationCard(app, { ...n, ...recipient, body: old }));
    expect(memberCard).not.toMatch(/项目 A 讨论群|oc_team|om_a|没有就按这个走/);
    const named = await namedCitations(app, { userId: "owner", sourceRefs: [await ref("om_a")] }, old);
    expect(named).not.toContain("原话");
    expect(named).not.toContain("[1]");
    expect(named).toContain("小王在「项目 A 讨论群」说的");
    expect(named).toContain(await ref("om_a"));
    expect(named).not.toContain("没有就按这个走");
  });

  it("点选项：助手接着做，结果回来作为这张卡片的结果；反馈记成结果，办完了关掉事项；旧按钮照常", async () => {
    const { app, item, ref } = await fixture();
    testLarkConfig(app).ownerOpenId = "ou_owner";
    const n = await notify(app, { userId: "owner", title: "周三上线要你点头", body: "小王在等", entity: "item", entityId: item.id, sourceRefs: [await ref("om_a")], need: "decide", ask: "周三上线要你点头", did: "核对了计划", options: [{ label: "可以上", then: "回复小王周三可以上线" }, { label: "先不上" }] });
    await recordInteraction(app, { messageId: "om_card", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: item.id, notificationId: n.id, userId: "owner" } });
    const press = (action: Record<string, unknown>) => handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_card" }, action } as never);
    const r = await press({ value: { action: "item:opt:0" } });
    expect(r.toast.type, r.toast.content).toBe("success");
    expect(JSON.stringify(r.card)).toContain("助手接着去做");
    const step = (await one<{ id: string; input: string }>(app.db, "select id, input from runs where kind = 'agent' order by rowid desc limit 1"))!;
    expect(JSON.parse(step.input).fromNotice).toMatchObject({ id: n.id, label: "可以上" });
    // It may answer in the chat the notice is about, only as a draft the owner confirms.
    const scope = JSON.parse(step.input).assistantScope;
    expect(scope.lark).toEqual({ chats: ["oc_team"], draft: true });
    expect(scope.denyTools).not.toContain("lark_send");
    expect(scope.denyTools).toContain("lark_invite");
    expect((await one<{ outcome: string }>(app.db, "select outcome from notifications where id = ?", n.id))!.outcome).toBe("acted");
    // Answered once: the card is done.
    expect((await press({ value: { action: "item:opt:1" } })).toast.type).not.toBe("success");
    // Its result is this card's result, told now.
    const next = JSON.parse(step.input).lineNext as string;
    await nextRunDone(app, next, step.id, "已回复小王：周三可以上线。");
    const done = JSON.parse((await latest(app))!.context);
    expect(done).toMatchObject({ need: "result", entityId: item.id, urgency: "normal" });

    // Feedback from the list.
    const m = await notify(app, { userId: "owner", title: "小王问了上线时间", body: "小王在问", entity: "item", entityId: item.id, need: "act", ask: "回复小王", did: "查了计划" });
    await recordInteraction(app, { messageId: "om_card2", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: item.id, notificationId: m.id, userId: "owner" } });
    const f = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_card2" }, action: { name: "submit", form_value: { feedback: "done" } } } as never);
    expect(f.toast.type, f.toast.content).toBe("success");
    expect((await getItem(app, item.id)).status).toBe("done");
    expect(await one<{ outcome: string; fb: string }>(app.db, "select outcome, json_extract(context, '$.feedback.choice') fb from notifications where id = ?", m.id)).toEqual({ outcome: "acted", fb: "done" });

    // The old 已处理 button still closes an item.
    const other = await upsertItem(app, undefined, { title: "另一件事" });
    await recordInteraction(app, { messageId: "om_old", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: other.id } });
    expect((await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_old" }, action: { value: { action: `item:done:${other.id}` } } } as never)).toast.type).toBe("success");
    expect((await getItem(app, other.id)).status).toBe("done");
  });

  it("结论不对：记成负面结果并写到事项时间线", async () => {
    const { app, item } = await fixture();
    testLarkConfig(app).ownerOpenId = "ou_owner";
    const n = await notify(app, { userId: "owner", title: "上线推迟到周五", body: "小王说推迟", entity: "item", entityId: item.id, need: "result", did: "查了群消息" });
    await recordInteraction(app, { messageId: "om_c", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: item.id, notificationId: n.id, userId: "owner" } });
    const r = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_c" }, action: { name: "submit", form_value: { feedback: "wrong" } } } as never);
    expect(r.toast.type, r.toast.content).toBe("success");
    expect((await one<{ outcome: string }>(app.db, "select outcome from notifications where id = ?", n.id))!.outcome).toBe("negative");
    expect((await itemEvents(app, item.id)).some((e) => e.actor === "user" && e.text.includes("结论不对"))).toBe(true);
    expect((await getItem(app, item.id)).status).toBe("open");
    void addItemEvent;
  });
});

describe("宿主自己发的事项通知", () => {
  it("截止时间改晚只记下；提前到一天以内才推，要你做", async () => {
    const { app, item, ref } = await fixture();
    const { decidedDeadline } = await import("../../../src/context/items/changes/change-deadline.ts");
    const change = async (id: string, due: string, summary: string) => {
      const at = new Date().toISOString();
      await run(app.db, `insert into item_changes(id,item_id,at,type,summary,refs,run_id,status,updated_at,due,origin) values(?,?,?,'deadline',?,?,'r_follow','noted',?,?,'follow')`, id, item.id, at, summary, JSON.stringify([await ref("om_a")]), at, due);
      return (await one<{ id: string; item_id: string; due: string | null; summary: string; refs: string; ask_id: string | null }>(app.db, "select id,item_id,due,summary,refs,ask_id from item_changes where id=?", id))!;
    };
    const far = new Date(Date.now() + 10 * 86400_000).toISOString().slice(0, 10);
    await upsertItem(app, item.id, { dueAt: new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10) });
    expect(await decidedDeadline(app, await change("ic_1", far, "小王说推迟一周"))).toBe(true);
    let n = JSON.parse((await latest(app))!.context);
    expect(n.urgency).toBe("silent");
    expect((await one<{ body: string }>(app.db, "select body from notifications order by rowid desc limit 1"))!.body).not.toContain("原话");
    const soon = new Date(Date.now() + 6 * 3600_000).toISOString();
    expect(await decidedDeadline(app, await change("ic_2", soon, "小王说提前到今天"))).toBe(true);
    n = JSON.parse((await latest(app))!.context);
    expect(n).toMatchObject({ need: "act", urgency: "normal" });
    expect(n.ask).toContain("提前");
  });
});
