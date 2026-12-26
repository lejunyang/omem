import { afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { getSource, readSource, sourceText } from "../../../../src/context/sources/store.ts";
import { persistChatMessages, sourceMessages, type LarkMessage } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { CHAT_ROLL, rollChatSource } from "../../../../src/adapters/channels/lark/messages/lark-chat-roll.ts";
import { catalog } from "../../../../src/context/sources/catalog.ts";
import type { App } from "../../../../src/core/app.ts";
import { OWNER } from "../../../../src/core/users.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { ownerAlreadyHandled, ownerFollowUp } from "../../../../src/kernel/asks/notify-gate.ts";
import { readChatHistory } from "../../../../src/adapters/channels/lark/bot/lark-bot-history.ts";

const NOV = Date.UTC(2026, 10, 10, 2);
const DEC = Date.UTC(2026, 11, 2, 2);
const msg = (id: string, at: number, text = id): LarkMessage => ({ message_id: id, chat_id: "oc_roll", msg_type: "text", content: text, create_time: String(at), sender: { id: "ou_a", name: "小王" } });
const save = (app: App, messages: LarkMessage[], extra: Partial<Parameters<typeof persistChatMessages>[1]> = {}) =>
  persistChatMessages(app, { chatId: "oc_roll", spaceId: "personal", name: "滚动群", messages, ...extra });
const lineOf = (app: App, id: string) => one<{ source_id: string; line: number }>(app.db, "select source_id, line from lark_messages where message_id = ?", id);

describe("a busy chat's live source at a new month", () => {
  const limit = CHAT_ROLL.lines;
  afterEach(() => { CHAT_ROLL.lines = limit; });

  it("is put aside whole: ids, lines and citations stay, new messages start a new live source", async () => {
    CHAT_ROLL.lines = 5;
    const app = await testApp();
    const nov = Array.from({ length: 6 }, (_, i) => msg(`om_n${i}`, NOV + i * 1000));
    const first = await save(app, nov);
    const live = first.id!;
    const text = await sourceText(app, live);
    await run(app.db, "update sources set attention = 'focus', attention_by = 'owner', visibility = 'restricted' where id = ?", live);
    await run(app.db, "insert into source_viewers(source_id, user_id, evidence, at) values(?, 'u_member', 'granted', '2026-11-11')", live);
    const cited = (await readSource(app, live, 3, 4)).text;

    const r = await save(app, [msg("om_d0", DEC)]);
    expect(r.id).not.toBe(live);
    const old = await getSource(app, live);
    expect(old.uri).toBe("lark:oc_roll@2026-11");
    expect(old.meta).toMatchObject({ month: "2026-11", history: true, chatId: "oc_roll" });
    expect(await sourceText(app, live)).toBe(text);
    expect((await readSource(app, live, 3, 4)).text).toBe(cited);
    for (const [i, m] of nov.entries()) expect(await lineOf(app, m.message_id)).toEqual({ source_id: live, line: i + 1 });
    expect((await sourceMessages(app, live)).messages.map((m) => m.id)).toEqual(nov.map((m) => m.message_id));
    expect((await one<{ origin_key: string }>(app.db, "select origin_key from sources where id = ?", live))?.origin_key).toBe("lark:chat:oc_roll@2026-11");

    const fresh = await getSource(app, r.id!);
    expect(fresh.uri).toBe("lark:oc_roll");
    expect(fresh.meta).toMatchObject({ chatId: "oc_roll", appendedFrom: 1, lastMonth: "2026-12" });
    expect(fresh.meta.month).toBeUndefined();
    expect(fresh.capturedAt).toBe(old.capturedAt);
    expect(fresh).toMatchObject({ attention: "focus", attentionBy: "owner", visibility: "restricted" });
    expect(await all(app.db, "select user_id from source_viewers where source_id = ?", r.id!)).toEqual([{ user_id: "u_member" }]);
    expect(await one(app.db, "select mode from source_routes where source_id = ?", r.id!)).toEqual(await one(app.db, "select mode from source_routes where source_id = ?", live));
    expect((await sourceText(app, r.id!)).split("\n")).toHaveLength(1);
    expect(await lineOf(app, "om_d0")).toEqual({ source_id: r.id, line: 1 });

    // An edit of a November message goes back to its line in the source put aside.
    await save(app, [msg("om_n2", NOV + 2000, "改过的内容")]);
    expect((await sourceText(app, live)).split("\n")[2]).toContain("改过的内容");
    expect((await sourceText(app, live)).split("\n")).toHaveLength(6);
    expect((await sourceText(app, r.id!)).split("\n")).toHaveLength(1);
    // New messages keep appending to the new live source.
    await save(app, [msg("om_d1", DEC + 1000)]);
    expect(await lineOf(app, "om_d1")).toEqual({ source_id: r.id, line: 2 });
    expect((await getSource(app, r.id!)).meta.appendedFrom).toBe(1);

    // The catalog shows the month under the chat, the live source as the latest.
    const titles = [...(await catalog(app, "personal")).nodes.values()].filter((n) => n.sourceId === live || n.sourceId === r.id).map((n) => n.title).sort();
    expect(titles).toEqual(["2026-11", "最近"]);
  });

  it("sends a batch's earlier month to the old source and takes the next free history address", async () => {
    CHAT_ROLL.lines = 5;
    const app = await testApp();
    // A backfill already made November's history source.
    await save(app, [msg("om_back", NOV - 86400_000)], { archive: "2026-11" });
    const live = (await save(app, Array.from({ length: 6 }, (_, i) => msg(`om_n${i}`, NOV + i * 1000)))).id!;
    const r = await save(app, [msg("om_late", NOV + 60_000), msg("om_d0", DEC)]);
    expect((await getSource(app, live)).uri).toBe("lark:oc_roll@2026-11~2");
    expect(await lineOf(app, "om_late")).toEqual({ source_id: live, line: 7 });
    expect(await lineOf(app, "om_d0")).toEqual({ source_id: r.id, line: 1 });
    // Both got new lines for 整理 to read.
    expect(r.written).toEqual([live, r.id]);
    expect((await one<{ origin_key: string }>(app.db, "select origin_key from sources where id = ?", live))?.origin_key).toBe("lark:chat:oc_roll@2026-11~2");
    const titles = [...(await catalog(app, "personal")).nodes.values()].filter((n) => n.sourceId && n.kind === "source").map((n) => n.title);
    expect(titles).toEqual(expect.arrayContaining(["2026-11", "2026-11（2）", "最近"]));
  });

  it("leaves short chats as they are", async () => {
    const app = await testApp();
    const live = (await save(app, Array.from({ length: 6 }, (_, i) => msg(`om_n${i}`, NOV + i * 1000)))).id!;
    expect((await save(app, [msg("om_d0", DEC)])).id).toBe(live);
    expect((await getSource(app, live)).uri).toBe("lark:oc_roll");
    expect(await lineOf(app, "om_d0")).toEqual({ source_id: live, line: 7 });
  });

  it("keeps the month range and lines of a chat spanning several months", async () => {
    const app = await testApp();
    const chat = async (id: string, at: number[]) => (await persistChatMessages(app, { chatId: id, spaceId: "personal", name: id, messages: at.map((t, i) => ({ ...msg(`om_${id}_${i}`, t), chat_id: id })) })).id!;
    const quiet = await chat("oc_quiet", Array.from({ length: 6 }, (_, i) => NOV + i));
    const spanning = await chat("oc_span", [...Array.from({ length: 5 }, (_, i) => NOV + i), ...Array.from({ length: 5 }, (_, i) => DEC + i)]);
    await rollChatSource(app, quiet);
    await rollChatSource(app, spanning);
    expect((await getSource(app, spanning)).uri).toBe("lark:oc_span@2026-12");
    expect((await getSource(app, spanning)).meta).toMatchObject({ month: "2026-12", fromMonth: "2026-11" });
    expect((await getSource(app, quiet)).uri).toBe("lark:oc_quiet@2026-11");
    // The next December message starts the new live source; the one put aside keeps its lines.
    const next = await persistChatMessages(app, { chatId: "oc_span", spaceId: "personal", name: "oc_span", messages: [{ ...msg("om_next", DEC + 99), chat_id: "oc_span" }] });
    expect(next.id).not.toBe(spanning);
    expect((await sourceText(app, spanning)).split("\n")).toHaveLength(10);
    const titles = [...(await catalog(app, "personal")).nodes.values()].filter((n) => n.sourceId === spanning).map((n) => n.title);
    expect(titles).toEqual(["2026-11 至 2026-12"]);
  });
});

describe("readers of a chat after it was put aside", () => {
  const limit = CHAT_ROLL.lines;
  afterEach(() => { CHAT_ROLL.lines = limit; });
  const ME = "ou_me";
  const mine = (id: string, at: number): LarkMessage => ({ ...msg(id, at), sender: { id: ME, name: "我" } });
  const LATE_NOV = Date.UTC(2026, 10, 30, 15);
  /** Five November lines with the question last (L5); the owner answers on December 1st, which rolls it. */
  const rolled = async (app: App) => {
    const nov = [...Array.from({ length: 4 }, (_, i) => msg(`om_n${i}`, NOV + i * 1000)), msg("om_ask", LATE_NOV)];
    const old = (await save(app, nov, { owner: ME })).id!;
    const live = (await save(app, [mine("om_d0", Date.UTC(2026, 11, 1, 1))], { owner: ME })).id!;
    expect(live).not.toBe(old);
    return { old, live };
  };

  it("items that had the chat's source get the new live source as well", async () => {
    CHAT_ROLL.lines = 5;
    const app = await testApp();
    const old = (await save(app, Array.from({ length: 6 }, (_, i) => msg(`om_n${i}`, NOV + i * 1000)))).id!;
    const item = await upsertItem(app, undefined, { spaceId: "personal", title: "退款对账", userId: OWNER }, "user");
    await run(app.db, "insert into item_materials(item_id, kind, ref, label, meta, added_by, created_at) values(?, 'source', ?, '滚动群', '{}', 'user', '2026-11-11')", item.id, old);
    const live = (await save(app, [msg("om_d0", DEC)])).id!;
    expect((await all<{ ref: string }>(app.db, "select ref from item_materials where item_id = ? and kind = 'source' order by id", item.id)).map((r) => r.ref)).toEqual([old, live]);
  });

  it("an owner's reply after the roll counts for a question in the source put aside", async () => {
    CHAT_ROLL.lines = 5;
    const app = await testApp();
    const { old, live } = await rolled(app);
    const signals = { read: false, reacted: false };
    // The question cited from the source put aside (`lark:oc_roll@2026-11`), the answer in the live one.
    expect(await ownerAlreadyHandled(app, { sourceRefs: [`src:${old}#L5`] }, signals)).toBe(true);
    const follow = await ownerFollowUp(app, [`src:${old}#L5`], undefined, "owner");
    expect(follow.lines.map((l) => l.ref)).toEqual([`src:${live}#L1`]);
    // A December message nobody answered.
    await save(app, [msg("om_d1", DEC + 60_000)], { owner: ME });
    expect(await ownerAlreadyHandled(app, { sourceRefs: [`src:${live}#L2`] }, signals)).toBe(false);
  });

  it("reading older history gives each line where it is", async () => {
    CHAT_ROLL.lines = 5;
    const app = await testApp();
    const { old, live } = await rolled(app);
    const api = (id: string, at: number) => ({ message_id: id, chat_id: "oc_roll", msg_type: "text", create_time: String(at), sender: { id: "ou_a", sender_type: "user" }, body: { content: JSON.stringify({ text: id }) } });
    const client = { im: { message: { list: async () => ({ code: 0, data: { items: [api("om_d0", DEC), api("om_n1", NOV + 1000)], has_more: false } }) } } };
    const page = await readChatHistory(app, client, { chatId: "oc_roll", chatName: "滚动群" });
    expect(page.sourceId).toBe(live);
    expect(page.lines.map((l) => [l.line, l.in ?? null])).toEqual([[2, old], [1, null]]);
    expect(page.lines[0].text).toContain("om_n1");
  });

  it("新版卡片接口读不出正文：写明群里显示正常，以前按原样记下的那行也改过来，不算新消息", async () => {
    const app = await testApp();
    const raw = JSON.stringify({ title: null, elements: [[{ tag: "img", image_key: "img_1" }, { tag: "text", text: "请升级至最新版本客户端，以查看内容" }]] });
    const card = { message_id: "om_card", chat_id: "oc_roll", msg_type: "interactive", create_time: String(DEC), sender: { id: "cli_demo", sender_type: "app" }, body: { content: raw } };
    await save(app, [{ ...msg("om_card", DEC), content: "占位" }]);
    await run(app.db, "update sources set text = replace(text, '占位', ?)", raw);
    const client = { im: { message: { list: async () => ({ code: 0, data: { items: [card], has_more: false } }) } } };
    const page = await readChatHistory(app, client, { chatId: "oc_roll", chatName: "滚动群" });
    expect(page.lines).toHaveLength(1);
    expect(page.lines[0]).toMatchObject({ line: 1, text: expect.stringContaining("[卡片]（接口读不出新版卡片的正文，群里显示正常）") });
    expect(page.lines[0].text).not.toContain("请升级");
  });
});
