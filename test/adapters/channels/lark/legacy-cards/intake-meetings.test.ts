import { afterEach, describe, expect, it, vi } from "vitest";
import { setup } from "../cards/intake-meetings-fixture.ts";
import { startLark } from "../../../../../src/adapters/channels/lark/module/bind.ts";
import * as bot from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import * as meetings from "../../../../../src/adapters/channels/lark/lark-meetings.ts";
import { getInteraction, interactionForMessage, recordInteraction } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { answerAsk, getAsk } from "../../../../../src/kernel/asks/asks.ts";
import { getContext, saveContext } from "../../../../../src/loops/intake/listen.ts";
import { all, run } from "../../../../../src/core/db.ts";
import { resolveIdentity } from "../../../../../src/core/users.ts";
import { renderers } from "../../../../../src/adapters/channels/lark/cards/renderers/intake-meetings.ts";
import { intakeCards, listenMeetingQuestion, postIntakeQuestion } from "../../../../../src/loops/intake/listen-meetings.ts";
import { meetingAnswerQuestion } from "../../../../../src/loops/intake/meeting-answers.ts";
import { watchBriefQuestion, watchDraftQuestion, watchPromotionQuestion } from "../../../../../src/loops/intake/watch-trial.ts";
import { decisionMakers } from "../../../../../src/kernel/identity/decisions.ts";
import { setDisabledModules } from "../../../../../src/kernel/modules/switch.ts";
// startLark loads this in a detached task; settle its module loading before testing repeated starts.
import "../../../../../src/adapters/channels/lark/docs/lark-knowledge.ts";

// Every case sets up a whole app and several start it: a few seconds alone, past the default 20 s on a busy runner.
vi.setConfig({ testTimeout: 60_000 });

const purposes = ["listen-meeting", "meeting-answer", "watch-brief", "watch-draft", "watch-promote"] as const;
const at = "2026-12-13T11:04:45.232Z";
afterEach(() => vi.restoreAllMocks());

