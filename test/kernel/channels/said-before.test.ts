import { seqEach } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { run } from "../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { saidBefore } from "../../../src/kernel/channels/said-before.ts";
import { plainWords, saysNothing } from "../../../src/kernel/channels/words.ts";
import { testApp } from "../../helpers.ts";

let app: App;
afterEach(() => app?.db.close());

describe("messages that say something", () => {
  it.each(["", "看一下", "@小助手 看一下问题", "麻烦帮忙查一下，谢谢", "帮我查查这是怎么回事", "看下群里问题", "这个现在什么情况", "收到", "好的好的", "OK", "+1", "？？", "[表情]", "/duty", "有人看吗"])("tells “%s” from a question", (text) => {
    expect(saysNothing(text)).toBe(true);
  });
  it.each(["网关证书今晚过期", "下单失败", "看一下退款", "为什么连不上网关", "查一下订单 1234567", "来源不对", "处理工单", "12345", "/solve 网关连不上"])("keeps “%s”", (text) => {
    expect(saysNothing(text)).toBe(false);
  });
  it("reads them without names called, addresses, pictures and ids", () => {
    expect(plainWords("@小王 网关 <at id=ou_abcdef>小林</at> 过期 https://example.com/a ![图](x.png) [手册](src:abc#L1-L4)（见 mem:m1）(om_abc123)")).toBe("网关 过期 [手册]（见 ）");
  });
});

describe("what was said before a message", () => {
  type Line = { id: string; text: string; topic?: string; kind?: string; type?: string; source?: string };
  const chat = async (lines: Line[]) => {
    app = await testApp();
    await seqEach(lines, (l, i) => run(app.db, "insert into lark_messages(message_id, chat_id, thread_id, sender_name, sender_kind, msg_type, content, create_ms, source_id) values(?,'oc_team',?,'小王',?,?,?,?,?)",
      l.id, l.topic ?? null, l.kind ?? "user", l.type ?? "text", l.text, i + 1, l.source ?? null));
    return (id: string, reader = "owner") => saidBefore(app, id, reader);
  };

  it("is the topic's own talk: what it began with, and the latest that say something", async () => {
    const before = await chat([
      { id: "om_other", text: "别的事：域名还没续费", topic: "omt_2" }, { id: "om_first", text: "@小助手 网关今天一直连不上", topic: "omt_1" },
      { id: "om_ack", text: "收到", topic: "omt_1" }, { id: "om_face", text: "[赞]", topic: "omt_1", type: "sticker" }, { id: "om_join", text: "小林加入了群聊", topic: "omt_1", kind: "system" },
      { id: "om_more", text: "报的是证书过期", topic: "omt_1" }, { id: "om_chat", text: "中午吃什么好" }, { id: "om_ask", text: "@小助手 看一下问题", topic: "omt_1" }, { id: "om_after", text: "后来又好了一阵", topic: "omt_1" },
    ]);
    expect(await before("om_ask")).toEqual({ chatId: "oc_team", began: "网关今天一直连不上", lately: ["报的是证书过期"] });
    // The message that began it has nothing before it.
    expect(await before("om_first")).toEqual({ chatId: "oc_team", began: "", lately: [] });
    expect(await before("om_unknown")).toBeNull();
  });

  it("is the chat's last lines outside a topic, no more than fit", async () => {
    const before = await chat([...Array.from({ length: 6 }, (_, i) => ({ id: `om_${i}`, text: `第 ${i} 条：${"网关".repeat(100)}` })), { id: "om_ask", text: "看一下" }]);
    const said = (await before("om_ask"))!;
    expect(said.began).toBe("");
    expect(said.lately.map((l) => l.slice(0, 3))).toEqual(["第 4", "第 5"]);
  });

  it("starts where the reader's own history in the chat does", async () => {
    const before = await chat([
      { id: "om_first", text: "网关今天一直连不上", topic: "omt_1" }, { id: "om_more", text: "报的是证书过期", topic: "omt_1" },
      { id: "om_new", text: "换了证书还是连不上", topic: "omt_1" }, { id: "om_ask", text: "看一下", topic: "omt_1" },
    ]);
    await createUser(app, { id: "lin", name: "小林" });
    await linkIdentity(app, "lin", "lark", "ou_lin", { kind: "alias", appId: "cli_test" });
    await run(app.db, "insert into lark_chat_members(chat_id, user_id, since_ms, listed_at) values('oc_team','lin',3,'2026-12-01')");
    // The topic began before they came: what it began with is not theirs to read, and nothing later stands in for it.
    expect(await before("om_ask", "lin")).toEqual({ chatId: "oc_team", began: "", lately: ["换了证书还是连不上"] });
    expect(await before("om_ask")).toEqual({ chatId: "oc_team", began: "网关今天一直连不上", lately: ["报的是证书过期", "换了证书还是连不上"] });
  });

  it("leaves out what is no longer kept", async () => {
    app = await testApp();
    const { id } = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_team", title: "群", text: "网关今天一直连不上" });
    const add = (messageId: string, text: string, ms: number, source: string | null) => run(app.db, "insert into lark_messages(message_id, chat_id, content, create_ms, source_id) values(?,'oc_team',?,?,?)", messageId, text, ms, source);
    await add("om_kept", "网关今天一直连不上", 1, id);
    await add("om_ask", "看一下", 2, null);
    expect((await saidBefore(app, "om_ask", "owner"))!.lately).toEqual(["网关今天一直连不上"]);
    await run(app.db, "update sources set deleted_at = '2026-12-01T00:00:00.000Z' where id = ?", id);
    expect((await saidBefore(app, "om_ask", "owner"))!.lately).toEqual([]);
  });
});
