import { afterEach, describe, expect, it, vi } from "vitest";
import { setup } from "../cards/intake-meetings-fixture.ts";
import { startLark } from "../../../../../src/adapters/channels/lark/module/bind.ts";
import * as bot from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import * as meetings from "../../../../../src/adapters/channels/lark/lark-meetings.ts";
import { getInteraction, recordInteraction, type Interaction } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { legacyCardFor, migrateLegacyCards, type LegacyRow } from "../../../../../src/adapters/channels/lark/cards/legacy-cards.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { answerAsk, createAsk, getAsk } from "../../../../../src/kernel/asks/asks.ts";
import { getContext } from "../../../../../src/loops/intake/listen.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { pendingView } from "../../../../../src/context/items/pending.ts";

const purposes = ["listen-meeting", "meeting-answer", "watch-brief", "watch-draft", "watch-promote"] as const;
const at = "2026-12-13T11:04:45.232Z";
afterEach(() => vi.restoreAllMocks());

function setupOld() {
  const t = setup();
  run(t.app.db, "update lark_meetings set status='listening', answers=? where meeting_id='m_a'", JSON.stringify({ drafts: 1 }));
  run(t.app.db, "insert into reply_samples(id,channel,chat_id,chat_kind,chat_name,ask,last_ms,created_at,context_id,source) values('sample','lark','oc_a','group','项目 A 群','上线时间定了吗？',?,?,?,'watch')", Date.parse(at), at, t.c.id);
  const payloads = {
    "listen-meeting": { meetingId: "m_a", contextId: t.c.id },
    "meeting-answer": t.d,
    "watch-brief": { contextId: t.c.id, at: t.c.brief!.at },
    "watch-draft": { contextId: t.c.id, caseId: "sample", chatId: "oc_a", runId: null, target: { chatId: "oc_a", replyTo: "question", inThread: true }, content: { text: "定在周一。" }, draft: "定在周一。" },
    "watch-promote": { contextId: t.c.id },
  };
  const insert = (purpose: typeof purposes[number], payload: Record<string, unknown> = payloads[purpose], allowed = ["ou_owner"]) => recordInteraction(t.app, { purpose, messageId: `old_${purpose}_${Math.random()}`, chatId: purpose === "meeting-answer" ? "oc_dm" : "oc_a", conversationId: purpose === "meeting-answer" ? null : t.c.conversationId, runId: null, allowed, payload, bot: "main" });
  const click = (id: string, action: string, operator = "ou_owner", form?: Record<string, unknown>) => handleCardAction(t.app, { operator: { open_id: operator }, context: { open_message_id: getInteraction(t.app, id)!.messageId }, action: { value: { action }, ...(form ? { name: "submit", form_value: form } : {}) } });
  const boot = async () => {
    vi.spyOn(bot, "startLarkBot").mockResolvedValue({ stop() {} } as Awaited<ReturnType<typeof bot.startLarkBot>>);
    const stop = await startLark({ app: t.app, background: true });
    stop();
  };
  return { ...t, insert, click, boot, payloads };
}

const actionOf = (purpose: typeof purposes[number]) => ({ "listen-meeting": "skip", "meeting-answer": "skip", "watch-brief": "stop", "watch-draft": "drop:wrong", "watch-promote": "draft" })[purpose];