async function setupCards() {
  const t = await setup();
  // Record the configured identity before taking the audit snapshots for card actions.
  await resolveIdentity(t.app, "lark", "ou_owner");
  await run(t.app.db, "update lark_meetings set status='listening', answers=? where meeting_id='m_a'", JSON.stringify({ drafts: 1 }));
  await run(t.app.db, "insert into reply_samples(id,channel,chat_id,chat_kind,chat_name,ask,last_ms,created_at,context_id,source) values('sample','lark','oc_a','group','项目 A 群','上线时间定了吗？',?,?,?,'watch')", Date.parse(at), at, t.c.id);
  const payloads = {
    "listen-meeting": { meetingId: "m_a", contextId: t.c.id },
    "meeting-answer": t.d,
    "watch-brief": { contextId: t.c.id, at: t.c.brief!.at },
    "watch-draft": { contextId: t.c.id, caseId: "sample", chatId: "oc_a", runId: null, target: { chatId: "oc_a", replyTo: "question", inThread: true }, content: { text: "定在周一。" }, draft: "定在周一。" },
    "watch-promote": { contextId: t.c.id },
  };
  const post = async (purpose: Purpose, direct = false) => {
    const question = {
      "listen-meeting": () => listenMeetingQuestion("owner", t.c, t.row),
      "meeting-answer": () => meetingAnswerQuestion("owner", t.d),
      "watch-brief": () => watchBriefQuestion(t.c, false),
      "watch-draft": () => watchDraftQuestion(t.c, payloads["watch-draft"], "项目 A 群", 0),
      "watch-promote": () => watchPromotionQuestion(t.c),
    }[purpose]();
    const cards = intakeCards()!;
    const sent = direct
      ? await cards.ownerCard(t.app, "owner", null, cards.render(purpose, question.context!.face as Record<string, unknown>), purpose, payloads[purpose], question.conversationId ?? null, null)
      : await postIntakeQuestion(t.app, question, null);
    return (await interactionForMessage(t.app, sent!.messageId))!.id;
  };
  const insert = (purpose: typeof purposes[number], payload: Record<string, unknown> = payloads[purpose], allowed = ["ou_owner"]) => recordInteraction(t.app, { purpose, messageId: `old_${purpose}_${Math.random()}`, chatId: purpose === "meeting-answer" ? "oc_dm" : "oc_a", conversationId: purpose === "meeting-answer" ? null : t.c.conversationId, runId: null, allowed, payload, bot: "main" });
  const click = async (id: string, action: string, operator = "ou_owner", form?: Record<string, unknown>) => handleCardAction(t.app, { operator: { open_id: operator }, context: { open_message_id: (await getInteraction(t.app, id))!.messageId }, action: { value: { action }, ...(form ? { name: "submit", form_value: form } : {}) } });
  const boot = async () => {
    vi.spyOn(bot, "startLarkBot").mockResolvedValue({ stop() {} } as Awaited<ReturnType<typeof bot.startLarkBot>>);
    const stop = await startLark({ app: t.app, background: true });
    stop();
  };
  return { ...t, insert, post, click, boot, payloads };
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

async function effects(t: Awaited<ReturnType<typeof setupCards>>) {
  const c = (await getContext(t.app, t.c.id))!;
  return {
    context: { status: c.status, knobs: c.knobs, brief: c.brief },
    meeting: (await meetings.meetingRow(t.app, "m_a"))!.answers,
    samples: await all(t.app.db, "select decision,reason,final,reply_id from reply_samples order by created_at,id"),
    audits: await all(t.app.db, "select action from audit_events order by at,id"),
    messages: await all(t.app.db, "select role,text from messages where conversation_id=? order by created_at,id", c.conversationId),
    replies: t.requests.filter(r => r.op === "reply").map(r => ({ path: r.path, data: r.data })),
  };
}

// Every case here is synchronous database work and mocks that resolve at once, so the whole file runs as
// one unbroken chain of microtasks: for its hundred seconds the event loop never turns, and the worker can
// neither send its reports to vitest nor read the replies. When the loop turns at last, the timers of
// reports older than 60 s fire before the replies are read ("[vitest-worker]: Timeout calling
// onTaskUpdate") and the run counts as failed with every case passing. Let the loop turn after each case.
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

describe("会议与试运行卡片", () => {
  it.each(answers)("$purpose 的 $action（$form）在提问卡和独立卡上的卡面和效果逐字段一致", async ({ purpose, action, form }) => {
    vi.spyOn(meetings, "startListenPlan").mockResolvedValue("已入会");
    vi.spyOn(meetings, "sendMeetingMessage").mockResolvedValue(undefined);
    const direct = await setupCards();
    const directId = await direct.post(purpose, true);
    const expected = await direct.click(directId, action, "ou_owner", form);
    expect(expected.toast.type).toBe("success");
    expect((await getInteraction(direct.app, directId))!.purpose).toBe(purpose);
    const expectedEffects = await effects(direct);

    const question = await setupCards();
    const questionId = await question.post(purpose);
    const askId = String((await getInteraction(question.app, questionId))!.payload.askId);
    const actual = await question.click(questionId, action, "ou_owner", form);
    expect(actual.toast.type).toBe("success");
    expect(actual.card).toEqual(expected.card);
    expect(await renderers.get(purpose)!(question.app, await getAsk(question.app, askId), {})).toEqual((expected.card as { data: unknown }).data);
    expect(await effects(question)).toEqual(expectedEffects);
    expect((await question.click(questionId, action, "ou_owner", form)).toast.content).toBe("已经处理过了");
    expect(await effects(question)).toEqual(expectedEffects);
  });

  it.each(purposes)("%s 网页先回答，再点按钮只返回已处理", async purpose => {
    const t = await setupCards();
    const id = await t.post(purpose);
    const askId = String((await getInteraction(t.app, id))!.payload.askId);
    const choice = (await getAsk(t.app, askId)).options.length - 1;
    await answerAsk(t.app, askId, { choice, by: "owner" });
    const before = await effects(t);
    expect((await t.click(id, actionOf(purpose))).toast.content).toBe("已经处理过了");
    expect(await effects(t)).toEqual(before);
  });

  it.each(purposes)("%s 独立卡片缺字段时仍按原名单处理一次", async purpose => {
    const t = await setupCards();
    const payload = { ...t.payloads[purpose] } as Record<string, unknown>;
    if (purpose === "listen-meeting") payload.meetingId = "missing";
    else if (purpose === "meeting-answer") delete payload.answer;
    else if (purpose === "watch-brief") payload.at = "2026-12-12T10:00:00Z";
    else if (purpose === "watch-draft") delete payload.content;
    else payload.contextId = "missing";
    const id = await t.insert(purpose, payload);
    const before = await getInteraction(t.app, id);
    await t.boot(); await t.boot();
    expect(await getInteraction(t.app, id)).toEqual(before);
    expect(await all(t.app.db, "select id from asks")).toEqual([]);
    expect(t.requests).toEqual([]);
    expect((await t.click(id, actionOf(purpose), "ou_other")).toast.type).toBe("error");
    expect((await t.click(id, actionOf(purpose))).toast.type).toBe("success");
    expect((await getInteraction(t.app, id))!.purpose).toBe(purpose);
    const after = await effects(t);
    expect((await t.click(id, actionOf(purpose))).toast.content).toBe("已经处理过了");
    expect(await effects(t)).toEqual(after);
  });

  it.each(purposes)("%s 关闭飞书期间保留待答，重开只处理一次", async purpose => {
    const t = await setupCards();
    const id = await t.post(purpose);
    const askId = String((await getInteraction(t.app, id))!.payload.askId);
    const before = await effects(t);
    const sent = t.requests.slice();
    setDisabledModules(["lark"]);
    expect((await t.click(id, actionOf(purpose))).toast.type).toBe("error");
    expect((await getAsk(t.app, askId)).status).toBe("pending");
    expect((await getInteraction(t.app, id))!.status).toBe("open");
    expect(await effects(t)).toEqual(before);
    expect(t.requests).toEqual(sent);
    setDisabledModules([]);
    expect((await t.click(id, actionOf(purpose))).toast.type).toBe("success");
    const after = await effects(t);
    expect((await t.click(id, actionOf(purpose))).toast.content).toBe("已经处理过了");
    expect(await effects(t)).toEqual(after);
  });

  it.each(["meeting-answer", "watch-draft"] as const)("%s 发送失败后按钮可重试，成功后的发送和审计只做一次", async purpose => {
    const t = await setupCards();
    const id = await t.post(purpose);
    const askId = String((await getInteraction(t.app, id))!.payload.askId);
    const face = await renderers.get(purpose)!(t.app, await getAsk(t.app, askId), {});
    const closed = vi.fn();
    t.app.events.on("outlet-close", closed);
    const post = purpose === "meeting-answer"
      ? vi.spyOn(meetings, "sendMeetingMessage").mockRejectedValueOnce(new Error("发送失败")).mockResolvedValue(undefined)
      : vi.spyOn(intakeCards()!, "deliver").mockRejectedValueOnce(new Error("发送失败"));
    expect((await t.click(id, "send")).toast.type).toBe("error");
    expect((await getAsk(t.app, askId)).status).toBe("pending");
    expect((await getInteraction(t.app, id))!.status).toBe("open");
    expect(await renderers.get(purpose)!(t.app, await getAsk(t.app, askId), {})).toEqual(face);
    expect(closed).not.toHaveBeenCalled();
    expect(t.requests.filter(r => r.op === "patch")).toHaveLength(0);
    expect((await t.click(id, "send")).toast.type).toBe("success");
    expect(await getAsk(t.app, askId)).toMatchObject({ status: "answered", consumed: true });
    expect(closed).toHaveBeenCalledTimes(1);
    const after = await effects(t);
    expect((await t.click(id, "send")).toast.content).toBe("已经处理过了");
    expect(post).toHaveBeenCalledTimes(2);
    expect(await effects(t)).toEqual(after);
    if (purpose === "meeting-answer") {
      expect(JSON.parse((await meetings.meetingRow(t.app, "m_a"))!.answers!).sent).toHaveLength(1);
      expect(await all(t.app.db, "select id from audit_events where action='lark.meeting-answer'")).toHaveLength(1);
    } else expect(t.requests.filter(r => r.op === "reply")).toHaveLength(1);
  });

  it.each(["watch-brief", "watch-draft"] as const)("observer 的 %s 经过两次启动仍保留原卡和允许名单", async purpose => {
    const t = await setupCards();
    await run(t.app.db, "update users set role='observer' where id='member'");
    const c = await saveContext(t.app, { userId: "member", kind: "place", name: "成员关注", chats: ["oc_a"], brief: t.c.brief });
    const payload = purpose === "watch-brief" ? { contextId: c.id, at: c.brief!.at } : { ...t.payloads[purpose], contextId: c.id };
    const id = await t.insert(purpose, payload, ["ou_member"]);
    const before = await getInteraction(t.app, id);
    expect(await decisionMakers(t.app, { action: "resource.decide", ownerId: "member" })).toEqual([]);
    await t.boot(); await t.boot();
    expect(await getInteraction(t.app, id)).toEqual(before);
    expect(await all(t.app.db, "select id from asks")).toHaveLength(0);
    const form = purpose === "watch-brief" ? { handle: "问题排查", skip: "", valid: "有依据" } : { reply: "定在周二。" };
    const action = purpose === "watch-brief" ? "confirm" : "send";
    expect((await t.click(id, action, "ou_owner", form)).toast.type).toBe("error");
    expect((await getInteraction(t.app, id))!.status).toBe("open");
    expect((await t.click(id, action, "ou_member", form)).toast.type).toBe("success");
    const after = await effects(t);
    expect((await t.click(id, action, "ou_member", form)).toast.content).toBe("已经处理过了");
    expect(await effects(t)).toEqual(after);
    expect(await all(t.app.db, "select id from asks")).toHaveLength(0);
    if (purpose === "watch-brief") expect((await getContext(t.app, c.id))!.brief).toMatchObject({ handle: ["问题排查"], skip: [], valid: "有依据" });
    else expect(t.requests.filter(r => r.op === "reply")).toHaveLength(1);
    expect(await decisionMakers(t.app, { action: "resource.decide", ownerId: "member" })).toEqual([]);
  });
  it.each(purposes)("%s 模块重启两次后保留原卡和回答名单", async purpose => {
    const t = await setupCards();
    const id = await t.post(purpose);
    const before = (await getInteraction(t.app, id))!;
    const sent = t.requests.slice();
    await t.boot(); await t.boot();
    expect(await getInteraction(t.app, id)).toEqual(before);
    expect((await getAsk(t.app, String(before.payload.askId))).answerers).toEqual(["owner"]);
    expect(t.requests).toEqual(sent);
  });
  it.each(purposes)("%s 按钮和网页回答仍限原名单，重复点击不再处理", async purpose => {
    const t = await setupCards();
    const id = await t.post(purpose);
    const askId = String((await getInteraction(t.app, id))!.payload.askId);
    expect((await t.click(id, actionOf(purpose), "ou_other")).toast.content).toContain("只有");
    await expect(answerAsk(t.app, askId, { choice: 0, by: "other" })).rejects.toMatchObject({ status: 403 });
    const result = await t.click(id, actionOf(purpose));
    expect(result.toast.type).toBe("success");
    expect((await getAsk(t.app, askId)).status).toBe("answered");
    const state = JSON.stringify({ c: await getContext(t.app, t.c.id), m: await meetings.meetingRow(t.app, "m_a"), samples: await all(t.app.db, "select * from reply_samples"), audits: await all(t.app.db, "select * from audit_events") });
    expect((await t.click(id, actionOf(purpose))).toast.content).toContain("已经处理过了");
    expect(JSON.stringify({ c: await getContext(t.app, t.c.id), m: await meetings.meetingRow(t.app, "m_a"), samples: await all(t.app.db, "select * from reply_samples"), audits: await all(t.app.db, "select * from audit_events") })).toBe(state);
  });
  it.each(purposes)("%s 独立卡缺键或有外部身份时保留原卡与权限", async purpose => {
    const t = await setupCards();
    const missing = await t.insert(purpose, {});
    const external = await t.insert(purpose, t.payloads[purpose], ["ou_external"]);
    const direct = [await getInteraction(t.app, missing), await getInteraction(t.app, external)];
    await t.boot(); await t.boot();
    expect([await getInteraction(t.app, missing), await getInteraction(t.app, external)]).toEqual(direct);
    expect(await all(t.app.db, "select id from asks")).toHaveLength(0);
    expect((await t.click(external, actionOf(purpose), "ou_other")).toast.content).toContain("只有");
    expect((await t.click(external, actionOf(purpose), "ou_external")).toast.type).toBe("success");
    expect((await getInteraction(t.app, external))!.status).toBe("done");
  });
  it("每个按钮和表单都能映射到对应效果", async () => {
    const t = await setupCards();
    vi.spyOn(meetings, "startListenPlan").mockResolvedValue("已入会");
    vi.spyOn(meetings, "sendMeetingMessage").mockResolvedValue(undefined);
    const options = {
      "listen-meeting": ["join", "skip", "never"], "meeting-answer": ["send", "skip", "pause"],
      "watch-brief": ["confirm", "stop"], "watch-draft": ["send", "drop:not-ours", "drop:owner-decides", "drop:wrong", "drop:useless", "drop:self"], "watch-promote": ["auto", "draft"],
    };
    for (const purpose of purposes) for (const action of options[purpose]) {
      const id = await t.post(purpose);
      const form = purpose === "watch-brief" && action === "confirm" ? { handle: "上线讨论", skip: "闲聊", valid: "有依据" }
        : purpose === "watch-draft" && action === "send" ? { reply: "定在周一。" } : undefined;
      const result = await t.click(id, form ? "" : action, "ou_owner", form);
      expect(result.toast.type, `${purpose}: ${action}`).toBe("success");
      const ask = await getAsk(t.app, String((await getInteraction(t.app, id))!.payload.askId));
      expect(ask.status).toBe("answered");
      expect(form ? ask.value : ask.choice).toEqual(form ?? options[purpose].indexOf(action));
    }
  });
  it("表单完整交回，清空不发，发送失败后能再点", async () => {
    const t = await setupCards();
    const brief = await t.post("watch-brief"), draft = await t.post("watch-draft");
    expect(JSON.stringify(await t.click(brief, "", "ou_owner", { handle: "问题排查", skip: "", valid: "有文档依据" }))).toContain("按这个关注");
    expect((await getContext(t.app, t.c.id))!.brief).toMatchObject({ handle: ["问题排查"], skip: [], valid: "有文档依据" });
    expect(JSON.stringify(await t.click(draft, "", "ou_owner", { reply: "" }))).toContain("没有发");
    expect(t.requests.filter(r => r.op === "reply")).toHaveLength(0);
    await run(t.app.db, "update lark_meetings set status='seen' where meeting_id='m_a'");
    const meeting = await t.post("listen-meeting");
    const join = vi.spyOn(meetings, "startListenPlan").mockRejectedValueOnce(new Error("入会失败")).mockResolvedValue("已入会");
    expect((await t.click(meeting, "join")).toast.type).toBe("error");
    expect((await getAsk(t.app, String((await getInteraction(t.app, meeting))!.payload.askId))).status).toBe("pending");
    expect((await t.click(meeting, "join")).toast.type).toBe("success");
    expect(join).toHaveBeenCalledTimes(2);
  });
});
