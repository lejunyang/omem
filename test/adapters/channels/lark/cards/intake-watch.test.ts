import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setup } from "./intake-meetings-fixture.ts";
import { renderIntakeCard } from "../../../../../src/adapters/channels/lark/cards/renderers/intake-meetings.ts";
import { askBrief, draftWatchReply, maybeAskPromotion, watchPromotionQuestion } from "../../../../../src/loops/intake/watch-trial.ts";
import { getContext, saveContext } from "../../../../../src/loops/intake/listen.ts";
import { addAskSink, answerAsk, getAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { postIntakeQuestion } from "../../../../../src/loops/intake/listen-meetings.ts";
import { pendingView } from "../../../../../src/context/items/pending.ts";
import { answeredMeanwhile } from "../../../../../src/loops/intake/listen-first-look.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { decisionMakers } from "../../../../../src/kernel/identity/decisions.ts";
import { intakeCards } from "../../../../../src/loops/intake/listen-meetings.ts";
import { askCard, larkAskParts } from "../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { getInteraction } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import * as guest from "../../../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { setDisabledModules } from "../../../../../src/kernel/modules/switch.ts";
import type { FirstLookInput } from "../../../../../src/kernel/agent/first-look/first-look.ts";

const fixtures = JSON.parse(readFileSync(new URL("./intake-meetings-fixtures.json", import.meta.url), "utf8")) as { purpose: string; data: Record<string, unknown>; expected: Record<string, unknown> }[];
const deliveries: (() => void)[] = [];
afterEach(() => {
  for (const stop of deliveries.splice(0)) stop();
  vi.restoreAllMocks();
});
const input = (contextId: string) => ({ contextId, chatId: "oc_a", runId: null, target: { chatId: "oc_a", replyTo: "question", inThread: true }, content: { text: "定在周一。" } });

describe("试运行提问", () => {
  fixtures.filter(f => f.purpose.startsWith("watch-")).forEach((f, i) => it(`旧卡 JSON 对照 ${i + 1}：${f.purpose}`, () => {
    expect(renderIntakeCard(f.purpose, f.data)).toEqual(f.expected);
  }));
  it("说明表单保留编辑和清空；成员只在自己的私聊收到，其他用户不能回答", async () => {
    const t = await setup();
    const c = await saveContext(t.app, { userId: "member", kind: "place", name: "成员关注", chats: ["oc_a"], brief: t.c.brief });
    await askBrief(t.app, c.id, true);
    expect(t.requests.find(r => r.op === "create").data.receive_id).toBe("ou_member");
    expect(t.requests.some(r => r.url === "/open-apis/ephemeral/v1/send")).toBe(false);
    const id = JSON.parse((await t.inter("watch-brief")).payload).askId;
    expect((await getAsk(t.app, id)).answerers).toEqual(["member"]);
    await expect(answerAsk(t.app, id, { choice: 1, by: "owner" })).rejects.toMatchObject({ status: 403 });
    expect((await t.click("watch-brief", "stop", "ou_owner")).toast.content).toContain("只有");
    const result = await t.click("watch-brief", "", "ou_member", { handle: "问题排查", skip: "", valid: "查到依据再答" });
    expect(JSON.stringify(result)).toContain("按这个关注");
    expect((await getContext(t.app, c.id))!.brief).toMatchObject({ handle: ["问题排查"], skip: [], valid: "查到依据再答" });
    expect(await listAsks(t.app, { userId: "member" })).toEqual([]);
  });
  it("新草稿计入待确认和群内已有草稿；发送只做一次且保留话题回复", async () => {
    const t = await setup();
    const since = new Date().toISOString();
    await draftWatchReply(t.app, input(t.c.id));
    const id = JSON.parse((await t.inter("watch-draft")).payload).askId;
    expect((await pendingView(t.app, "owner")).drafts).toBe(1);
    const look: FirstLookInput = { source: "listen", userId: "owner", chat: { id: "oc_a", name: "项目 A 群", kind: "group" }, messages: [], brief: "", probes: [], to: "dm", direct: false, listen: { contextId: t.c.id, conversationId: t.c.conversationId!, name: t.c.name } };
    expect(await answeredMeanwhile(t.app, look, [], since)).toBe("这个群还有一条等本人确认的草稿");
    await expect(answerAsk(t.app, id, { choice: 0, by: "other" })).rejects.toMatchObject({ status: 403 });
    const results = await Promise.all([t.click("watch-draft", "send", "ou_owner", { reply: "改到周二。" }), t.click("watch-draft", "send", "ou_owner", { reply: "改到周二。" })]);
    expect(JSON.stringify(results)).toContain("已发送");
    const posts = t.requests.filter(r => r.op === "reply");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ path: { message_id: "question" }, data: { reply_in_thread: true } });
    expect(posts[0].data.content).toContain("改到周二。");
    expect(await one(t.app.db, "select decision from reply_samples where context_id=?", t.c.id)).toMatchObject({ decision: "edited" });
    expect((await pendingView(t.app, "owner")).drafts).toBe(0);
  });
  it("成员的新草稿只交给成员，本人不能代答，也不计入本人的待确认草稿", async () => {
    const t = await setup();
    const c = await saveContext(t.app, { userId: "member", kind: "place", name: "成员关注", chats: ["oc_a"], brief: t.c.brief });
    await draftWatchReply(t.app, input(c.id));
    const inter = await t.inter("watch-draft");
    const id = JSON.parse(inter.payload).askId;
    expect((await getAsk(t.app, id)).answerers).toEqual(["member"]);
    expect(await one(t.app.db, "select allowed,chat_id from card_interactions where id=?", inter.id)).toEqual({ allowed: JSON.stringify(["ou_member"]), chat_id: null });
    expect(t.requests.find(r => r.op === "create").data.receive_id).toBe("ou_member");
    expect(t.requests.some(r => r.url === "/open-apis/ephemeral/v1/send")).toBe(false);
    expect((await getAsk(t.app, id)).status).toBe("pending");
    expect((await pendingView(t.app, "member")).drafts).toBe(0);
    expect((await pendingView(t.app, "owner")).drafts).toBe(0);
    await expect(answerAsk(t.app, id, { choice: 0, by: "owner" })).rejects.toMatchObject({ status: 403 });
    expect((await t.click("watch-draft", "send", "ou_owner")).toast.type).toBe("error");
    expect((await t.click("watch-draft", "send", "ou_member")).toast.type).toBe("success");
    expect((await t.click("watch-draft", "send", "ou_member")).toast.content).toBe("已经处理过了");
    expect(t.requests.filter(r => r.op === "reply")).toHaveLength(1);
    expect((await pendingView(t.app, "member")).drafts).toBe(0);
  });
  it("清空草稿不发送，五种不发原因都记录且只记录一次", async () => {
    const t = await setup();
    await draftWatchReply(t.app, input(t.c.id));
    expect(JSON.stringify(await t.click("watch-draft", "send", "ou_owner", { reply: "" }))).toContain("没有发");
    for (const reason of ["not-ours", "owner-decides", "wrong", "useless", "self"]) {
      await draftWatchReply(t.app, input(t.c.id));
      await t.click("watch-draft", `drop:${reason}`);
      await t.click("watch-draft", `drop:${reason}`);
    }
    expect(t.requests.filter(r => r.op === "reply")).toHaveLength(0);
    expect((await all<{ reason: string | null }>(t.app.db, "select reason from reply_samples where context_id=? order by rowid", t.c.id)).map(r => r.reason)).toEqual([null, "not-ours", "owner-decides", "wrong", "useless", "self"]);
  });
  it("升档只允许本人答，自动回复与保留草稿的设置和审计只写一次", async () => {
    const t = await setup();
    await postIntakeQuestion(t.app, watchPromotionQuestion(t.c), "oc_a");
    await Promise.all([t.click("watch-promote", "auto"), t.click("watch-promote", "auto")]);
    expect((await getContext(t.app, t.c.id))!.knobs.reply).toBe("auto");
    expect(await all(t.app.db, "select id from audit_events where action='lark.watch.reply' and target=?", t.c.id)).toHaveLength(1);
    await postIntakeQuestion(t.app, watchPromotionQuestion((await getContext(t.app, t.c.id))!), "oc_a");
    await t.click("watch-promote", "draft");
    expect((await getContext(t.app, t.c.id))!.knobs.reply).toBe("draft");
  });
  it("同一张编辑草稿失败后卡面保持打开，再点成功只发一次且计数清零", async () => {
    const t = await setup();
    vi.spyOn(guest, "ownerInChat").mockResolvedValue(false);
    const delivery = larkAskParts(t.app, () => "ou_owner");
    deliveries.push(addAskSink(delivery.asks), delivery.unregister);
    await draftWatchReply(t.app, input(t.c.id));
    const inter = await t.inter("watch-draft");
    const id = JSON.parse(inter.payload).askId;
    const face = await askCard(t.app, await getAsk(t.app, id));
    const closed = vi.fn();
    t.app.events.on("outlet-close", closed);
    const send = vi.spyOn(intakeCards()!, "deliver").mockRejectedValueOnce(new Error("发送失败"));
    const form = { reply: "改到周二。" };
    expect((await t.click("watch-draft", "send", "ou_owner", form)).toast.type).toBe("error");
    expect(await getInteraction(t.app, inter.id)).toMatchObject({ id: inter.id, messageId: inter.message_id, status: "open" });
    expect(await getAsk(t.app, id)).toMatchObject({ status: "pending", answer: null, choice: null, value: null, result: null, answeredAt: null, consumed: false });
    expect(await askCard(t.app, await getAsk(t.app, id))).toEqual(face);
    expect(closed).not.toHaveBeenCalled();
    expect(t.requests.filter(r => r.op === "patch")).toHaveLength(0);
    expect((await pendingView(t.app, "owner")).drafts).toBe(1);
    expect(await one(t.app.db, "select decision,reply_id from reply_samples where context_id=?", t.c.id)).toEqual({ decision: null, reply_id: null });
    const success = await t.click("watch-draft", "send", "ou_owner", form);
    expect(success.toast.type).toBe("success");
    expect(JSON.stringify(success.card)).toContain("已发送");
    expect(await getInteraction(t.app, inter.id)).toMatchObject({ id: inter.id, messageId: inter.message_id, status: "done" });
    expect(await getAsk(t.app, id)).toMatchObject({ status: "answered", value: form, consumed: true });
    expect(closed).toHaveBeenCalledTimes(1);
    expect((await pendingView(t.app, "owner")).drafts).toBe(0);
    expect((await t.click("watch-draft", "send", "ou_owner", form)).toast.content).toBe("已经处理过了");
    expect(send).toHaveBeenCalledTimes(2);
    expect(t.requests.filter(r => r.op === "reply")).toHaveLength(1);
    expect(await one(t.app.db, "select decision,final from reply_samples where context_id=?", t.c.id)).toEqual({ decision: "edited", final: "改到周二。" });
  });
  it.each(["watch-brief", "watch-draft"] as const)("observer 私聊收到自己的 %s 卡，只有本人可以处理", async purpose => {
    const t = await setup();
    await run(t.app.db, "update users set role='observer' where id='member'");
    const c = await saveContext(t.app, { userId: "member", kind: "place", name: "成员关注", chats: ["oc_a"], brief: t.c.brief });
    expect(await decisionMakers(t.app, { action: "resource.decide", ownerId: "member" })).toEqual([]);
    if (purpose === "watch-brief") await askBrief(t.app, c.id, true);
    else await draftWatchReply(t.app, input(c.id));
    const row = (await one<{ id: string }>(t.app.db, "select id from card_interactions where purpose=? order by rowid desc limit 1", purpose))!;
    const inter = (await getInteraction(t.app, row.id))!;
    expect(inter).toMatchObject({ purpose, allowed: ["ou_member"], chatId: null, status: "open" });
    expect(inter.payload.askId).toBeUndefined();
    expect(t.requests.find(r => r.op === "create").data.receive_id).toBe("ou_member");
    expect(t.requests.some(r => r.url === "/open-apis/ephemeral/v1/send")).toBe(false);
    expect(await all(t.app.db, "select id from asks")).toHaveLength(0);
    const click = (operator: string) => handleCardAction(t.app, { operator: { open_id: operator }, context: { open_message_id: inter.messageId }, action: purpose === "watch-brief"
      ? { name: "submit", form_value: { handle: "问题排查", skip: "", valid: "有依据" }, value: { action: "confirm" } }
      : { value: { action: "send" } } });
    expect((await click("ou_owner")).toast.type).toBe("error");
    expect((await getInteraction(t.app, row.id))!.status).toBe("open");
    expect((await click("ou_member")).toast.type).toBe("success");
    expect((await click("ou_member")).toast.content).toBe("已经处理过了");
    if (purpose === "watch-brief") expect((await getContext(t.app, c.id))!.brief).toMatchObject({ handle: ["问题排查"], skip: [], valid: "有依据" });
    else expect(t.requests.filter(r => r.op === "reply")).toHaveLength(1);
    expect(await decisionMakers(t.app, { action: "resource.decide", ownerId: "member" })).toEqual([]);
  });
  it("飞书关掉时说明、草稿和升档都不发，不留下待答草稿", async () => {
    const t = await setup();
    setDisabledModules(["lark"]);
    expect(await askBrief(t.app, t.c.id, false)).toBeNull();
    expect(await draftWatchReply(t.app, input(t.c.id))).toBeNull();
    expect(await maybeAskPromotion(t.app, t.c.id)).toBe(false);
    expect(t.requests).toEqual([]);
    expect(await all(t.app.db, "select id from asks")).toHaveLength(0);
    expect((await pendingView(t.app, "owner")).drafts).toBe(0);
  });
});
