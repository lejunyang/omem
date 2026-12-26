import { describe, expect, it } from "vitest";
import { addIgnoreRule, listIgnoreRules, recordIgnoreHit } from "../../../../src/kernel/asks/notify-lessons.ts";
import { testApp } from "../../../helpers.ts";

describe("notify ignore rules", () => {
  it("stores, counts hits and removes a learned rule", async () => {
    const app = await testApp();
    const r = await addIgnoreRule(app, "owner", "群里某人请求拉群/入群的打招呼消息，本人处理后不要再推送", "小王请求加入…");
    expect((await listIgnoreRules(app, "owner")).map((x) => x.id)).toContain(r.id);
    // Same rule text is not duplicated.
    expect((await addIgnoreRule(app, "owner", r.rule, "另一条")).id).toBe(r.id);
    await recordIgnoreHit(app, "owner", r.id);
    expect((await listIgnoreRules(app, "owner"))[0].hits).toBe(1);
  });
});

import { ownerAlreadyHandled } from "../../../../src/kernel/asks/notify-gate.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";

describe("notify gate: owner already handled", () => {
  const line = (ms: number, who: string, text: string, id: string) => `[${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}] ${who}: ${text} (${id})`;
  it("a later owner line in the chat suppresses; the times are UTC like the capture writes them", async () => {
    const app = await testApp();
    // Read state: om_r1 is read, the others unknown; no reactions.
    setLarkCliForTests(async (args) =>
      args.includes("+messages-read-status") ? { data: { items: [{ message_id: "om_r1", is_read: true }, { message_id: "om_b1" }] } } : { data: { items: [] } },
    );
    const t = Date.now() - 20 * 60_000;
    const src = await upsertSource(app, {
      spaceId: "personal",
      kind: "chat",
      uri: "lark:oc_test1",
      title: "项目 A 群",
      text: [line(t, "小王", "@本人 帮忙看下报销单", "om_a1"), line(t + 5 * 60_000, "本人（本人）", "好的，我看下", "om_a2")].join("\n"),
    });
    expect(await ownerAlreadyHandled(app, { sourceRefs: [`src:${src.id}#L1`] })).toBe(true);
    // Only the trigger, no owner reply: not handled (read state is unknown without lark-cli).
    const quiet = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_test2", title: "项目 B 群", text: line(t, "小王", "@本人 在吗", "om_b1") });
    expect(await ownerAlreadyHandled(app, { sourceRefs: [`src:${quiet.id}#L1`] })).toBe(false);
    // Known read suppresses; unknown (no is_read) above did not.
    const read = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_test3", title: "项目 C 群", text: line(t, "小王", "@本人 周报发了", "om_r1") });
    expect(await ownerAlreadyHandled(app, { sourceRefs: [`src:${read.id}#L1`] })).toBe(true);
    // 有人找你 can count only some signals (mentions.skipWhen): read but not answered still counts as open.
    expect(await ownerAlreadyHandled(app, { sourceRefs: [`src:${read.id}#L1`] }, { read: false })).toBe(false);
    expect(await ownerAlreadyHandled(app, { sourceRefs: [`src:${src.id}#L1`] }, { replied: false })).toBe(false);
    expect(await ownerAlreadyHandled(app, { sourceRefs: [`src:${src.id}#L1`] }, { read: false, reacted: false })).toBe(true);
    // Answered within the same minute (the capture keeps only minutes): the order of the lines tells.
    const minute = Math.floor(t / 60_000) * 60_000;
    const same = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_test4", title: "私聊", text: [line(minute, "小王", "你在工位么", "om_d1"), line(minute, "本人（本人）", "在的", "om_d2")].join("\n") });
    expect(await ownerAlreadyHandled(app, { sourceRefs: [`src:${same.id}#L1`] }, { read: false, reacted: false })).toBe(true);
    // The owner speaking first in that minute, then being asked: still open.
    const before = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_test5", title: "私聊 2", text: [line(minute, "本人（本人）", "我先下线了", "om_e1"), line(minute, "小王", "还有个问题", "om_e2")].join("\n") });
    expect(await ownerAlreadyHandled(app, { sourceRefs: [`src:${before.id}#L2`] }, { read: false, reacted: false })).toBe(false);
    setLarkCliForTests(null);
    app.db.close();
  });
});
