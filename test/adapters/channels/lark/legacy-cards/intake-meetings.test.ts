import { afterEach, describe, expect, it, vi } from "vitest";
import { setup } from "../cards/intake-meetings-fixture.ts";
import { startLark } from "../../../../../src/adapters/channels/lark/module/bind.ts";
import * as bot from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import * as meetings from "../../../../../src/adapters/channels/lark/lark-meetings.ts";
import { getInteraction, recordInteraction, type Interaction } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { legacyCardFor, migrateLegacyCards, type LegacyRow } from "../../../../../src/adapters/channels/lark/cards/legacy-cards.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { answerAsk, createAsk, getAsk } from "../../../../../src/kernel/asks/asks.ts";
import { getContext, saveContext } from "../../../../../src/loops/intake/listen.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { pendingView } from "../../../../../src/context/items/pending.ts";
import { renderers } from "../../../../../src/adapters/channels/lark/cards/renderers/intake-meetings.ts";
import { intakeCards } from "../../../../../src/loops/intake/listen-meetings.ts";
import { decisionMakers } from "../../../../../src/kernel/identity/decisions.ts";
import { setDisabledModules } from "../../../../../src/kernel/modules/switch.ts";
// startLark loads this in a detached task; settle its module loading before testing repeated starts.
import "../../../../../src/adapters/channels/lark/docs/lark-knowledge.ts";

// Every case sets up a whole app and several start it: a few seconds alone, past the default 20 s on a busy runner.
vi.setConfig({ testTimeout: 60_000 });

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

type Purpose = typeof purposes[number];
const answers: { purpose: Purpose; action: string; form?: Record<string, string> }[] = [
  ...["join", "skip", "never"].map(action => ({ purpose: "listen-meeting" as const, action })),
  ...["send", "skip", "pause"].map(action => ({ purpose: "meeting-answer" as const, action })),
  { purpose: "watch-brief", action: "confirm", form: { handle: "上线讨论", skip: "", valid: "查到依据再答" } },
  { purpose: "watch-brief", action: "stop" },
  { purpose: "watch-draft", action: "send", form: { reply: "改到周二。" } },
  { purpose: "watch-draft", action: "send", form: { reply: "" } },
  ...["not-ours", "owner-decides", "wrong", "useless", "self"].map(reason => ({ purpose: "watch-draft" as const, action: `drop:${reason}` })),
  ...["auto", "draft"].map(action => ({ purpose: "watch-promote" as const, action })),
];

function effects(t: ReturnType<typeof setupOld>) {
  const c = getContext(t.app, t.c.id)!;
  return {
    context: { status: c.status, knobs: c.knobs, brief: c.brief },
    meeting: meetings.meetingRow(t.app, "m_a")!.answers,
    samples: all(t.app.db, "select decision,reason,final,reply_id from reply_samples order by created_at,id"),
    audits: all(t.app.db, "select action from audit_events order by at,id"),
    messages: all(t.app.db, "select role,text from messages where conversation_id=? order by created_at,id", c.conversationId),
    replies: t.requests.filter(r => r.op === "reply").map(r => ({ path: r.path, data: r.data })),
  };
}

// Every case here is synchronous database work and mocks that resolve at once, so the whole file runs as
// one unbroken chain of microtasks: for its hundred seconds the event loop never turns, and the worker can
// neither send its reports to vitest nor read the replies. When the loop turns at last, the timers of
// reports older than 60 s fire before the replies are read ("[vitest-worker]: Timeout calling
// onTaskUpdate") and the run counts as failed with every case passing. Let the loop turn after each case.
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

