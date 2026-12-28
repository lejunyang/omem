import { testLarkConfig } from "../../helpers.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { cancelRun, createRun, getRun, stopRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import type { AppEvent } from "../../../src/core/app.ts";
import { toolContextForToken } from "../../../src/agents/tools.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { noteHandling as noteHandled } from "../../../src/kernel/runs/handling.ts";
import { OWNER } from "../../../src/core/users.ts";
import { queueMention } from "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { handedToMentions, mentionDeniedTools, mentionTools, mentionUsage, type MentionInfo } from "../../../src/loops/mentions/mentions.ts";
import { moveOldSettings } from "../../../src/core/config.ts";
import { dispatchRuleEvent } from "../../../src/loops/rules/engine.ts";
import { deleteRule, endJudging, ruleClaim, saveRule, startJudging } from "../../../src/loops/rules/store.ts";
import { mentionFixture } from "./mention-fixture.ts";
import { registerReplyCases } from "./mention-replies.ts";
import { registerHandlingCases } from "./mention-handling.ts";

describe("someone looking for the owner: free checks, a small triage, then maybe a handling", async () => {
  const fixture = await mentionFixture();
  const { app, decision, useDecision, read, recalled, msg, store, group, handlingOf, notBefore, waitingOn, mentionIdsFor, futureIngest, notifiedBy, nudgeOf, reminded, ruleEvent } = fixture;
  const defaultLadder = app.config.firstLook.ladder;
  afterEach(() => { app.config.firstLook.ladder = defaultLadder; });

  it("picks people @-ing the owner (or writing one-to-one), once each, one waiting run per topic", async () => {
    app.config.mentions.delayMinutes = 30;
    const at = msg("@勒 退款按什么口径算？");
    const notMe = msg("大家看下这个", { mentions: [{ id: "ou_li" }] });
    const bot = msg("值班提醒 @勒", { sender: { id: "cli_other", name: "值班机器人", sender_type: "app" } });
    const own = msg("我看看", { sender: { id: "ou_owner", name: "我", sender_type: "user" } });
    const old = msg("上周的事 @勒", { create_time: String(Date.now() - 2 * 86400_000) });
    const inTopic = msg("@勒 话题里另一件事", { thread_id: "omt_1" });
    await store([at, notMe, bot, own, old, inTopic]);
    const r = (await queueMention(app, group, [at, notMe, bot, own, old, inTopic], "ou_owner"))!;
    const runs = await all<{ id: string; input: string; lane: string }>(app.db, "select id, input, lane from runs where kind = 'mention' and status = 'queued'");
    expect(runs).toHaveLength(2);
    expect(runs.map((x) => JSON.parse(x.input).messageIds).flat().sort()).toEqual([at.message_id, inTopic.message_id].sort());
    expect(await queueMention(app, group, [at], "ou_owner")).toBeNull();
    const more = msg("@勒 还有运费怎么退？");
    await store([more]);
    const merged = (await queueMention(app, group, [more], "ou_owner"))!;
    expect((await getRun(app, merged.id)).input.messageIds).toEqual([at.message_id, more.message_id]);
    expect(r.kind).toBe("mention");
    const sourceId = (await one<{ source_id: string }>(app.db, "select source_id from lark_messages where message_id = ?", at.message_id))!.source_id;
    expect((await handedToMentions(app, "owner", [sourceId])).length).toBeGreaterThanOrEqual(2);
    const p2p = msg("在吗，问个事", { chat_id: "oc_p2p", mentions: [] });
    await store([p2p], "oc_p2p");
    expect(await queueMention(app, { id: "oc_p2p", name: "小王", kind: "p2p" }, [p2p], "ou_owner")).not.toBeNull();
    app.config.mentions.p2p = false;
    expect(await queueMention(app, { id: "oc_p2p", name: "小王", kind: "p2p" }, [msg("在吗", { chat_id: "oc_p2p", mentions: [] })], "ou_owner")).toBeNull();
    app.config.mentions.p2p = true;
    app.config.mentions.enabled = false;
    expect(await queueMention(app, group, [msg("@勒 再问一次")], "ou_owner")).toBeNull();
    app.config.mentions.enabled = true;
    await run(app.db, "update runs set status = 'cancelled' where kind = 'mention' and status = 'queued'");
    app.config.mentions.delayMinutes = 0;
  });

  it("a message the owner already read costs no model call", async () => {
    useDecision(true);
    const calls = decision.calls;
    const m = msg("@勒 这个接口谁负责？", { thread_id: "omt_read" });
    await store([m]);
    read.add(m.message_id);
    const done = await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id);
    expect(done.quiet).toBe(true);
    expect(decision.calls).toBe(calls);
  }, 30000);

  it("a 关注 or persistent follow that already told the owner or answered there: no triage, no second reminder; one still looking is waited for", async () => {
    useDecision(true);
    const calls = decision.calls;
    const m = msg("@勒 回退残留要不要现在清退？", { thread_id: "omt_told" });
    await store([m]);
    await noteHandled(app, { event: m.message_id, actor: "watch", decision: "drafted", by: "ctx_demo", reason: "帮你回复给本人看了" });
    const done = await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id);
    expect(done.quiet).toBe(true);
    expect(String(done.output.summary)).toContain("已经告诉你了");
    expect(decision.calls).toBe(calls);
    // A persistent follow of the chat claimed the next one and is still looking: this waits for it.
    const n = msg("@勒 还有一个账号也占着", { thread_id: "omt_follow" });
    await store([n]);
    await run(app.db, "insert into situation_instances(id,context_id,user_id,item_id,conversation_id,space_id,title,status,started_at,window_until,current,chat_id) values('sit_demo','ctx_follow','owner','i_follow','c_follow','personal','值班','active',?,?,'','oc_team')", new Date().toISOString(), new Date(Date.now() + 86400_000).toISOString());
    await run(app.db, "insert into rule_handled(rule_id,key,at) values('situation:ctx_follow',?,?)", `lark:${n.message_id}`, new Date().toISOString());
    const look = await createRun(app, { userId: "owner", kind: "first-look", title: "先看", lane: "c_follow", input: {}, notBefore: new Date(Date.now() + 86400_000).toISOString() });
    const waiting = (await queueMention(app, group, [n], "ou_owner"))!.id;
    await vi.waitFor(async () => expect((await getRun(app, waiting)).input.wait).toMatchObject({ kind: "follow", keys: [n.message_id] }), { timeout: 10000 });
    await cancelRun(app, look.id);
    await cancelRun(app, waiting);
  }, 30000);

  it("a message its sender recalled meanwhile: no triage, no reminder; of two, only the one still there is asked about", async () => {
    useDecision(true);
    const calls = decision.calls;
    const gone = msg("@勒 13800000000", { thread_id: "omt_recalled" });
    await store([gone]);
    recalled.add(gone.message_id);
    const done = await waitForRun(app, (await queueMention(app, group, [gone], "ou_owner"))!.id);
    expect(done.quiet).toBe(true);
    expect((await getRun(app, done.id)).output.summary).toBe("对方已经撤回了消息，不用提醒");
    expect(decision.calls).toBe(calls);
    expect(await notifiedBy(done.id)).toBeUndefined();
    expect(await one(app.db, "select 1 from notifications where body like '%13800000000%'")).toBeUndefined();

    const kept = msg("@勒 这个开关今天能打开吗？", { thread_id: "omt_half" }), taken = msg("@勒 发错了", { thread_id: "omt_half" });
    await store([kept, taken]);
    recalled.add(taken.message_id);
    decision.action = "notify";
    const half = (await queueMention(app, group, [kept, taken], "ou_owner"))!;
    await waitForRun(app, half.id);
    const told = (await reminded(half.id))!;
    expect(told.body).toContain("这个开关今天能打开吗");
    expect(told.body).not.toContain("发错了");
  }, 30000);

  it("wakes the same mention when its pending ingest runs end, ignoring later batches on the same source", async () => {
    useDecision(true);
    decision.action = "ignore";
    const calls = decision.calls;
    const m = msg("@本人 这个配置在哪改？", { thread_id: "omt_ingest" });
    const source = (await store([m])).id!;
    const cancelled = await futureIngest(source);
    const done = await futureIngest(source);
    const unrelated = await futureIngest("unrelated");
    const first = (await queueMention(app, group, [m], "ou_owner"))!;
    const deadline = await waitingOn(first.id, "ingest", 3);
    const newer = await futureIngest(source);
    expect(newer.createdAt > String((await getRun(app, first.id)).input.ingestBy)).toBe(true);

    await cancelRun(app, unrelated.id);
    await cancelRun(app, cancelled.id);
    await Promise.resolve();
    expect(await notBefore(first.id)).toBe(deadline);
    expect(decision.calls).toBe(calls);
    expect(await mentionIdsFor(m.message_id)).toEqual([first.id]);
    const more = msg("@本人 我补一个截图说明", { thread_id: "omt_ingest" });
    await store([more]);
    expect((await queueMention(app, group, [more], "ou_owner"))?.id).toBe(first.id);
    expect(await mentionIdsFor(more.message_id)).toEqual([first.id]);

    await run(app.db, "update runs set status = 'done' where id = ?", done.id);
    await app.emit({ type: "run", runId: done.id, status: "done" });
    await vi.waitFor(async () => expect(await notBefore(first.id)).toBeLessThan(deadline));
    expect((await waitForRun(app, first.id)).output.triage).toMatchObject({ action: "ignore" });
    expect(decision.calls).toBe(calls + 1);
    expect((await getRun(app, newer.id)).status).toBe("queued");
    expect(await mentionIdsFor(m.message_id)).toEqual([first.id]);
    expect(JSON.parse((await one<{ message_ids: string }>(app.db, "select message_ids from reply_samples where id = ?", first.id))!.message_ids))
      .toEqual([m.message_id, more.message_id]);
    await cancelRun(app, newer.id);
  });

  it.each(["cancelled", "failed"])("does not miss an ingest %s before the mention is queued again", async (status) => {
    useDecision(true);
    decision.action = "ignore";
    const m = msg("@本人 这个配置在哪改？", { thread_id: `omt_ingest_${status}` });
    const pending = await futureIngest((await store([m])).id!);
    const first = (await queueMention(app, group, [m], "ou_owner"))!;
    const listener = async (e: AppEvent) => {
      if (e.type === "run-event" && e.runId === first.id && e.event.type === "status" && (e.event.data as { text: string }).text === "等这几条消息的整理结束") {
        await stopRun(app, pending.id, status === "failed" ? "整理失败" : undefined);
      }
    };
    app.events.on("event", listener);
    try {
      expect((await waitForRun(app, first.id)).output.triage).toMatchObject({ action: "ignore" });
      expect((await getRun(app, pending.id)).status).toBe(status);
      expect(await mentionIdsFor(m.message_id)).toEqual([first.id]);
    } finally {
      app.events.off("event", listener);
    }
  }, 10000);

  it("triages the original message after three minutes even if ingest is still queued", async () => {
    useDecision(true);
    decision.action = "ignore";
    const calls = decision.calls;
    const m = msg("@本人 怎么修改通知设置？", { thread_id: "omt_ingest_timeout" });
    const pending = await futureIngest((await store([m])).id!);
    const first = (await queueMention(app, group, [m], "ou_owner"))!;
    const deadline = await waitingOn(first.id, "ingest", 3);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(deadline - 60_000);
      // Let the queue see the new time without waiting for the worker's periodic tick.
      const unrelated = await futureIngest("unrelated");
      await Promise.resolve();
      expect((await getRun(app, first.id)).status).toBe("queued");
      expect(decision.calls).toBe(calls);
      expect(await mentionIdsFor(m.message_id)).toEqual([first.id]);

      vi.setSystemTime(deadline);
      await cancelRun(app, unrelated.id);
      const finished = await waitForRun(app, first.id);
      expect(finished.output.triage).toMatchObject({ action: "ignore" });
      expect(Object.values(finished.output.material as Record<string, string>).join("\n")).toContain("怎么修改通知设置");
      expect(decision.calls).toBe(calls + 1);
      expect((await getRun(app, pending.id)).status).toBe("queued");
      expect(await mentionIdsFor(m.message_id)).toEqual([first.id]);
    } finally {
      vi.useRealTimers();
      await cancelRun(app, pending.id);
    }
  }, 10000);

  it("旧做法下分诊只提醒时，通用模型另写一句要点放在标题里", async () => {
    app.config.firstLook.ladder = "legacy";
    useDecision(true);
    decision.action = "notify";
    const m = msg("@本人 周五下午评审，记得来", { thread_id: "omt_legacy_point" });
    await store([m]);
    const told = await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id);
    expect(told.output.triage).toMatchObject({ action: "notify", what: "约周五下午评审，要你到场" });
    expect((await reminded(told.id))!.title).toBe("小王 在「项目 A 讨论群」找你：约周五下午评审，要你到场");
  }, 60_000);

  it("the decision model triages: ignore, a short reminder, or a handling by the assistant; the triage is on the run", async () => {
    useDecision(true);
    decision.action = "ignore";
    const a = msg("@所有人 周五团建", { thread_id: "omt_a" });
    await store([a]);
    const ignored = await waitForRun(app, (await queueMention(app, group, [a], "ou_owner"))!.id);
    expect(ignored.quiet).toBe(true);
    expect(ignored.output.triage).toMatchObject({ action: "ignore", by: "决策模型" });
    expect(await notifiedBy(ignored.id)).toBeUndefined();
    const event = await one<{ data: string }>(app.db, "select data from run_events where run_id = ? and json_extract(data, '$.triage') is not null", ignored.id);
    expect(JSON.parse(event!.data).text).toContain("分诊：不用管");
    // What the decision model read: the message, who sent it, who could take it.
    const material = ignored.output.material as Record<string, string>;
    expect(Object.keys(material)).toEqual(expect.arrayContaining(["会话", "发送人", "可以交给", "现在"]));

    decision.action = "notify";
    const b = msg("@本人 周五下午评审，记得来", { thread_id: "omt_b" });
    await store([b]);
    const told = await waitForRun(app, (await queueMention(app, group, [b], "ou_owner"))!.id);
    // Not copied over at once: the owner was @-ed, Feishu told them. It waits; unanswered by then, it goes.
    expect(await notifiedBy(told.id)).toBeUndefined();
    expect(String(told.output.summary)).toContain("不再转一遍原话");
    const nudge = await nudgeOf(told.id);
    // With first look off, the title quotes the message and the card's button opens it.
    expect((await notifiedBy(nudge.id))!.title).toBe("小王 在「项目 A 讨论群」找你：@本人 周五下午评审，记得来");
    expect((await notifiedBy(nudge.id))!.body).toContain("周五下午评审，记得来");
    expect((await notifiedBy(nudge.id))!.body).toContain("还没回");
    expect((await notifiedBy(nudge.id))!.body).not.toContain("原消息");
    expect(JSON.parse((await notifiedBy(nudge.id))!.context).urgency).toBe("normal");
    expect(told.output.triage).toMatchObject({ action: "notify", what: "@本人 周五下午评审，记得来" });
    expect(told.output.handleRun).toBeUndefined();
    // Answered (or reacted to) meanwhile: nothing is sent.
    const b1 = msg("@勒 周五下午评审，会议室换了", { thread_id: "omt_b1" });
    await store([b1]);
    const seen = await waitForRun(app, (await queueMention(app, group, [b1], "ou_owner"))!.id);
    await store([msg("收到", { thread_id: "omt_b1", sender: { id: "ou_owner", name: "我", sender_type: "user" }, mentions: [], create_time: String(Date.now() + 1000) })]);
    const quiet = await nudgeOf(seen.id);
    expect(quiet.output.summary).toContain("不再提醒");
    expect(quiet.quiet).toBe(true);
    expect(await notifiedBy(quiet.id)).toBeUndefined();

    // “不用管” the judge was not sure of becomes a reminder, but not a ping: it waits for the day's summary.
    decision.action = "ignore";
    decision.sure = 0.5;
    const b2 = msg("@本人 这个先不用改了", { thread_id: "omt_b2" });
    await store([b2]);
    const unsure = await waitForRun(app, (await queueMention(app, group, [b2], "ou_owner"))!.id);
    expect(unsure.output.triage).toMatchObject({ action: "notify", unsure: true });
    expect(JSON.parse((await notifiedBy(unsure.id))!.context)).toMatchObject({ urgency: "later", held: 1 });
    expect(String(unsure.output.summary)).toContain("不单独推送");
    decision.sure = 0.8;

    decision.action = "handle";
    const c = msg("@勒 退款按什么口径算？", { thread_id: "omt_c" });
    await store([c]);
    const triaged = await waitForRun(app, (await queueMention(app, group, [c], "ou_owner"))!.id);
    const h = await handlingOf(triaged.id);
    expect(h.kind).toBe("agent");
    expect(h.input.spec).toBe("assistant");
    // The assistant as the owner, every space the owner can read, no coding or rules, nothing to post.
    expect(h.input.assistantScope).toMatchObject({ spaces: null, userId: OWNER, lark: { chats: [] } });
    expect((h.input.assistantScope as { denyTools: string[] }).denyTools).toEqual(expect.arrayContaining(["delegate_code", "save_rule", "run_agent"]));
    const done = await waitForRun(app, h.id);
    expect(done.status).toBe("done");
    // The title is the host's: who and where, then the point the handler handed in; the text is what it handed in.
    const n = (await notifiedBy(h.id))!;
    expect(n.title).toBe("小王 在「项目 A 讨论群」找你：退款按未发货行算，可以直接回");
    expect(n.body).toContain("（读了材料）");
    expect(n.body).not.toContain("原消息");
    expect(done.output.mentionResult).toMatchObject({ point: "退款按未发货行算，可以直接回" });
  }, 90000);

  it("a handling's tools: what the assistant reads with, without coding, rules or posting", async () => {
    const mention = { chatId: group.id, chatKind: "group", reply: "draft" } as MentionInfo;
    const task = await createRun(app, { userId: "owner", kind: "agent", title: "答复", lane: "c_mention", input: { mention }, notBefore: new Date(Date.now() + 86400_000).toISOString() });
    const prepare = (runId: string | null) => mentionTools(app, "owner", mention).then(addTools =>
      prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", spaces: null, denyTools: mentionDeniedTools(), addTools, userId: OWNER, runId, lark: { chats: [] } }));
    const ordinary = await toolContextForToken(app, (await prepare(null)).token);
    for (const name of ["mention_result", "reply_to_asker"]) expect(ordinary!.tools?.has(name)).toBe(false);
    const prep = await prepare(task.id);
    const tools = [...((await toolContextForToken(app, prep.token))!.tools ?? [])];
    // notify stays (an Agent 档案 may still call it): in a handling it is taken as the hand-in.
    expect(tools).toEqual(expect.arrayContaining(["search", "read_source", "list_items", "upsert_item", "mention_result", "notify", "stay_quiet", "reply_to_asker", "stage_reopen"]));
    for (const t of ["delegate_code", "save_rule", "set_chat_watch", "run_agent", "lark_write"]) expect(tools).not.toContain(t);
    expect(await mentionTools(app, "owner", { reply: "off" } as MentionInfo)).not.toContain("reply_to_asker");
    await cancelRun(app, task.id);
  });

  it.each([
    ["旧做法", "legacy", "约周五评审"],
    ["共用阶梯", "shared", "@本人 周五评审行吗"],
  ] as const)("%s下没有决策模型，由通用模型分诊，简短提醒的标题与记录的要点一致", async (_, ladder, what) => {
    app.config.firstLook.ladder = ladder;
    useDecision(false);
    app.config.agents.default = "triage-notify";
    const m = msg("@本人 周五评审行吗", { thread_id: `omt_g_${ladder}` });
    await store([m]);
    const r = await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id);
    expect(r.output.triage).toMatchObject({ action: "notify", what, by: "通用模型" });
    expect((await reminded(r.id))!.title).toBe(`小王 在「项目 A 讨论群」找你：${what}`);
    app.config.agents.default = "handle";
  }, 60_000);

  it("没有决策模型时按设置只提醒", async () => {
    useDecision(false);
    app.config.mentions.noDecision = "notify";
    const m2 = msg("@勒 看下这个", { thread_id: "omt_g2" });
    await store([m2]);
    const r2 = await waitForRun(app, (await queueMention(app, group, [m2], "ou_owner"))!.id);
    expect(r2.output.triage).toMatchObject({ action: "notify", by: "设置" });
    app.config.mentions.noDecision = "general";
  }, 60000);

  it("the short reminder goes out when the handling says nothing, fails or runs too long; not when it stays quiet", async () => {
    useDecision(true);
    decision.action = "handle";
    const go = async (profile: string, text: string, topic: string) => {
      app.config.agents.default = profile;
      const m = msg(text, { thread_id: topic });
      await store([m]);
      const t = await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id);
      // Each answer of the decision model on its own line, and where the handling is instead of its bare id.
      expect(t.output.summary).toMatch(/^\*\*分诊：交给主助手先查\*\*\n\n- 做法：先查再告诉本人/);
      expect(t.output.summary).toContain("“后续任务”");
      expect(t.output.summary).not.toContain(String(t.output.handleRun));
      return waitForRun(app, String(t.output.handleRun));
    };
    const quiet = await go("handle-quiet", "@勒 群公告：周五发版", "omt_q");
    expect(quiet.quiet).toBe(true);
    expect(await notifiedBy(quiet.id)).toBeUndefined();
    const silent = await go("handle-silent", "@勒 线上报错了，帮忙看下", "omt_s");
    expect((await notifiedBy(silent.id))!.body).toContain("线上报错了");
    const died = await go("handle-dies", "@勒 发布单要你审批", "omt_d");
    expect(died.status).toBe("failed");
    expect(died.error).toContain("已发出简短提醒");
    expect((await notifiedBy(died.id))!.body).toContain("发布单要你审批");
    app.config.mentions.timeoutMinutes = 0.05;
    const late = await go("handle-hangs", "@勒 能帮忙看下这个权限吗", "omt_h");
    expect(late.status).toBe("failed");
    expect(late.error).toContain("超过");
    expect((await notifiedBy(late.id))!.body).toContain("权限");
    app.config.mentions.timeoutMinutes = 10;
    app.config.agents.default = "handle";
  }, 120000);

  it("the same person in the same topic: no second triage, the handling carries on", async () => {
    useDecision(true);
    decision.action = "handle";
    const m = msg("@勒 退款单 123 怎么算？", { thread_id: "omt_f" });
    await store([m]);
    const first = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id)).id);
    await waitForRun(app, first.id);
    const calls = decision.calls;
    // Carrying on is not a new matter: today's handlings, even used up, are not touched.
    const used = (await mentionUsage(app, "owner")).handle;
    app.config.mentions.perDay.handle = used;
    const m2 = msg("@勒 补充：是部分发货的", { thread_id: "omt_f" });
    await store([m2]);
    const again = await waitForRun(app, (await queueMention(app, group, [m2], "ou_owner"))!.id);
    expect(decision.calls).toBe(calls);
    const next = await getRun(app, String(again.output.handleRun));
    expect(next.input.resumeFromRun).toBe(first.id);
    expect((await mentionUsage(app, "owner")).handle).toBe(used);
    // A new matter is what the allowance stops.
    const other = msg("@勒 另一件事：对账单今天能出吗？", { thread_id: "omt_g" });
    await store([other]);
    const capped = await waitForRun(app, (await queueMention(app, group, [other], "ou_owner"))!.id);
    expect(capped.output.handleRun).toBeUndefined();
    expect((await notifiedBy(capped.id))!.body).toContain(`交给助手查已到每天 ${used} 次的上限`);
    app.config.mentions.perDay.handle = 1000;
    await waitForRun(app, next.id);
  }, 90000);

  it("daily limits: past them, the short reminder", async () => {
    useDecision(true);
    const calls = decision.calls;
    app.config.mentions.perDay.triage = (await mentionUsage(app, "owner")).triage;
    const m = msg("@勒 有空吗", { thread_id: "omt_cap" });
    await store([m]);
    const r = await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id);
    expect(decision.calls).toBe(calls);
    const cap = app.config.mentions.perDay.triage;
    // How many, and where to change it.
    expect((await notifiedBy(r.id))!.body).toContain(`分诊已到每天 ${cap} 次的上限`);
    expect((await notifiedBy(r.id))!.body).toContain("#/settings?card=mentions");
    expect(r.output.summary).toContain("设置 → 代你回复 → 有人找你");
    app.config.mentions.perDay.triage = 80;
  }, 30000);

  it("the settings moved from lark.mentions to mentions (the old file is carried over)", () => {
    // This test's config.json still has them under lark.mentions.
    expect(app.config.mentions.enabled).toBe(true);
    expect((testLarkConfig(app) as Record<string, unknown>).mentions).toBeUndefined();
    const raw = { lark: { appId: "cli_x", mentions: { enabled: false, guidance: "小王找我的都提醒", reply: { group: "draft", p2p: "off", p2pVia: "signed" } } } };
    expect(moveOldSettings(raw)).toEqual({ lark: { appId: "cli_x" }, mentions: { enabled: false, guidance: "小王找我的都提醒", reply: { lark: { group: "draft", p2p: "off", p2pVia: "signed" } } } });
    // Already in the new place: the new one stands, the old one goes.
    expect(moveOldSettings({ lark: { mentions: { enabled: false } }, mentions: { enabled: true } })).toEqual({ lark: {}, mentions: { enabled: true } });
  });

  it("rules come first: a rule that fired on the message, whatever its actions, or waits on it, and this steps aside", async () => {
    useDecision(true);
    decision.action = "handle";
    const calls = decision.calls;
    // Only a notification, no agent: still the rule's.
    const told = await saveRule(app, { name: "被 @ 就通知", description: "有人 @ 我就通知我", enabled: true, conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "notify" }] });
    const a = msg("@勒 周会改到三点", { thread_id: "omt_rule1" });
    await store([a]);
    await dispatchRuleEvent(app, ruleEvent(a));
    const first = await waitForRun(app, (await queueMention(app, group, [a], "ou_owner"))!.id);
    expect(first.quiet).toBe(true);
    expect(first.output.summary).toContain("规则「被 @ 就通知」处理了");
    expect(decision.calls).toBe(calls);
    await deleteRule(app, told.id);

    // A rule waiting for someone to answer (longer than this waits): this steps aside meanwhile.
    const waits = await saveRule(app, { name: "十分钟没人回", description: "有人 @ 我，10 分钟没人回就交给助手", enabled: true, trigger: { event: "message", once: "event", waitMinutes: 10, unless: ["answered"] }, conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "agent", spec: "assistant", task: "先查", ownTopic: false, reply: "none" }] });
    const b = msg("@勒 退款口径？", { thread_id: "omt_rule2" });
    await store([b]);
    await dispatchRuleEvent(app, ruleEvent(b));
    const second = await waitForRun(app, (await queueMention(app, group, [b], "ou_owner"))!.id);
    expect(second.output.summary).toContain("规则「十分钟没人回」在等着处理");
    expect(decision.calls).toBe(calls);
    // Its wait ending with nothing done (the model said no): no longer the rule's.
    const since = new Date(Date.now() - 60_000).toISOString();
    expect(await ruleClaim(app, `lark:${b.message_id}`, "chat:oc_team", since)).toMatchObject({ waiting: true });
    await run(app.db, "update runs set status = 'done' where kind = 'rule-fire' and json_extract(input, '$.ruleId') = ?", waits.id);
    expect(await ruleClaim(app, `lark:${b.message_id}`, "chat:oc_team", since)).toBeNull();
    await deleteRule(app, waits.id);

    // A rule not matching the message is not a claim.
    const other = await saveRule(app, { name: "报警卡片", description: "报警卡片通知我", enabled: true, conditions: { field: "message.type", op: "equals", value: "interactive" }, judge: "code", actions: [{ type: "notify" }] });
    const c = msg("@勒 有空吗", { thread_id: "omt_rule3" });
    await store([c]);
    await dispatchRuleEvent(app, ruleEvent(c));
    expect(await ruleClaim(app, `lark:${c.message_id}`, "chat:oc_team", since)).toBeNull();
    await deleteRule(app, other.id);
  }, 60000);

  it("waits for the rules to finish judging the message, then wakes the same run", async () => {
    useDecision(true);
    decision.action = "ignore";
    const calls = decision.calls;
    const m = msg("@本人 看下这个", { thread_id: "omt_judging" });
    await store([m]);
    const key = `lark:${m.message_id}`;
    startJudging(key);
    const first = (await queueMention(app, group, [m], "ou_owner"))!;
    let deadline: number;
    try {
      deadline = await waitingOn(first.id, "rules", 8);
      expect(decision.calls).toBe(calls);
      expect(await mentionIdsFor(m.message_id)).toEqual([first.id]);
    } finally {
      await endJudging(app, key);
    }
    expect(await notBefore(first.id)).toBeLessThan(deadline);
    expect((await waitForRun(app, first.id)).output.triage).toMatchObject({ action: "ignore" });
    expect(decision.calls).toBe(calls + 1);
  }, 10000);

  registerReplyCases(fixture);
  registerHandlingCases(fixture);
});