describe("会议和试运行旧卡", () => {
  it.each(purposes)("%s 启动两次换绑只做一次，同一条消息，不发卡、不改卡", async purpose => {
    const t = setupOld();
    const id = t.insert(purpose);
    const old = getInteraction(t.app, id)!;
    await t.boot();
    await t.boot();
    const inter = getInteraction(t.app, id)!;
    expect(inter).toMatchObject({ id, messageId: old.messageId, purpose: "ask", allowed: old.allowed });
    expect(inter.payload).toMatchObject({ ...t.payloads[purpose], legacyPurpose: purpose });
    const asks = all<{ id: string }>(t.app.db, "select id from asks where json_extract(context,'$.legacyCard')=?", id);
    expect(asks).toHaveLength(1);
    expect(inter.payload.askId).toBe(asks[0].id);
    expect(getAsk(t.app, asks[0].id).answerers).toEqual(["owner"]);
    expect(t.requests).toHaveLength(0);
  });
  it.each(purposes)("%s 旧按钮和网页回答仍限原名单，重复点击不再处理", async purpose => {
    const t = setupOld();
    const id = t.insert(purpose);
    await t.boot();
    const askId = String(getInteraction(t.app, id)!.payload.askId);
    expect((await t.click(id, actionOf(purpose), "ou_other")).toast.content).toContain("只有");
    await expect(answerAsk(t.app, askId, { choice: 0, by: "other" })).rejects.toMatchObject({ status: 403 });
    const result = await t.click(id, actionOf(purpose));
    expect(result.toast.type).toBe("success");
    expect(getAsk(t.app, askId).status).toBe("answered");
    const state = JSON.stringify({ c: getContext(t.app, t.c.id), m: meetings.meetingRow(t.app, "m_a"), samples: all(t.app.db, "select * from reply_samples"), audits: all(t.app.db, "select * from audit_events") });
    expect((await t.click(id, actionOf(purpose))).toast.content).toContain("已经处理过了");
    expect(JSON.stringify({ c: getContext(t.app, t.c.id), m: meetings.meetingRow(t.app, "m_a"), samples: all(t.app.db, "select * from reply_samples"), audits: all(t.app.db, "select * from audit_events") })).toBe(state);
  });
  it.each(purposes)("%s 缺键或有外部身份时保留旧分支与权限", async purpose => {
    const t = setupOld();
    const missing = t.insert(purpose, {});
    const external = t.insert(purpose, t.payloads[purpose], ["ou_external"]);
    const old = [getInteraction(t.app, missing), getInteraction(t.app, external)];
    await t.boot(); await t.boot();
    expect([getInteraction(t.app, missing), getInteraction(t.app, external)]).toEqual(old);
    expect(all(t.app.db, "select id from asks")).toHaveLength(0);
    expect((await t.click(external, actionOf(purpose), "ou_other")).toast.content).toContain("只有");
    expect((await t.click(external, actionOf(purpose), "ou_external")).toast.type).toBe("success");
    expect(getInteraction(t.app, external)!.status).toBe("done");
  });
  it("每个旧按钮和表单都能映射到对应效果", async () => {
    const t = setupOld();
    vi.spyOn(meetings, "startListenPlan").mockResolvedValue("已入会");
    vi.spyOn(meetings, "sendMeetingMessage").mockResolvedValue(undefined);
    const options = {
      "listen-meeting": ["join", "skip", "never"], "meeting-answer": ["send", "skip", "pause"],
      "watch-brief": ["confirm", "stop"], "watch-draft": ["send", "drop:not-ours", "drop:owner-decides", "drop:wrong", "drop:useless", "drop:self"], "watch-promote": ["auto", "draft"],
    };
    for (const purpose of purposes) for (const action of options[purpose]) {
      const id = t.insert(purpose);
      migrateLegacyCards(t.app);
      const form = purpose === "watch-brief" && action === "confirm" ? { handle: "上线讨论", skip: "闲聊", valid: "有依据" }
        : purpose === "watch-draft" && action === "send" ? { reply: "定在周一。" } : undefined;
      const result = await t.click(id, form ? "" : action, "ou_owner", form);
      expect(result.toast.type, `${purpose}: ${action}`).toBe("success");
      const ask = getAsk(t.app, String(getInteraction(t.app, id)!.payload.askId));
      expect(ask.status).toBe("answered");
      expect(form ? ask.value : ask.choice).toEqual(form ?? options[purpose].indexOf(action));
    }
  });
  it("旧表单完整交回；清空不发；发送失败后能再点", async () => {
    const t = setupOld();
    const brief = t.insert("watch-brief"), draft = t.insert("watch-draft");
    await t.boot();
    expect(JSON.stringify(await t.click(brief, "", "ou_owner", { handle: "问题排查", skip: "", valid: "有文档依据" }))).toContain("按这个关注");
    expect(getContext(t.app, t.c.id)!.brief).toMatchObject({ handle: ["问题排查"], skip: [], valid: "有文档依据" });
    expect(JSON.stringify(await t.click(draft, "", "ou_owner", { reply: "" }))).toContain("没有发");
    expect(t.requests.filter(r => r.op === "reply")).toHaveLength(0);
    run(t.app.db, "update lark_meetings set status='seen' where meeting_id='m_a'");
    const meeting = t.insert("listen-meeting");
    migrateLegacyCards(t.app);
    const join = vi.spyOn(meetings, "startListenPlan").mockRejectedValueOnce(new Error("入会失败")).mockResolvedValue("已入会");
    expect((await t.click(meeting, "join")).toast.type).toBe("error");
    expect(getAsk(t.app, String(getInteraction(t.app, meeting)!.payload.askId)).status).toBe("pending");
    expect((await t.click(meeting, "join")).toast.type).toBe("success");
    expect(join).toHaveBeenCalledTimes(2);
  });
  it.each(purposes)("%s 拉回已有提问后复用，权限不同则保留旧路，重复提问保留更早者", async purpose => {
    const t = setupOld();
    const id = t.insert(purpose);
    const row = { ...getInteraction(t.app, id)!, allowedUsers: ["owner"] } as LegacyRow;
    const plan = legacyCardFor(purpose)!.convert(t.app, row)!;
    if (!("create" in plan)) throw new Error("应还原成提问");
    const first = createAsk(t.app, { ...plan.create, context: { ...plan.create.context, notificationOnly: true, legacyCard: id } });
    await t.boot(); await t.boot();
    expect(getInteraction(t.app, id)!.payload.askId).toBe(first.id);
    const earlier = createAsk(t.app, { ...plan.create, context: { ...plan.create.context, notificationOnly: true, legacyCard: id } });
    run(t.app.db, "update asks set created_at='2020-01-01T00:00:00Z' where id=?", earlier.id);
    await t.boot();
    expect(getInteraction(t.app, id)!.payload.askId).toBe(earlier.id);
    expect(getAsk(t.app, first.id).status).toBe("cancelled");
    const another = t.insert(purpose);
    createAsk(t.app, { ...plan.create, userId: "other", decision: { action: "resource.decide", ownerId: "other" }, context: { ...plan.create.context, notificationOnly: true, legacyCard: another } });
    await t.boot();
    expect(getInteraction(t.app, another)!.purpose).toBe(purpose);
  });
  it("转换器失败只回滚该卡，下次启动继续；换绑后的草稿计数不变", async () => {
    const t = setupOld();
    const draft = t.insert("watch-draft"), brief = t.insert("watch-brief");
    const before = (await pendingView(t.app, "owner")).drafts;
    const card = legacyCardFor("watch-draft")!;
    vi.spyOn(card, "convert").mockImplementationOnce(() => { throw new Error("转换失败"); });
    await t.boot();
    expect(getInteraction(t.app, draft)!.purpose).toBe("watch-draft");
    expect(getInteraction(t.app, brief)!.purpose).toBe("ask");
    await t.boot();
    expect(getInteraction(t.app, draft)!.purpose).toBe("ask");
    expect((await pendingView(t.app, "owner")).drafts).toBe(before);
    expect(one<{ n: number }>(t.app.db, "select count(*) n from asks where json_extract(context,'$.legacyCard')=?", draft)!.n).toBe(1);
  });
});