describe("会议和试运行旧卡", () => {
  it.each(answers)("$purpose 的 $action（$form）与未换绑旧回调的卡面和效果逐字段一致", async ({ purpose, action, form }) => {
    vi.spyOn(meetings, "startListenPlan").mockResolvedValue("已入会");
    vi.spyOn(meetings, "sendMeetingMessage").mockResolvedValue(undefined);
    const old = setupOld();
    const oldId = old.insert(purpose);
    const expected = await old.click(oldId, action, "ou_owner", form);
    expect(expected.toast.type).toBe("success");
    expect(getInteraction(old.app, oldId)!.purpose).toBe(purpose);
    const expectedEffects = effects(old);

    const moved = setupOld();
    const movedId = moved.insert(purpose);
    await moved.boot();
    const askId = String(getInteraction(moved.app, movedId)!.payload.askId);
    const actual = await moved.click(movedId, action, "ou_owner", form);
    expect(actual.toast.type).toBe("success");
    expect(actual.card).toEqual(expected.card);
    expect(renderers.get(purpose)!(moved.app, getAsk(moved.app, askId), {})).toEqual((expected.card as { data: unknown }).data);
    expect(effects(moved)).toEqual(expectedEffects);
    expect((await moved.click(movedId, action, "ou_owner", form)).toast.content).toBe("已经处理过了");
    expect(effects(moved)).toEqual(expectedEffects);
  });

  it.each(purposes)("%s 网页先回答，再点旧按钮只返回已处理", async purpose => {
    const t = setupOld();
    const id = t.insert(purpose);
    await t.boot();
    const askId = String(getInteraction(t.app, id)!.payload.askId);
    const choice = getAsk(t.app, askId).options.length - 1;
    await answerAsk(t.app, askId, { choice, by: "owner" });
    const before = effects(t);
    expect((await t.click(id, actionOf(purpose))).toast.content).toBe("已经处理过了");
    expect(effects(t)).toEqual(before);
  });

  it.each(purposes)("%s 部分旧数据丢失时不换绑，不改变旧记录", async purpose => {
    const t = setupOld();
    const payload = { ...t.payloads[purpose] } as Record<string, unknown>;
    if (purpose === "listen-meeting") payload.meetingId = "missing";
    else if (purpose === "meeting-answer") delete payload.answer;
    else if (purpose === "watch-brief") payload.at = "2026-12-12T10:00:00Z";
    else if (purpose === "watch-draft") delete payload.content;
    else payload.contextId = "missing";
    const id = t.insert(purpose, payload);
    const before = getInteraction(t.app, id);
    await t.boot(); await t.boot();
    expect(getInteraction(t.app, id)).toEqual(before);
    expect(all(t.app.db, "select id from asks")).toEqual([]);
    expect(t.requests).toEqual([]);
    expect((await t.click(id, actionOf(purpose), "ou_other")).toast.type).toBe("error");
    expect((await t.click(id, actionOf(purpose))).toast.type).toBe("success");
    expect(getInteraction(t.app, id)!.purpose).toBe(purpose);
    const after = effects(t);
    expect((await t.click(id, actionOf(purpose))).toast.content).toBe("已经处理过了");
    expect(effects(t)).toEqual(after);
  });

  it.each(purposes)("%s 换绑后关闭飞书，回答保留待答且无效果；重开只处理一次", async purpose => {
    const t = setupOld();
    const id = t.insert(purpose);
    await t.boot();
    const askId = String(getInteraction(t.app, id)!.payload.askId);
    const before = effects(t);
    setDisabledModules(["lark"]);
    expect((await t.click(id, actionOf(purpose))).toast.type).toBe("error");
    expect(getAsk(t.app, askId).status).toBe("pending");
    expect(getInteraction(t.app, id)!.status).toBe("open");
    expect(effects(t)).toEqual(before);
    expect(t.requests).toEqual([]);
    setDisabledModules([]);
    expect((await t.click(id, actionOf(purpose))).toast.type).toBe("success");
    const after = effects(t);
    expect((await t.click(id, actionOf(purpose))).toast.content).toBe("已经处理过了");
    expect(effects(t)).toEqual(after);
  });

  it.each(["meeting-answer", "watch-draft"] as const)("%s 发送失败后旧按钮可重试，成功后的发送和审计只做一次", async purpose => {
    const t = setupOld();
    const id = t.insert(purpose);
    await t.boot();
    const askId = String(getInteraction(t.app, id)!.payload.askId);
    const face = renderers.get(purpose)!(t.app, getAsk(t.app, askId), {});
    const closed = vi.fn();
    t.app.events.on("outlet-close", closed);
    const post = purpose === "meeting-answer"
      ? vi.spyOn(meetings, "sendMeetingMessage").mockRejectedValueOnce(new Error("发送失败")).mockResolvedValue(undefined)
      : vi.spyOn(intakeCards()!, "deliver").mockRejectedValueOnce(new Error("发送失败"));
    expect((await t.click(id, "send")).toast.type).toBe("error");
    expect(getAsk(t.app, askId).status).toBe("pending");
    expect(getInteraction(t.app, id)!.status).toBe("open");
    expect(renderers.get(purpose)!(t.app, getAsk(t.app, askId), {})).toEqual(face);
    expect(closed).not.toHaveBeenCalled();
    expect(t.requests.filter(r => r.op === "patch")).toHaveLength(0);
    expect((await t.click(id, "send")).toast.type).toBe("success");
    expect(getAsk(t.app, askId)).toMatchObject({ status: "answered", consumed: true });
    expect(closed).toHaveBeenCalledTimes(1);
    const after = effects(t);
    expect((await t.click(id, "send")).toast.content).toBe("已经处理过了");
    expect(post).toHaveBeenCalledTimes(2);
    expect(effects(t)).toEqual(after);
    if (purpose === "meeting-answer") {
      expect(JSON.parse(meetings.meetingRow(t.app, "m_a")!.answers!).sent).toHaveLength(1);
      expect(all(t.app.db, "select id from audit_events where action='lark.meeting-answer'")).toHaveLength(1);
    } else expect(t.requests.filter(r => r.op === "reply")).toHaveLength(1);
  });

  it.each(["watch-brief", "watch-draft"] as const)("observer 的 %s 经真实启动两次仍保留旧卡和原 allowed", async purpose => {
    const t = setupOld();
    run(t.app.db, "update users set role='observer' where id='member'");
    const c = saveContext(t.app, { userId: "member", kind: "place", name: "成员关注", chats: ["oc_a"], brief: t.c.brief });
    const payload = purpose === "watch-brief" ? { contextId: c.id, at: c.brief!.at } : { ...t.payloads[purpose], contextId: c.id };
    const id = t.insert(purpose, payload, ["ou_member"]);
    const before = getInteraction(t.app, id);
    expect(decisionMakers(t.app, { action: "resource.decide", ownerId: "member" })).toEqual([]);
    await t.boot(); await t.boot();
    expect(getInteraction(t.app, id)).toEqual(before);
    expect(all(t.app.db, "select id from asks")).toHaveLength(0);
    const form = purpose === "watch-brief" ? { handle: "问题排查", skip: "", valid: "有依据" } : { reply: "定在周二。" };
    const action = purpose === "watch-brief" ? "confirm" : "send";
    expect((await t.click(id, action, "ou_owner", form)).toast.type).toBe("error");
    expect(getInteraction(t.app, id)!.status).toBe("open");
    expect((await t.click(id, action, "ou_member", form)).toast.type).toBe("success");
    const after = effects(t);
    expect((await t.click(id, action, "ou_member", form)).toast.content).toBe("已经处理过了");
    expect(effects(t)).toEqual(after);
    expect(all(t.app.db, "select id from asks")).toHaveLength(0);
    if (purpose === "watch-brief") expect(getContext(t.app, c.id)!.brief).toMatchObject({ handle: ["问题排查"], skip: [], valid: "有依据" });
    else expect(t.requests.filter(r => r.op === "reply")).toHaveLength(1);
    expect(decisionMakers(t.app, { action: "resource.decide", ownerId: "member" })).toEqual([]);
  });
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
