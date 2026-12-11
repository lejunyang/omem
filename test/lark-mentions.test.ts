import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareRun } from "../src/agents/runner.ts";
import { cancelRun, createRun, getRun, stopRun, waitForRun } from "../src/agents/runs.ts";
import type { AppEvent } from "../src/core/app.ts";
import { coldContext, releaseAll } from "../src/agents/sessions.ts";
import { getThread } from "../src/agents/threads.ts";
import { toolContextForToken } from "../src/agents/tools.ts";
import { setKey } from "../src/core/ai-keys.ts";
import { all, one, run } from "../src/core/db.ts";
import { setDecisionFetchForTests } from "../src/core/decision.ts";
import { notify } from "../src/core/notify.ts";
import { noteHandling as noteHandled } from "../src/core/handling.ts";
import { OWNER } from "../src/core/users.ts";
import { setLarkCliForTests } from "../src/channels/lark-cli.ts";
import { queueMention } from "../src/channels/lark-mentions.ts";
import { handedToMentions, mentionDeniedTools, mentionTools, mentionUsage, replyToAsker, type MentionInfo } from "../src/mentions/mentions.ts";
import { persistChatMessages, type LarkMessage } from "../src/channels/lark-messages.ts";
import { decideMentionReply, draftMentionReply } from "../src/channels/mention-reply.ts";
import { handleCardAction } from "../src/channels/lark-actions.ts";
import { mentionChannel } from "../src/mentions/channel.ts";
import { noteAsk, noteDraft, noteHandling, wrongDrafts } from "../src/mentions/reply-learn.ts";
import { replyRest } from "../src/mentions/reply-ladder.ts";
import { mentionLinks } from "../src/channels/mention-card.ts";
import { attachRuleReturns, returnFromRule } from "../src/mentions/rule-return.ts";
import { notificationCard } from "../src/channels/item-notification.ts";
import { askCard } from "../src/channels/lark-asks.ts";
import { answerAsk, getAsk } from "../src/agents/asks.ts";
import { setLarkClient } from "../src/channels/lark-send.ts";
import { moveOldSettings } from "../src/core/config.ts";
import { dispatchRuleEvent, forgetChatBots } from "../src/rules/engine.ts";
import { deleteRule, endJudging, recordFiring, ruleClaim, saveRule, startJudging } from "../src/rules/store.ts";
import type { RuleEvent } from "../src/rules/types.ts";
import { boot } from "../src/main.ts";
import { readyHome } from "./helpers.ts";
import { routeWatchedMessages } from "../src/channels/lark-watch.ts";
import { trackProblem } from "../src/channels/listen-problems.ts";

const fake = (id: string, env: Record<string, string>) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env });

describe("someone looking for the owner: free checks, a small triage, then maybe a handling", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-mention-"));
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      lark: { ownerOpenId: "ou_owner", appId: "cli_bot", mentions: { delayMinutes: 0 } },
      agents: {
        default: "handle",
        profiles: [
          fake("handle", { FAKE_MODE: "mention" }),
          fake("handle-quiet", { FAKE_MODE: "mention", FAKE_MENTION: "quiet" }),
          fake("handle-silent", { FAKE_MODE: "mention", FAKE_MENTION: "silent" }),
          fake("handle-reply", { FAKE_MODE: "mention", FAKE_REPLY: "按未发货的行算，已发货的不退。" }),
          fake("handle-reply-quiet", { FAKE_MODE: "mention", FAKE_MENTION: "quiet", FAKE_REPLY: "按未发货的行算。" }),
          fake("handle-track", {
            FAKE_MODE: "mention",
            FAKE_REPLY: "这条关系要值班同学清理，已经转给他们了。",
            FAKE_TRACK: JSON.stringify({ title: "小王的员工号解绑不了", state: "waiting", known: "关系残留在员工列表里", awaiting: "值班同学清理残留关系", done_when: "清理完，再查员工列表里没有这条关系", recheck_after: "2h" }),
            FAKE_TRACK_NEXT: JSON.stringify({ title: "小王的员工号解绑不了", state: "closed", conclusion: "值班同学清理完，小王确认能解绑了" }),
          }),
          fake("handle-plain", { FAKE_MODE: "mention", FAKE_MENTION: "plain" }),
          fake("handle-notify", { FAKE_MODE: "mention", FAKE_MENTION: "notify" }),
          fake("handle-later", { FAKE_MODE: "mention", FAKE_LATER: "1" }),
          fake("handle-decide", { FAKE_MODE: "mention", FAKE_REPLY: "收到，我来加。", FAKE_DECIDE: JSON.stringify({ question: "要把这批账号加回白名单，现在加吗？", options: [{ label: "现在加", then: "给这批账号加回白名单，加完在群里回一句" }, { label: "先不加" }] }) }),
          fake("look-decide", { FAKE_MODE: "mention", FAKE_LOOK_POINT: "周三上线要你点头", FAKE_LOOK_OPTIONS: JSON.stringify([{ label: "可以上", then: "回复对方周三可以上线" }, { label: "先不上" }]) }),
          fake("handle-dies", { FAKE_DIE: "1" }),
          fake("handle-hangs", { FAKE_STALL: "before" }),
          fake("triage-notify", { FAKE_MODE: "mention", FAKE_TRIAGE: '{"action":"notify","what":"约周五评审","handler":"assistant","urgency":"normal","canProgress":false,"reason":"只是约时间"}' }),
        ],
      },
      sessions: { mergeMs: 0 },
    }),
  );
  const { app, server } = await boot(readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(() => {
    setLarkCliForTests(null);
    setLarkClient(null);
    setDecisionFetchForTests(null);
    releaseAll();
    server.close();
  });

  // The decision model: answers per question, counted.
  const decision = { action: "handle", progress: 0.9, calls: 0, sure: 0.8 };
  const useDecision = (on: boolean) => {
    if (!on) {
      app.config.ai.decision = { provider: "", model: "", fallback: "general", gatekeeper: true };
      setDecisionFetchForTests(null);
      return;
    }
    app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai", backends: [] } as never];
    app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
    setKey(home, "d", "key-1");
    setDecisionFetchForTests((async (_url: string, init: RequestInit) => {
      decision.calls++;
      const q = JSON.parse(String(init.body)).questions[0];
      if (q.type === "predicate") return new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability: decision.progress }] }));
      const values = (q.choices as { value: string }[]).map((c) => c.value);
      const choice = values.includes("ignore") ? decision.action : "assistant";
      const sure = values.includes("ignore") ? decision.sure : 0.8;
      return new Response(JSON.stringify({ answers: [{ type: "choice", name: "q", choice, probabilities: values.map((v) => ({ value: v, probability: v === choice ? sure : (1 - sure) / 2 })) }] }));
    }) as unknown as typeof fetch);
  };

  const read = new Set<string>();
  const recalled = new Set<string>();
  const cli: string[][] = [];
  let botIn = false;
  const sent: { to: string; content: string; inThread?: boolean }[] = [];
  beforeEach(() => {
    cli.length = 0;
    sent.length = 0;
    setLarkCliForTests(async (args) => {
      cli.push(args);
      if (args.includes("+messages-read-status")) {
        const ids = args[args.indexOf("--message-ids") + 1].split(",");
        return { data: { items: ids.map((id) => ({ message_id: id, is_read: read.has(id) })) } };
      }
      if (args.includes("+messages-mget")) {
        const ids = args[args.indexOf("--message-ids") + 1].split(",");
        return { data: { messages: ids.map((id) => ({ message_id: id, chat_id: "oc_team", msg_type: "text", content: "", deleted: recalled.has(id) })) } };
      }
      if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
      if (args.includes("+chat-members-list")) return { data: { bots: botIn ? [{ app_id: "cli_bot", name: "omem" }] : [] } };
      if (args.includes("chat.members")) { botIn = true; return { data: {} }; }
      if (args.includes("+chat-create")) return { data: { chat_id: `oc_made${cli.length}` } };
      if (args.includes("+messages-send")) return { data: { message_id: "om_signed" } };
      return { data: { messages: [] } };
    });
    setLarkClient({ im: { message: {
      create: async ({ data }: any) => { sent.push({ to: data.receive_id, content: data.content }); return { code: 0, data: { message_id: `om_bot${sent.length}`, chat_id: data.receive_id } }; },
      reply: async ({ path, data }: any) => { sent.push({ to: `reply:${path.message_id}`, content: data.content, inThread: data.reply_in_thread }); return { code: 0, data: { message_id: `om_bot${sent.length}`, thread_id: "omt_new" } }; },
      patch: async ({ path, data }: any) => { sent.push({ to: `patch:${path.message_id}`, content: data.content }); return { code: 0, data: {} }; },
    } } } as never);
  });

  let seq = 0;
  const msg = (text: string, over: Partial<LarkMessage> = {}): LarkMessage => ({
    message_id: `om_m${++seq}`,
    chat_id: "oc_team",
    msg_type: "text",
    content: text,
    create_time: String(Date.now()),
    sender: { id: "ou_wang", name: "小王", sender_type: "user" },
    mentions: [{ id: "ou_owner" }],
    ...over,
  });
  const store = (messages: LarkMessage[], chatId = "oc_team") => persistChatMessages(app, { chatId, spaceId: "personal", name: chatId === "oc_team" ? "项目 A 讨论群" : "小王", messages, owner: "ou_owner" });
  const group = { id: "oc_team", name: "项目 A 讨论群", kind: "group" as const };
  const handlingOf = (mentionRun: string) => getRun(app, String(getRun(app, mentionRun).output.handleRun));
  const notBefore = (id: string) => Date.parse(one<{ not_before: string }>(app.db, "select not_before from runs where id = ?", id)!.not_before);
  const waitingOn = (id: string, kind: string, minutes: number) => vi.waitFor(() => {
    const r = getRun(app, id);
    expect(r.status).toBe("queued");
    expect(r.input.wait).toMatchObject({ kind });
    expect(notBefore(id)).toBe(Number(r.input.waitStartedAt) + minutes * 60_000);
    return notBefore(id);
  }, { timeout: 5000 });
  const mentionIdsFor = (messageId: string) => all<{ id: string }>(app.db, `select runs.id from runs, json_each(runs.input, '$.messageIds') m
    where kind = 'mention' and m.value = ?`, messageId).map((row) => row.id);
  const futureIngest = (source: string) => createRun(app, { kind: "ingest", title: "整理新材料", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString(), input: { sourceIds: [source] } });
  const notifiedBy = (runId: string) => one<{ title: string; body: string; context: string }>(app.db, "select title, body, context from notifications where json_extract(context, '$.runId') = ?", runId);
  /** A handling that never starts, to try replies on. */
  const handling = (over: Partial<MentionInfo> = {}) => {
    const m = msg("@勒 这周能上线吗？", over.chatKind === "p2p" ? { chat_id: over.chatId, mentions: [] } : {});
    store([m], over.chatId ?? "oc_team");
    const mention: MentionInfo = { from: "r_x", chatId: "oc_team", chatName: "项目 A 讨论群", chatKind: "group", topicId: null, messageIds: [m.message_id], lastMessageId: m.message_id, senderId: "ou_wang", senderName: "小王", refs: [], reply: "auto", urgency: "normal", what: "问上线时间", ...over };
    return createRun(app, { kind: "agent", title: "试回复", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString(), input: { spec: "assistant", task: "", mention } }).id;
  };

  it("picks people @-ing the owner (or writing one-to-one), once each, one waiting run per topic", async () => {
    app.config.mentions.delayMinutes = 30;
    const at = msg("@勒 退款按什么口径算？");
    const notMe = msg("大家看下这个", { mentions: [{ id: "ou_li" }] });
    const bot = msg("值班提醒 @勒", { sender: { id: "cli_other", name: "值班机器人", sender_type: "app" } });
    const own = msg("我看看", { sender: { id: "ou_owner", name: "我", sender_type: "user" } });
    const old = msg("上周的事 @勒", { create_time: String(Date.now() - 2 * 86400_000) });
    const inTopic = msg("@勒 话题里另一件事", { thread_id: "omt_1" });
    store([at, notMe, bot, own, old, inTopic]);
    const r = queueMention(app, group, [at, notMe, bot, own, old, inTopic], "ou_owner")!;
    const runs = all<{ id: string; input: string; lane: string }>(app.db, "select id, input, lane from runs where kind = 'mention' and status = 'queued'");
    expect(runs).toHaveLength(2);
    expect(runs.map((x) => JSON.parse(x.input).messageIds).flat().sort()).toEqual([at.message_id, inTopic.message_id].sort());
    expect(queueMention(app, group, [at], "ou_owner")).toBeNull();
    const more = msg("@勒 还有运费怎么退？");
    store([more]);
    const merged = queueMention(app, group, [more], "ou_owner")!;
    expect(getRun(app, merged.id).input.messageIds).toEqual([at.message_id, more.message_id]);
    expect(r.kind).toBe("mention");
    const sourceId = one<{ source_id: string }>(app.db, "select source_id from lark_messages where message_id = ?", at.message_id)!.source_id;
    expect(handedToMentions(app, [sourceId]).length).toBeGreaterThanOrEqual(2);
    const p2p = msg("在吗，问个事", { chat_id: "oc_p2p", mentions: [] });
    store([p2p], "oc_p2p");
    expect(queueMention(app, { id: "oc_p2p", name: "小王", kind: "p2p" }, [p2p], "ou_owner")).not.toBeNull();
    app.config.mentions.p2p = false;
    expect(queueMention(app, { id: "oc_p2p", name: "小王", kind: "p2p" }, [msg("在吗", { chat_id: "oc_p2p", mentions: [] })], "ou_owner")).toBeNull();
    app.config.mentions.p2p = true;
    app.config.mentions.enabled = false;
    expect(queueMention(app, group, [msg("@勒 再问一次")], "ou_owner")).toBeNull();
    app.config.mentions.enabled = true;
    run(app.db, "update runs set status = 'cancelled' where kind = 'mention' and status = 'queued'");
    app.config.mentions.delayMinutes = 0;
  });

  it("a message the owner already read costs no model call", async () => {
    useDecision(true);
    const calls = decision.calls;
    const m = msg("@勒 这个接口谁负责？", { thread_id: "omt_read" });
    store([m]);
    read.add(m.message_id);
    const done = await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id);
    expect(done.quiet).toBe(true);
    expect(decision.calls).toBe(calls);
  }, 30000);

  it("a 关注 or persistent follow that already told the owner or answered there: no triage, no second reminder; one still looking is waited for", async () => {
    useDecision(true);
    const calls = decision.calls;
    const m = msg("@勒 回退残留要不要现在清退？", { thread_id: "omt_told" });
    store([m]);
    noteHandled(app, { event: m.message_id, actor: "watch", decision: "drafted", by: "ctx_demo", reason: "帮你回复给本人看了" });
    const done = await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id);
    expect(done.quiet).toBe(true);
    expect(String(done.output.summary)).toContain("已经告诉你了");
    expect(decision.calls).toBe(calls);
    // A persistent follow of the chat claimed the next one and is still looking: this waits for it.
    const n = msg("@勒 还有一个账号也占着", { thread_id: "omt_follow" });
    store([n]);
    run(app.db, "insert into situation_instances(id,context_id,user_id,item_id,conversation_id,space_id,title,status,started_at,window_until,current,chat_id) values('sit_demo','ctx_follow','owner','i_follow','c_follow','personal','值班','active',?,?,'','oc_team')", new Date().toISOString(), new Date(Date.now() + 86400_000).toISOString());
    run(app.db, "insert into rule_handled(rule_id,key,at) values('situation:ctx_follow',?,?)", `lark:${n.message_id}`, new Date().toISOString());
    const look = createRun(app, { kind: "first-look", title: "先看", lane: "c_follow", input: {}, notBefore: new Date(Date.now() + 86400_000).toISOString() });
    const waiting = queueMention(app, group, [n], "ou_owner")!.id;
    await vi.waitFor(() => expect(getRun(app, waiting).input.wait).toMatchObject({ kind: "follow", keys: [n.message_id] }), { timeout: 10000 });
    cancelRun(app, look.id);
    cancelRun(app, waiting);
  }, 30000);

  it("a message its sender recalled meanwhile: no triage, no reminder; of two, only the one still there is asked about", async () => {
    useDecision(true);
    const calls = decision.calls;
    const gone = msg("@勒 13800000000", { thread_id: "omt_recalled" });
    store([gone]);
    recalled.add(gone.message_id);
    const done = await waitForRun(app, queueMention(app, group, [gone], "ou_owner")!.id);
    expect(done.quiet).toBe(true);
    expect(getRun(app, done.id).output.summary).toBe("对方已经撤回了消息，不用提醒");
    expect(decision.calls).toBe(calls);
    expect(notifiedBy(done.id)).toBeUndefined();
    expect(one(app.db, "select 1 from notifications where body like '%13800000000%'")).toBeUndefined();

    const kept = msg("@勒 这个开关今天能打开吗？", { thread_id: "omt_half" }), taken = msg("@勒 发错了", { thread_id: "omt_half" });
    store([kept, taken]);
    recalled.add(taken.message_id);
    decision.action = "notify";
    const half = queueMention(app, group, [kept, taken], "ou_owner")!;
    await waitForRun(app, half.id);
    const told = notifiedBy(half.id)!;
    expect(told.body).toContain("这个开关今天能打开吗");
    expect(told.body).not.toContain("发错了");
  }, 30000);

  it("wakes the same mention when its pending ingest runs end, ignoring later batches on the same source", async () => {
    useDecision(true);
    decision.action = "ignore";
    const calls = decision.calls;
    const m = msg("@本人 这个配置在哪改？", { thread_id: "omt_ingest" });
    const source = store([m]).id!;
    const cancelled = futureIngest(source);
    const done = futureIngest(source);
    const unrelated = futureIngest("unrelated");
    const first = queueMention(app, group, [m], "ou_owner")!;
    const deadline = await waitingOn(first.id, "ingest", 3);
    const newer = futureIngest(source);
    expect(newer.createdAt > String(getRun(app, first.id).input.ingestBy)).toBe(true);

    cancelRun(app, unrelated.id);
    cancelRun(app, cancelled.id);
    await Promise.resolve();
    expect(notBefore(first.id)).toBe(deadline);
    expect(decision.calls).toBe(calls);
    expect(mentionIdsFor(m.message_id)).toEqual([first.id]);
    const more = msg("@本人 我补一个截图说明", { thread_id: "omt_ingest" });
    store([more]);
    expect(queueMention(app, group, [more], "ou_owner")?.id).toBe(first.id);
    expect(mentionIdsFor(more.message_id)).toEqual([first.id]);

    run(app.db, "update runs set status = 'done' where id = ?", done.id);
    app.emit({ type: "run", runId: done.id, status: "done" });
    await vi.waitFor(() => expect(notBefore(first.id)).toBeLessThan(deadline));
    expect((await waitForRun(app, first.id)).output.triage).toMatchObject({ action: "ignore" });
    expect(decision.calls).toBe(calls + 1);
    expect(getRun(app, newer.id).status).toBe("queued");
    expect(mentionIdsFor(m.message_id)).toEqual([first.id]);
    expect(JSON.parse(one<{ message_ids: string }>(app.db, "select message_ids from reply_samples where id = ?", first.id)!.message_ids))
      .toEqual([m.message_id, more.message_id]);
    cancelRun(app, newer.id);
  });

  it.each(["cancelled", "failed"])("does not miss an ingest %s before the mention is queued again", async (status) => {
    useDecision(true);
    decision.action = "ignore";
    const m = msg("@本人 这个配置在哪改？", { thread_id: `omt_ingest_${status}` });
    const pending = futureIngest(store([m]).id!);
    const first = queueMention(app, group, [m], "ou_owner")!;
    const listener = (e: AppEvent) => {
      if (e.type === "run-event" && e.runId === first.id && e.event.type === "status" && (e.event.data as { text: string }).text === "等这几条消息的整理结束") {
        stopRun(app, pending.id, status === "failed" ? "整理失败" : undefined);
      }
    };
    app.events.on("event", listener);
    try {
      expect((await waitForRun(app, first.id)).output.triage).toMatchObject({ action: "ignore" });
      expect(getRun(app, pending.id).status).toBe(status);
      expect(mentionIdsFor(m.message_id)).toEqual([first.id]);
    } finally {
      app.events.off("event", listener);
    }
  }, 10000);

  it("triages the original message after three minutes even if ingest is still queued", async () => {
    useDecision(true);
    decision.action = "ignore";
    const calls = decision.calls;
    const m = msg("@本人 怎么修改通知设置？", { thread_id: "omt_ingest_timeout" });
    const pending = futureIngest(store([m]).id!);
    const first = queueMention(app, group, [m], "ou_owner")!;
    const deadline = await waitingOn(first.id, "ingest", 3);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(deadline - 60_000);
      // Let the queue see the new time without waiting for the worker's periodic tick.
      const unrelated = futureIngest("unrelated");
      await Promise.resolve();
      expect(getRun(app, first.id).status).toBe("queued");
      expect(decision.calls).toBe(calls);
      expect(mentionIdsFor(m.message_id)).toEqual([first.id]);

      vi.setSystemTime(deadline);
      cancelRun(app, unrelated.id);
      const finished = await waitForRun(app, first.id);
      expect(finished.output.triage).toMatchObject({ action: "ignore" });
      expect(Object.values(finished.output.material as Record<string, string>).join("\n")).toContain("怎么修改通知设置");
      expect(decision.calls).toBe(calls + 1);
      expect(getRun(app, pending.id).status).toBe("queued");
      expect(mentionIdsFor(m.message_id)).toEqual([first.id]);
    } finally {
      vi.useRealTimers();
      cancelRun(app, pending.id);
    }
  }, 10000);

  it("the decision model triages: ignore, a short reminder, or a handling by the assistant; the triage is on the run", async () => {
    useDecision(true);
    decision.action = "ignore";
    const a = msg("@所有人 周五团建", { thread_id: "omt_a" });
    store([a]);
    const ignored = await waitForRun(app, queueMention(app, group, [a], "ou_owner")!.id);
    expect(ignored.quiet).toBe(true);
    expect(ignored.output.triage).toMatchObject({ action: "ignore", by: "决策模型" });
    expect(notifiedBy(ignored.id)).toBeUndefined();
    const event = one<{ data: string }>(app.db, "select data from run_events where run_id = ? and json_extract(data, '$.triage') is not null", ignored.id);
    expect(JSON.parse(event!.data).text).toContain("分诊：不用管");
    // What the decision model read: the message, who sent it, who could take it.
    const material = ignored.output.material as Record<string, string>;
    expect(Object.keys(material)).toEqual(expect.arrayContaining(["会话", "发送人", "可以交给", "现在"]));

    decision.action = "notify";
    const b = msg("@勒 周五下午评审，记得来", { thread_id: "omt_b" });
    store([b]);
    const told = await waitForRun(app, queueMention(app, group, [b], "ou_owner")!.id);
    // The title says what is wanted of the owner (the general model's sentence: a decision model does not write);
    // the body is what they wrote, without a link of its own (the card's button opens the message).
    expect(notifiedBy(told.id)!.title).toBe("小王 在「项目 A 讨论群」找你：约周五下午评审，要你到场");
    expect(notifiedBy(told.id)!.body).toContain("周五下午评审，记得来");
    expect(notifiedBy(told.id)!.body).not.toContain("原消息");
    expect(JSON.parse(notifiedBy(told.id)!.context).urgency).toBe("normal");
    expect(told.output.triage).toMatchObject({ action: "notify", what: "约周五下午评审，要你到场" });
    expect(told.output.handleRun).toBeUndefined();

    // “不用管” the judge was not sure of becomes a reminder, but not a ping: it waits for the day's summary.
    decision.action = "ignore";
    decision.sure = 0.5;
    const b2 = msg("@本人 这个先不用改了", { thread_id: "omt_b2" });
    store([b2]);
    const unsure = await waitForRun(app, queueMention(app, group, [b2], "ou_owner")!.id);
    expect(unsure.output.triage).toMatchObject({ action: "notify", unsure: true });
    expect(JSON.parse(notifiedBy(unsure.id)!.context)).toMatchObject({ urgency: "later", held: 1 });
    expect(String(unsure.output.summary)).toContain("不单独推送");
    decision.sure = 0.8;

    decision.action = "handle";
    const c = msg("@勒 退款按什么口径算？", { thread_id: "omt_c" });
    store([c]);
    const triaged = await waitForRun(app, queueMention(app, group, [c], "ou_owner")!.id);
    const h = handlingOf(triaged.id);
    expect(h.kind).toBe("agent");
    expect(h.input.spec).toBe("assistant");
    // The assistant as the owner, every space the owner can read, no coding or rules, nothing to post.
    expect(h.input.assistantScope).toMatchObject({ spaces: null, userId: OWNER, lark: { chats: [] } });
    expect((h.input.assistantScope as { denyTools: string[] }).denyTools).toEqual(expect.arrayContaining(["delegate_code", "save_rule", "run_agent"]));
    const done = await waitForRun(app, h.id);
    expect(done.status).toBe("done");
    // The title is the host's: who and where, then the point the handler handed in; the text is what it handed in.
    const n = notifiedBy(h.id)!;
    expect(n.title).toBe("小王 在「项目 A 讨论群」找你：退款按未发货行算，可以直接回");
    expect(n.body).toContain("（读了材料）");
    expect(n.body).not.toContain("原消息");
    expect(done.output.mentionResult).toMatchObject({ point: "退款按未发货行算，可以直接回" });
  }, 90000);

  it("a handling's tools: what the assistant reads with, without coding, rules or posting", () => {
    const prep = prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", spaces: null, denyTools: mentionDeniedTools(), addTools: mentionTools({ reply: "draft" } as MentionInfo), userId: OWNER, runId: null, lark: { chats: [] } });
    const tools = [...(toolContextForToken(app, prep.token)!.tools ?? [])];
    // notify stays (an Agent 档案 may still call it): in a handling it is taken as the hand-in.
    expect(tools).toEqual(expect.arrayContaining(["search", "read_source", "list_items", "upsert_item", "mention_result", "notify", "stay_quiet", "reply_to_asker", "stage_reopen"]));
    for (const t of ["delegate_code", "save_rule", "set_chat_watch", "run_agent", "lark_write"]) expect(tools).not.toContain(t);
    expect(mentionTools({ reply: "off" } as MentionInfo)).not.toContain("reply_to_asker");
  });

  it("without a decision model: the general model triages, or the setting's fixed answer", async () => {
    useDecision(false);
    app.config.agents.default = "triage-notify";
    const m = msg("@勒 周五评审行吗", { thread_id: "omt_g" });
    store([m]);
    const r = await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id);
    expect(r.output.triage).toMatchObject({ action: "notify", what: "约周五评审", by: "通用模型" });
    expect(notifiedBy(r.id)!.title).toBe("小王 在「项目 A 讨论群」找你：约周五评审");
    app.config.agents.default = "handle";
    app.config.mentions.noDecision = "notify";
    const m2 = msg("@勒 看下这个", { thread_id: "omt_g2" });
    store([m2]);
    const r2 = await waitForRun(app, queueMention(app, group, [m2], "ou_owner")!.id);
    expect(r2.output.triage).toMatchObject({ action: "notify", by: "设置" });
    app.config.mentions.noDecision = "general";
  }, 60000);

  it("the short reminder goes out when the handling says nothing, fails or runs too long; not when it stays quiet", async () => {
    useDecision(true);
    decision.action = "handle";
    const go = async (profile: string, text: string, topic: string) => {
      app.config.agents.default = profile;
      const m = msg(text, { thread_id: topic });
      store([m]);
      const t = await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id);
      // Each answer of the decision model on its own line, and where the handling is instead of its bare id.
      expect(t.output.summary).toMatch(/^\*\*分诊：交给主助手先查\*\*\n\n- 做法：先查再告诉本人/);
      expect(t.output.summary).toContain("“后续任务”");
      expect(t.output.summary).not.toContain(String(t.output.handleRun));
      return waitForRun(app, String(t.output.handleRun));
    };
    const quiet = await go("handle-quiet", "@勒 群公告：周五发版", "omt_q");
    expect(quiet.quiet).toBe(true);
    expect(notifiedBy(quiet.id)).toBeUndefined();
    const silent = await go("handle-silent", "@勒 线上报错了，帮忙看下", "omt_s");
    expect(notifiedBy(silent.id)!.body).toContain("线上报错了");
    const died = await go("handle-dies", "@勒 发布单要你审批", "omt_d");
    expect(died.status).toBe("failed");
    expect(died.error).toContain("已发出简短提醒");
    expect(notifiedBy(died.id)!.body).toContain("发布单要你审批");
    app.config.mentions.timeoutMinutes = 0.05;
    const late = await go("handle-hangs", "@勒 能帮忙看下这个权限吗", "omt_h");
    expect(late.status).toBe("failed");
    expect(late.error).toContain("超过");
    expect(notifiedBy(late.id)!.body).toContain("权限");
    app.config.mentions.timeoutMinutes = 10;
    app.config.agents.default = "handle";
  }, 120000);

  it("the same person in the same topic: no second triage, the handling carries on", async () => {
    useDecision(true);
    decision.action = "handle";
    const m = msg("@勒 退款单 123 怎么算？", { thread_id: "omt_f" });
    store([m]);
    const first = handlingOf((await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id)).id);
    await waitForRun(app, first.id);
    const calls = decision.calls;
    // Carrying on is not a new matter: today's handlings, even used up, are not touched.
    const used = mentionUsage(app).handle;
    app.config.mentions.perDay.handle = used;
    const m2 = msg("@勒 补充：是部分发货的", { thread_id: "omt_f" });
    store([m2]);
    const again = await waitForRun(app, queueMention(app, group, [m2], "ou_owner")!.id);
    expect(decision.calls).toBe(calls);
    const next = getRun(app, String(again.output.handleRun));
    expect(next.input.resumeFromRun).toBe(first.id);
    expect(mentionUsage(app).handle).toBe(used);
    // A new matter is what the allowance stops.
    const other = msg("@勒 另一件事：对账单今天能出吗？", { thread_id: "omt_g" });
    store([other]);
    const capped = await waitForRun(app, queueMention(app, group, [other], "ou_owner")!.id);
    expect(capped.output.handleRun).toBeUndefined();
    expect(notifiedBy(capped.id)!.body).toContain(`交给助手查已到每天 ${used} 次的上限`);
    app.config.mentions.perDay.handle = 1000;
    await waitForRun(app, next.id);
  }, 90000);

  it("daily limits: past them, the short reminder", async () => {
    useDecision(true);
    const calls = decision.calls;
    app.config.mentions.perDay.triage = mentionUsage(app).triage;
    const m = msg("@勒 有空吗", { thread_id: "omt_cap" });
    store([m]);
    const r = await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id);
    expect(decision.calls).toBe(calls);
    const cap = app.config.mentions.perDay.triage;
    // How many, and where to change it.
    expect(notifiedBy(r.id)!.body).toContain(`分诊已到每天 ${cap} 次的上限`);
    expect(notifiedBy(r.id)!.body).toContain("#/settings?card=mentions");
    expect(r.output.summary).toContain("设置 → 代你回复 → 有人找你");
    app.config.mentions.perDay.triage = 80;
  }, 30000);

  it("the settings moved from lark.mentions to mentions (the old file is carried over)", () => {
    // This test's config.json still has them under lark.mentions.
    expect(app.config.mentions.enabled).toBe(true);
    expect((app.config.lark as Record<string, unknown>).mentions).toBeUndefined();
    const raw = { lark: { appId: "cli_x", mentions: { enabled: false, guidance: "小王找我的都提醒", reply: { group: "draft", p2p: "off", p2pVia: "signed" } } } };
    expect(moveOldSettings(raw)).toEqual({ lark: { appId: "cli_x" }, mentions: { enabled: false, guidance: "小王找我的都提醒", reply: { lark: { group: "draft", p2p: "off", p2pVia: "signed" } } } });
    // Already in the new place: the new one stands, the old one goes.
    expect(moveOldSettings({ lark: { mentions: { enabled: false } }, mentions: { enabled: true } })).toEqual({ lark: {}, mentions: { enabled: true } });
  });

  const ruleEvent = (m: LarkMessage): RuleEvent => ({
    key: `lark:${m.message_id}`,
    kind: "message",
    at: new Date().toISOString(),
    chat: group,
    sender: { id: m.sender!.id, name: m.sender!.name!, kind: "user" },
    message: { id: m.message_id, text: String(m.content), type: "text", mentionsOwner: true, mentionsBot: false, topicId: m.thread_id ?? null, cardTitle: null },
    via: "test",
  });

  it("rules come first: a rule that fired on the message, whatever its actions, or waits on it, and this steps aside", async () => {
    useDecision(true);
    decision.action = "handle";
    const calls = decision.calls;
    // Only a notification, no agent: still the rule's.
    const told = saveRule(app, { name: "被 @ 就通知", description: "有人 @ 我就通知我", enabled: true, conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "notify" }] });
    const a = msg("@勒 周会改到三点", { thread_id: "omt_rule1" });
    store([a]);
    await dispatchRuleEvent(app, ruleEvent(a));
    const first = await waitForRun(app, queueMention(app, group, [a], "ou_owner")!.id);
    expect(first.quiet).toBe(true);
    expect(first.output.summary).toContain("规则「被 @ 就通知」处理了");
    expect(decision.calls).toBe(calls);
    deleteRule(app, told.id);

    // A rule waiting for someone to answer (longer than this waits): this steps aside meanwhile.
    const waits = saveRule(app, { name: "十分钟没人回", description: "有人 @ 我，10 分钟没人回就交给助手", enabled: true, trigger: { event: "message", once: "event", waitMinutes: 10, unless: ["answered"] }, conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "agent", spec: "assistant", task: "先查", ownTopic: false, reply: "none" }] });
    const b = msg("@勒 退款口径？", { thread_id: "omt_rule2" });
    store([b]);
    await dispatchRuleEvent(app, ruleEvent(b));
    const second = await waitForRun(app, queueMention(app, group, [b], "ou_owner")!.id);
    expect(second.output.summary).toContain("规则「十分钟没人回」在等着处理");
    expect(decision.calls).toBe(calls);
    // Its wait ending with nothing done (the model said no): no longer the rule's.
    const since = new Date(Date.now() - 60_000).toISOString();
    expect(ruleClaim(app, `lark:${b.message_id}`, "chat:oc_team", since)).toMatchObject({ waiting: true });
    run(app.db, "update runs set status = 'done' where kind = 'rule-fire' and json_extract(input, '$.ruleId') = ?", waits.id);
    expect(ruleClaim(app, `lark:${b.message_id}`, "chat:oc_team", since)).toBeNull();
    deleteRule(app, waits.id);

    // A rule not matching the message is not a claim.
    const other = saveRule(app, { name: "报警卡片", description: "报警卡片通知我", enabled: true, conditions: { field: "message.type", op: "equals", value: "interactive" }, judge: "code", actions: [{ type: "notify" }] });
    const c = msg("@勒 有空吗", { thread_id: "omt_rule3" });
    store([c]);
    await dispatchRuleEvent(app, ruleEvent(c));
    expect(ruleClaim(app, `lark:${c.message_id}`, "chat:oc_team", since)).toBeNull();
    deleteRule(app, other.id);
  }, 60000);

  it("waits for the rules to finish judging the message, then wakes the same run", async () => {
    useDecision(true);
    decision.action = "ignore";
    const calls = decision.calls;
    const m = msg("@本人 看下这个", { thread_id: "omt_judging" });
    store([m]);
    const key = `lark:${m.message_id}`;
    startJudging(key);
    const first = queueMention(app, group, [m], "ou_owner")!;
    let deadline: number;
    try {
      deadline = await waitingOn(first.id, "rules", 8);
      expect(decision.calls).toBe(calls);
      expect(mentionIdsFor(m.message_id)).toEqual([first.id]);
    } finally {
      endJudging(app, key);
    }
    expect(notBefore(first.id)).toBeLessThan(deadline);
    expect((await waitForRun(app, first.id)).output.triage).toMatchObject({ action: "ignore" });
    expect(decision.calls).toBe(calls + 1);
  }, 10000);

  it("answering the asker: off refuses; in a group the bot replies in the topic, brought in when missing; audited", async () => {
    app.config.lark.enabled = true;
    await expect(replyToAsker(app, handling({ reply: "off" }), "好的")).rejects.toThrow(/没有打开/);
    botIn = false;
    forgetChatBots("oc_team");
    const id = handling({ reply: "auto" });
    expect(await replyToAsker(app, id, "周四可以上线。")).toContain("已回复对方");
    expect(cli.some((a) => a.includes("chat.members"))).toBe(true);
    expect(sent[0]).toMatchObject({ to: `reply:${(getRun(app, id).input.mention as MentionInfo).lastMessageId}`, inThread: true });
    expect(sent[0].content).toContain("周四可以上线");
    expect(getRun(app, id).output.mentionReply).toMatchObject({ via: "group", by: "auto" });
    expect(one(app.db, "select 1 from audit_events where action = 'lark.mention-reply' and json_extract(detail, '$.runId') = ?", id)).toBeTruthy();
    await expect(replyToAsker(app, id, "再说一次")).rejects.toThrow(/已经回复过/);
    // The bot is there now: no invitation.
    cli.length = 0;
    await replyToAsker(app, handling({ reply: "auto" }), "好的");
    expect(cli.some((a) => a.includes("chat.members"))).toBe(false);
  });

  it("a private chat: a group of the owner, them and the bot (made once), or the owner's own signed reply", async () => {
    app.config.lark.enabled = true;
    const p2p = { chatId: "oc_p2p2", chatKind: "p2p" as const, chatName: "小王", reply: "auto" as const };
    app.config.mentions.reply.lark.p2pVia = "group";
    await replyToAsker(app, handling(p2p), "我看一下");
    await replyToAsker(app, handling(p2p), "看完了");
    expect(cli.filter((a) => a.includes("+chat-create"))).toHaveLength(1);
    expect(sent.every((s) => s.to.startsWith("oc_made"))).toBe(true);
    // The reply is kept in the new group's conversation: someone carrying on there (a fresh session) sees it.
    await vi.waitFor(() => expect(one(app.db, "select 1 from messages m join conversations c on c.id = m.conversation_id where c.external_id like 'oc_made%' and m.role = 'assistant' and m.text like '%看完了%'")).toBeTruthy());
    const conv = one<{ id: string }>(app.db, "select m.conversation_id id from messages m join conversations c on c.id = m.conversation_id where c.external_id like 'oc_made%' and m.text like '%看完了%'")!.id;
    expect(coldContext(app, getThread(app, conv), undefined, [], false)).toContain("看完了");
    app.config.mentions.reply.lark.p2pVia = "signed";
    const id = handling(p2p);
    await replyToAsker(app, id, "下午给你结论");
    const send = cli.find((a) => a.includes("+messages-send"))!;
    expect(send).toEqual(expect.arrayContaining(["--as", "user", "--chat-id", "oc_p2p2"]));
    expect(send[send.indexOf("--markdown") + 1]).toContain(app.config.lark.commands.signature);
    expect(getRun(app, id).output.mentionReply).toMatchObject({ via: "signed" });
    app.config.mentions.reply.lark.p2pVia = "group";
  });

  it("draft: held until the handling ends, then one card with the reminder; sent edited, or dropped", async () => {
    app.config.lark.enabled = true;
    run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_owner') on conflict(key) do update set value = excluded.value");
    botIn = true;
    forgetChatBots("oc_team");
    const id = handling({ reply: "draft" });
    // Nothing goes out while the handling runs: no draft card ahead of the reminder.
    expect(await replyToAsker(app, id, "周四可以上线。")).toContain("附在给本人的提醒下面");
    expect(sent).toHaveLength(0);
    expect(getRun(app, id).output.mentionReply).toEqual({ pending: "周四可以上线。" });
    // Drafted again: the later one stands.
    await replyToAsker(app, id, "周四下午可以上线。");
    expect(getRun(app, id).output.mentionReply).toEqual({ pending: "周四下午可以上线。" });
    // The reminder's card carries it (the Feishu sink): one card, reminder on top, the draft under it.
    const m = getRun(app, id).input.mention as MentionInfo;
    const r = await draftMentionReply(app, id, m, "周四下午可以上线。", { title: "小王问上线时间：周四可以", markdown: "查了排期，周四下午能上。" }, { chatId: "oc_owner" });
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toContain("小王问上线时间：周四可以");
    expect(sent[0].content).toContain("拟好的回复");
    const inter = one<{ id: string; payload: string }>(app.db, "select id, payload from card_interactions where id = ?", r.id)!;
    const decided = await decideMentionReply(app, JSON.parse(inter.payload), true, "周四下午三点可以上线。", "本人");
    expect(sent[1].content).toContain("周四下午三点可以上线");
    // The decided card keeps what the reminder said.
    expect(JSON.stringify(decided)).toContain("查了排期，周四下午能上。");
    expect(one(app.db, "select 1 from audit_events where action = 'lark.mention-reply' and actor = 'owner' and json_extract(detail, '$.runId') = ?", id)).toBeTruthy();
    // On its own card (the handling told the owner itself): dropped.
    const dropped = handling({ reply: "draft" });
    const d = await draftMentionReply(app, dropped, getRun(app, dropped).input.mention as MentionInfo, "算了");
    const i2 = one<{ payload: string }>(app.db, "select payload from card_interactions where id = ?", d.id)!;
    const card = await decideMentionReply(app, JSON.parse(i2.payload), false, null, "本人");
    expect(JSON.stringify(card)).toContain("决定不发");
    expect(sent).toHaveLength(3);
  });

  /** A draft card for a handling that never runs, with its sample (reply-learn.ts) as a real handling leaves it. */
  const draftOnCard = async (text: string, chat: Partial<MentionInfo> = {}) => {
    const id = handling({ reply: "draft", ...chat });
    const m = getRun(app, id).input.mention as MentionInfo;
    const lark = mentionChannel("lark");
    noteAsk(app, `ma_${id}`, lark, { chatId: m.chatId, chatName: m.chatName, chatKind: m.chatKind, topicId: null }, lark.messages(app, m.messageIds));
    noteHandling(app, `ma_${id}`, id, "问上线时间");
    noteDraft(app, id, text);
    const r = await draftMentionReply(app, id, m, text, { title: "小王问上线时间：周四可以", markdown: "查了排期，周四下午能上。" }, { chatId: "oc_owner" });
    return { id, m, r, payload: JSON.parse(one<{ payload: string }>(app.db, "select payload from card_interactions where id = ?", r.id)!.payload) };
  };
  /** The reply ladder as new: no rest, no count (reply-ladder.ts). */
  const freshLadder = () => {
    run(app.db, "delete from kv where key like 'reply_rest:%' or key like 'reply_streak_reset:%'");
    run(app.db, "update reply_samples set decided_at = '2000-01-01' where decided_at is not null");
  };
  const sample = (id: string) => one<{ decision: string | null; reason: string | null; note: string | null; owner_reply: string | null }>(app.db, "select decision, reason, note, owner_reply from reply_samples where handle_run = ?", id)!;

  it("draft card: 不发 says why in a dropdown with a sentence, says what it does from now on; old drop:<reason> buttons still work", async () => {
    app.config.lark.enabled = true;
    app.config.mentions.reply.lark.group = "draft";
    run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_owner') on conflict(key) do update set value = excluded.value");
    freshLadder();
    const a = await draftOnCard("周四可以上线。");
    // One form: the text, the dropdown of reasons and a sentence; 发送 and 不发.
    const shown = sent[sent.length - 1].content;
    for (const label of ["不用回", "我自己回", "结论不对", "内容不合适", "没有结论", "其他"]) expect(shown).toContain(label);
    expect(shown).toContain("select_static");
    expect(shown).not.toContain("drop:");
    // 不发 with 结论不对 and what was wrong, through the card callback as Feishu sends a form.
    const click = (messageId: string, action: Record<string, unknown>) => handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: messageId }, action });
    const done = await click(a.r.messageId, { tag: "button", name: "drop", value: {}, form_value: { reply: "周四可以上线。", reason: "wrong", why: "排期改到下周了" } });
    const card = JSON.stringify(done);
    expect(card).toContain("决定不发（结论不对）");
    expect(card).toContain("记下了");
    expect(card).toContain("排期改到下周了");
    expect(sample(a.id)).toMatchObject({ decision: "dropped", reason: "wrong", note: "排期改到下周了" });
    expect(one(app.db, "select 1 from audit_events where action = 'lark.mention-reply.drop' and json_extract(detail, '$.note') = '排期改到下周了'")).toBeTruthy();
    // Read first by the next handling of this kind of chat.
    expect(wrongDrafts(app, { channel: "lark", chatKind: "group" })).toContain("排期改到下周了");
    // 不发 with nothing picked: 不用回, and the card says how far that is from resting drafts.
    const b = await draftOnCard("周四可以。");
    const none = JSON.stringify(await click(b.r.messageId, { tag: "button", name: "drop", value: {}, form_value: { reply: "周四可以。", reason: "", why: "" } }));
    expect(none).toContain("决定不发（不用回）");
    expect(none).toContain("再有 4 次就先停 7 天不拟");
    // A card from before: its own 不发：太啰嗦 button.
    const c = await draftOnCard("周四可以上线，已经确认过排期。");
    const old = JSON.stringify(await click(c.r.messageId, { tag: "button", value: { action: "drop:verbose" } }));
    expect(old).toContain("决定不发（太啰嗦）");
    expect(sample(c.id)).toMatchObject({ decision: "dropped", reason: "verbose" });
    app.config.mentions.reply.lark.group = "off";
    freshLadder();
  });

  it("the owner answered there themselves while the draft card waited: the card turns grey by itself, nothing to click; five in a row rest drafts, 还是继续拟 undoes it", async () => {
    app.config.lark.enabled = true;
    app.config.mentions.reply.lark.group = "draft";
    run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_owner') on conflict(key) do update set value = excluded.value");
    freshLadder();
    const ownerWrites = async (text: string) => {
      // Strictly after the message it answers, and before the next one asked.
      await new Promise((r) => setTimeout(r, 5));
      const mine = msg(text, { sender: { id: "ou_owner", name: "勒", sender_type: "user" }, mentions: [] });
      store([mine]);
      queueMention(app, group, [mine], "ou_owner");
    };
    let last: Awaited<ReturnType<typeof draftOnCard>> | null = null;
    for (let i = 1; i <= 5; i++) {
      last = await draftOnCard(`第 ${i} 次：周四可以上线。`);
      const before = sent.length;
      await ownerWrites(`周四吧 ${i}`);
      await vi.waitFor(() => expect(one<{ status: string }>(app.db, "select status from card_interactions where id = ?", last!.r.id)!.status).toBe("done"));
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(before));
      const patched = sent[sent.length - 1];
      expect(patched.to).toBe(`patch:${last.r.messageId}`);
      expect(patched.content).toContain("你已经自己回了");
      expect(patched.content).toContain(`周四吧 ${i}`);
      expect(patched.content).toContain("拟好的回复没有发");
      expect(sample(last.id)).toMatchObject({ decision: "dropped", reason: "self", owner_reply: `周四吧 ${i}` });
      if (i < 5) expect(patched.content).not.toContain("还是继续拟");
      await new Promise((r) => setTimeout(r, 5));
    }
    // The fifth in a row: drafts rest for group chats, said once on that card with a way back.
    expect(sent[sent.length - 1].content).toContain("还是继续拟");
    expect(replyRest(app, "lark", "group")).toBeTruthy();
    const undo = one<{ message_id: string }>(app.db, "select message_id from card_interactions where purpose = 'mention-reply-rest' and status = 'open' and run_id = ?", last!.id)!;
    const back = JSON.stringify(await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: undo.message_id }, action: { tag: "button", value: { action: "keep-drafting" } } }));
    expect(back).toContain("照常拟回复");
    expect(back).not.toContain("keep-drafting");
    expect(replyRest(app, "lark", "group")).toBeNull();
    expect(one(app.db, "select 1 from audit_events where action = 'mention-reply.rest-end'")).toBeTruthy();
    app.config.mentions.reply.lark.group = "off";
    freshLadder();
  });

  it("the owner answered there before the handling ended: no draft card, what it found waits for the day's summary", async () => {
    app.config.lark.enabled = true;
    botIn = true;
    forgetChatBots("oc_team");
    useDecision(true);
    decision.action = "handle";
    decision.progress = 0.1;
    app.config.mentions.reply.lark.group = "draft";
    freshLadder();
    app.config.agents.default = "handle-reply";
    // The owner answers in the topic after the triage looked (an answer before it is skipWhen.replied's, off here).
    const skip = app.config.mentions.skipWhen;
    app.config.mentions.skipWhen = { ...skip, replied: false };
    const m = msg("@勒 退款口径定了吗？", { thread_id: "omt_self1" });
    store([m, msg("按行算", { sender: { id: "ou_owner", name: "勒", sender_type: "user" }, mentions: [], thread_id: "omt_self1", create_time: String(Date.now() + 1000) })]);
    const looked = await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id);
    app.config.mentions.skipWhen = skip;
    const h = handlingOf(looked.id);
    await waitForRun(app, h.id);
    expect(getRun(app, h.id).output.mentionReply).toMatchObject({ dropped: "按未发货的行算，已发货的不退。", why: "本人已经自己回了" });
    const n = notifiedBy(h.id)!;
    expect(JSON.parse(n.context).replyDraft).toBeUndefined();
    expect(JSON.parse(n.context).urgency).toMatch(/later|silent/);
    expect(one(app.db, "select 1 from card_interactions where purpose = 'mention-reply' and run_id = ?", h.id)).toBeUndefined();
    expect(sample(h.id)).toMatchObject({ decision: "preempted", owner_reply: "按行算" });
    app.config.mentions.reply.lark.group = "off";
    freshLadder();
    app.config.agents.default = "handle";
  }, 90000);

  it("a drafted reply rides on the reminder; staying quiet drops it", async () => {
    app.config.lark.enabled = true;
    botIn = true;
    forgetChatBots("oc_team");
    useDecision(true);
    decision.action = "handle";
    decision.progress = 0.1;
    app.config.mentions.reply.lark.group = "draft";
    app.config.agents.default = "handle-reply";
    const m = msg("@勒 退款口径定了吗？", { thread_id: "omt_d1" });
    store([m]);
    const h = handlingOf((await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id)).id);
    await waitForRun(app, h.id);
    expect(getRun(app, h.id).output.mentionReply).toEqual({ pending: "按未发货的行算，已发货的不退。" });
    expect(JSON.parse(notifiedBy(h.id)!.context).replyDraft).toBe("按未发货的行算，已发货的不退。");
    // No card of the handling's own: the reminder (the channel's sink) is the one message.
    expect(one(app.db, "select 1 from card_interactions where purpose = 'mention-reply' and run_id = ?", h.id)).toBeUndefined();
    app.config.agents.default = "handle-reply-quiet";
    const m2 = msg("@勒 退款口径？", { thread_id: "omt_d2" });
    store([m2]);
    const h2 = handlingOf((await waitForRun(app, queueMention(app, group, [m2], "ou_owner")!.id)).id);
    await waitForRun(app, h2.id);
    expect(getRun(app, h2.id).output.mentionReply).toMatchObject({ dropped: "按未发货的行算。" });
    expect(notifiedBy(h2.id)).toBeUndefined();
    expect(one(app.db, "select 1 from card_interactions where purpose = 'mention-reply' and run_id = ?", h2.id)).toBeUndefined();
    app.config.mentions.reply.lark.group = "off";
    app.config.agents.default = "handle";
  }, 90000);

  it("帮你回复 first: an answer is the reminder with the reply drafted under it; what it cannot answer goes on to the handling; nothing to say, nothing", async () => {
    useDecision(false);
    app.config.mentions.firstLook = true;
    app.config.mentions.reply.lark.group = "auto";
    try {
      const a = msg("@本人 退款口径是什么 [answered]", { thread_id: "omt_fl1" });
      store([a]);
      const ran = await waitForRun(app, queueMention(app, group, [a], "ou_owner")!.id);
      expect(ran.output.handleRun).toBeUndefined();
      const look = await waitForRun(app, String(ran.output.lookRun));
      expect(look.status, look.error ?? "").toBe("done");
      expect(look.kind).toBe("first-look");
      expect(look.output).toMatchObject({ outcome: "answered", delivered: { to: "dm" } });
      // The look read what the triage gathered, and every space the owner can.
      expect(look.input).toMatchObject({ source: "mention", spaces: null, mention: { lastMessageId: a.message_id, reply: "draft" } });
      // Even with replies on auto, its answer is only a draft under the reminder.
      const told = notifiedBy(look.id)!;
      expect(told.title).toBe("小王 在「项目 A 讨论群」找你：问退款口径");
      expect(JSON.parse(told.context).replyDraft).toBe("快速结论 answered");
      expect(one(app.db, "select handle_run from reply_samples where id = ?", ran.id)).toMatchObject({ handle_run: look.id });
      expect(one(app.db, "select decision from handled_messages where channel = 'handled:mention' and message_id = ?", a.message_id)).toMatchObject({ decision: "drafted" });

      const b = msg("@本人 接口一直报 500，帮忙查下", { thread_id: "omt_fl2" });
      store([b]);
      const ran2 = await waitForRun(app, queueMention(app, group, [b], "ou_owner")!.id);
      const look2 = await waitForRun(app, String(ran2.output.lookRun));
      expect(look2.output).toMatchObject({ outcome: "escalate", delivered: { to: "none" } });
      expect(notifiedBy(look2.id)).toBeUndefined();
      const h = getRun(app, String((look2.output.deep as { runId: string }).runId));
      expect(getRun(app, ran2.id).output.handleRun).toBe(h.id);
      expect(h.kind).toBe("agent");
      expect(String(h.input.task)).toContain("# 帮你回复已经看过的");
      expect(String(h.input.task)).toContain("还要查：查日志");
      // The handling runs as it did without the look (replies as the settings allow: auto here).
      expect((h.input.mention as MentionInfo).reply).toBe("auto");
      await waitForRun(app, h.id);

      const c = msg("@本人 好的收到 [quiet]", { thread_id: "omt_fl3" });
      store([c]);
      const ran3 = await waitForRun(app, queueMention(app, group, [c], "ou_owner")!.id);
      const look3 = await waitForRun(app, String(ran3.output.lookRun));
      expect(look3.output).toMatchObject({ outcome: "quiet", delivered: { to: "none" } });
      expect(notifiedBy(look3.id)).toBeUndefined();
      expect(getRun(app, ran3.id).output.handleRun).toBeUndefined();
    } finally {
      app.config.mentions.firstLook = false;
      app.config.mentions.reply.lark.group = "off";
    }
  }, 120000);

  it("a handling replies through the tool; auto without the triage's go-ahead becomes a draft", async () => {
    app.config.lark.enabled = true;
    botIn = true;
    forgetChatBots("oc_team");
    useDecision(true);
    decision.action = "handle";
    app.config.mentions.reply.lark.group = "auto";
    app.config.agents.default = "handle-reply";
    decision.progress = 0.9;
    const m = msg("@勒 退款按什么口径？", { thread_id: "omt_r" });
    store([m]);
    const h = handlingOf((await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id)).id);
    expect((h.input.mention as MentionInfo).reply).toBe("auto");
    await waitForRun(app, h.id);
    expect(getRun(app, h.id).output.mentionReply).toMatchObject({ via: "group", by: "auto" });
    expect(notifiedBy(h.id)!.body).toContain("已替你回复对方");
    decision.progress = 0.1;
    const m2 = msg("@勒 能给我开权限吗？", { thread_id: "omt_r2" });
    store([m2]);
    const h2 = handlingOf((await waitForRun(app, queueMention(app, group, [m2], "ou_owner")!.id)).id);
    expect((h2.input.mention as MentionInfo).reply).toBe("draft");
    await waitForRun(app, h2.id);
    app.config.mentions.reply.lark.group = "off";
    app.config.agents.default = "handle";
  }, 90000);

  it("after the handling it follows the matter: new messages there are screened and come back to the same handling until it is closed", async () => {
    useDecision(true);
    decision.action = "handle";
    decision.progress = 0.9;
    app.config.agents.default = "handle-track";
    const m = msg("员工号解绑不了，提示还有关系", { thread_id: "omt_p1" });
    store([m]);
    const h = handlingOf((await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id)).id);
    expect(h.input.task).toContain("用 track_problem 记下它现在的状态");
    await waitForRun(app, h.id);
    type P = { id: string; context_id: string; state: string; awaiting: string; run_id: string; recheck_at: string | null; conclusion: string };
    const problem = () => one<P>(app.db, "select * from listen_problems where chat_id = 'oc_team' and topic_id = 'omt_p1'")!;
    expect(problem()).toMatchObject({ context_id: "listen_default", state: "waiting", awaiting: "值班同学清理残留关系", run_id: h.id });
    expect(problem().recheck_at).toBeTruthy();

    // Someone else answers in the topic without @-ing the owner: one follow-up, a while later.
    const route = (x: LarkMessage) => routeWatchedMessages(app, "oc_team", "项目 A 讨论群", [{ id: x.message_id, time: x.create_time, sender: x.sender!.name!, senderId: x.sender!.id, text: String(x.content), topicId: x.thread_id ?? undefined }]);
    const queued = () => all<{ id: string; not_before: string | null }>(app.db, "select id, not_before from runs where kind = 'problem-follow' and status = 'queued'");
    const li = { id: "ou_li", name: "小李", sender_type: "user" };
    const ack = msg("收到，我看下", { thread_id: "omt_p1", sender: li, mentions: [], create_time: String(Date.now() + 1000) });
    store([ack]);
    await route(ack);
    await route(ack);
    expect(queued()).toHaveLength(1);
    expect(Date.parse(queued()[0].not_before!)).toBeGreaterThan(Date.now() + 5 * 60_000);
    // Nothing new for it (the screening says so): left alone, and not screened again.
    decision.progress = 0.1;
    const f1 = queued()[0].id;
    run(app.db, "update runs set not_before = null where id = ?", f1);
    const skipped = await waitForRun(app, f1);
    expect(skipped.quiet).toBe(true);
    expect(skipped.output.summary).toContain("没有给这个问题带来要做的");
    await route(ack);
    expect(queued()).toHaveLength(0);

    // Something new: back to the same handling, with what it noted last time; it closes the matter.
    decision.progress = 0.9;
    const done = msg("清理好了，你再试试", { thread_id: "omt_p1", sender: li, mentions: [], create_time: String(Date.now() + 2000) });
    store([done]);
    await route(done);
    const f2 = queued()[0].id;
    run(app.db, "update runs set not_before = null where id = ?", f2);
    const looked = await waitForRun(app, f2);
    const next = getRun(app, String(looked.output.handleRun));
    expect(next.input.resumeFromRun).toBe(h.id);
    expect(next.input.task).toContain("你在跟的问题有了动静");
    expect(next.input.task).toContain("在等：值班同学清理残留关系");
    expect(next.input.task).toContain("清理好了，你再试试");
    await waitForRun(app, next.id);
    expect(problem()).toMatchObject({ state: "closed", conclusion: "值班同学清理完，小王确认能解绑了", recheck_at: null });
    // Closed: later talk there is not followed.
    const after = msg("谢谢", { thread_id: "omt_p1", sender: li, mentions: [], create_time: String(Date.now() + 3000) });
    store([after]);
    await route(after);
    expect(queued()).toHaveLength(0);
    app.config.agents.default = "handle";
  }, 120000);

  it("a problem about a whole chat: later @s of the person who asked join it; someone else's are triaged", async () => {
    useDecision(true);
    decision.action = "handle";
    app.config.agents.default = "handle";
    const side = { id: "oc_side", name: "示例群", kind: "group" as const };
    const first = handling({ chatId: "oc_side", chatName: "示例群" });
    await trackProblem(app, first, { title: "小王的退款单对不上", state: "waiting", awaiting: "财务同学核对", done_when: "财务核对完，金额一致" });
    const mine = msg("@勒 补充一下，是 3 号那单", { chat_id: "oc_side" });
    store([mine], "oc_side");
    const joined = await waitForRun(app, queueMention(app, side, [mine], "ou_owner")!.id);
    expect(joined.output.joined).toBe(first);
    const calls = decision.calls;
    const other = msg("@勒 周会改到几点？", { chat_id: "oc_side", sender: { id: "ou_li", name: "小李", sender_type: "user" } });
    store([other], "oc_side");
    const triaged = await waitForRun(app, queueMention(app, side, [other], "ou_owner")!.id);
    expect(triaged.output.joined).toBeUndefined();
    expect(decision.calls).toBeGreaterThan(calls);
    if (triaged.output.handleRun) {
      expect(getRun(app, String(triaged.output.handleRun)).input.resumeFromRun).toBeUndefined();
      await waitForRun(app, String(triaged.output.handleRun));
    }
  }, 90000);

  it("a rule that fires on the message while the triage judges it takes it", async () => {
    useDecision(true);
    decision.action = "handle";
    const told = saveRule(app, { name: "被 @ 就通知", description: "有人 @ 我就通知我", enabled: true, conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "notify" }] });
    const m = msg("退款单 456 怎么算？", { thread_id: "omt_race" });
    store([m]);
    // The rule fires during the triage's model call.
    let fired = false;
    const before = decision.calls;
    const wrap = (async (url: string, init: RequestInit) => {
      if (!fired) { fired = true; await dispatchRuleEvent(app, ruleEvent(m)); }
      decision.calls++;
      const q = JSON.parse(String(init.body)).questions[0];
      if (q.type === "predicate") return new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability: 0.9 }] }));
      const values = (q.choices as { value: string }[]).map((c) => c.value);
      const choice = values.includes("ignore") ? "handle" : "assistant";
      return new Response(JSON.stringify({ answers: [{ type: "choice", name: "q", choice, probabilities: values.map((v) => ({ value: v, probability: v === choice ? 0.8 : 0.1 })) }] }));
    }) as unknown as typeof fetch;
    setDecisionFetchForTests(wrap);
    const r = await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id);
    expect(decision.calls).toBeGreaterThan(before);
    expect(r.quiet).toBe(true);
    expect(r.output.summary).toContain("分诊期间规则「被 @ 就通知」处理了");
    expect(r.output.handleRun).toBeUndefined();
    deleteRule(app, told.id);
    useDecision(true);
  }, 60000);

  it("a handler that only writes its answer: the host's title, the text without separators or a lone link to the message", async () => {
    useDecision(true);
    decision.action = "handle";
    app.config.agents.default = "handle-plain";
    const m = msg("@本人 退款按什么算？", { thread_id: "omt_plain" });
    store([m]);
    const h = handlingOf((await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id)).id);
    await waitForRun(app, h.id);
    const n = notifiedBy(h.id)!;
    expect(n.title).toBe("小王 在「项目 A 讨论群」找你");
    expect(n.body.startsWith("小王问退款口径：按未发货行算，可以直接回")).toBe(true);
    expect(n.body).not.toContain("---");
    expect(n.body).not.toContain("[原消息]");
    app.config.agents.default = "handle";
  }, 90000);

  it("a handler that still calls notify (an older Agent 档案): taken as its hand-in — one reminder, the host's title and card", async () => {
    useDecision(true);
    decision.action = "handle";
    app.config.agents.default = "handle-notify";
    const m = msg("@本人 退款按什么算？", { thread_id: "omt_notify" });
    store([m]);
    const h = handlingOf((await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id)).id);
    const done = await waitForRun(app, h.id);
    expect(done.status, done.error ?? "").toBe("done");
    // The tool told it how such runs hand in from now on (the fake agent says so when it did not).
    expect(String(done.output.answer)).toBe("已通知");
    const told = all<{ title: string; body: string }>(app.db, "select title, body from notifications where json_extract(context, '$.runId') = ?", h.id);
    expect(told).toHaveLength(1);
    expect(told[0].title).toBe("小王 在「项目 A 讨论群」找你：小王问退款口径：按未发货行算，可以直接回");
    expect(told[0].body).toContain("案例页写明只退未发货的行");
    expect(told[0].body).not.toContain("[原消息]");
    expect(mentionLinks(app, h.id)).toBeTruthy();
    app.config.agents.default = "handle";
  }, 90000);

  it("a rule that took the message and did not finish gives it back: its run failed or was cancelled, or none of its actions worked", async () => {
    useDecision(true);
    decision.action = "notify";
    attachRuleReturns(app);
    const waits = saveRule(app, { name: "十分钟没人回就查", description: "有人 @ 我，10 分钟没人回就交给助手", enabled: true, trigger: { event: "message", once: "event", waitMinutes: 10, unless: ["answered"] }, conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "agent", spec: "assistant", task: "先查", ownTopic: false, reply: "none" }] });
    const m = msg("@本人 周五下午评审，记得来", { thread_id: "omt_back" });
    store([m]);
    await dispatchRuleEvent(app, ruleEvent(m));
    const aside = await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id);
    expect(aside.output.summary).toContain("规则「十分钟没人回就查」在等着处理");
    expect(notifiedBy(aside.id)).toBeUndefined();
    // The rule's run is cancelled before it did anything: the message comes back, and is handled as if no rule had it.
    const waiting = one<{ id: string }>(app.db, "select id from runs where kind = 'rule-fire' and status = 'queued' and json_extract(input, '$.ruleId') = ?", waits.id)!;
    cancelRun(app, waiting.id);
    const back = one<{ id: string }>(app.db, "select id from runs where kind = 'mention' and json_extract(input, '$.returned.rule') = '十分钟没人回就查'")!;
    expect(back).toBeTruthy();
    const ran = await waitForRun(app, back.id);
    expect(ran.output.triage).toMatchObject({ action: "notify" });
    expect(notifiedBy(back.id)!.title).toContain("小王 在「项目 A 讨论群」找你");
    // Once: the same run ending again, or another of the rule's, does not bring it back twice.
    expect(returnFromRule(app, waiting.id)).toHaveLength(0);
    expect(all(app.db, "select 1 from runs where kind = 'mention' and json_extract(input, '$.returned') is not null")).toHaveLength(1);
    deleteRule(app, waits.id);

    // The rule fired and its agent's run failed: found through the firing that started the run.
    const fires = saveRule(app, { name: "被 @ 就查", description: "有人 @ 我就交给助手查", enabled: true, conditions: { field: "message.type", op: "equals", value: "never" }, judge: "code", actions: [{ type: "notify" }] });
    const k = msg("@本人 周二下午评审，记得来", { thread_id: "omt_back3" });
    store([k]);
    const agentRun = createRun(app, { kind: "agent", title: "规则「被 @ 就查」", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString(), input: { spec: "assistant", task: "", rule: { id: fires.id, name: fires.name } } });
    recordFiring(app, { ruleId: fires.id, eventKey: `lark:${k.message_id}`, summary: "小王 @ 本人", judgedBy: "code", reason: "", results: [{ action: "agent", ok: true, detail: "交给主助手", runId: agentRun.id }] });
    const aside3 = await waitForRun(app, queueMention(app, group, [k], "ou_owner")!.id);
    expect(aside3.output.summary).toContain("规则「被 @ 就查」处理了");
    // Still queued: nothing comes back.
    expect(returnFromRule(app, agentRun.id)).toHaveLength(0);
    run(app.db, "update runs set status = 'failed', error = '后端不可用' where id = ?", agentRun.id);
    const [back3] = returnFromRule(app, agentRun.id);
    expect(back3!.input).toMatchObject({ messageIds: [k.message_id], returned: { rule: "被 @ 就查", why: "失败了" } });
    await waitForRun(app, back3!.id);
    expect(notifiedBy(back3!.id)).toBeTruthy();
    deleteRule(app, fires.id);

    // Fired, but none of its actions worked: nothing was done with the message, it is not the rule's.
    const broken = saveRule(app, { name: "被 @ 就交给助手", description: "有人 @ 我就交给助手", enabled: true, conditions: { field: "message.type", op: "equals", value: "never" }, judge: "code", actions: [{ type: "notify" }] });
    const n = msg("@本人 周一上午评审，记得来", { thread_id: "omt_back2" });
    store([n]);
    recordFiring(app, { ruleId: broken.id, eventKey: `lark:${n.message_id}`, summary: "小王 @ 本人", judgedBy: "code", reason: "", results: [{ action: "agent", ok: false, detail: "没有可用的后端" }] });
    expect(ruleClaim(app, `lark:${n.message_id}`, "chat:oc_team", new Date(Date.now() - 60_000).toISOString())).toMatchObject({ failed: true });
    const own = await waitForRun(app, queueMention(app, group, [n], "ou_owner")!.id);
    expect(own.output.triage).toMatchObject({ action: "notify" });
    expect(notifiedBy(own.id)).toBeTruthy();
    deleteRule(app, broken.id);
  }, 120000);

  it("nothing for the owner to do now: the handling's result waits for the day's summary", async () => {
    useDecision(true);
    decision.action = "handle";
    app.config.agents.default = "handle-later";
    const m = msg("@本人 评审已经开始了，知会一下", { thread_id: "omt_later" });
    store([m]);
    const h = handlingOf((await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id)).id);
    await waitForRun(app, h.id);
    expect(JSON.parse(notifiedBy(h.id)!.context)).toMatchObject({ urgency: "later", held: 1 });
    app.config.agents.default = "handle";
  }, 90000);

  it("what is the owner's to decide: a card with the choices as buttons; a choice with something after it starts the handling again, one without settles it", async () => {
    app.config.lark.enabled = true;
    botIn = true;
    forgetChatBots("oc_team");
    useDecision(true);
    decision.action = "handle";
    decision.progress = 0.1;
    app.config.mentions.reply.lark.group = "draft";
    app.config.agents.default = "handle-decide";
    try {
      const m = msg("@本人 辛苦把这批账号重新加白", { thread_id: "omt_decide" });
      store([m]);
      const h = handlingOf((await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id)).id);
      await waitForRun(app, h.id);
      const n = notifiedBy(h.id)!;
      expect(n.title).toBe("小王 在「项目 A 讨论群」找你，要你定：退款按未发货行算，可以直接回");
      const context = JSON.parse(n.context) as { askId: string; replyDraft?: string };
      // The reply it drafted before the owner chose is not put up for sending.
      expect(context.replyDraft).toBeUndefined();
      expect(getRun(app, h.id).output.mentionReply).toMatchObject({ dropped: "收到，我来加。" });
      const ask = getAsk(app, context.askId);
      expect(ask).toMatchObject({ status: "pending", handler: "mention-decide", question: "要把这批账号加回白名单，现在加吗？", conversationId: null });
      expect(ask.options.map((o) => o.label)).toEqual(["现在加", "先不加"]);
      // The card: the text, the question, what the first choice sets off; then the buttons.
      const card = JSON.stringify(askCard(app, ask, { title: n.title }));
      expect(card).toContain("要把这批账号加回白名单，现在加吗？");
      expect(card).toContain("给这批账号加回白名单，加完在群里回一句");
      expect(card).toContain("现在加");
      // 现在加: the handling goes on in its session with the choice; what it did is a new reminder.
      await answerAsk(app, ask.id, { choice: 0, by: OWNER });
      const next = getRun(app, String(getRun(app, h.id).output.decidedRun));
      expect(next.input).toMatchObject({ resumeFromRun: h.id, decided: true, mention: { lastMessageId: m.message_id } });
      expect(String(next.input.task)).toContain("本人选了「现在加」");
      expect(String(next.input.task)).toContain("和平时一样走权限和审批");
      // As limited as before: no coding, no rules, nothing written to Feishu as the owner.
      expect((next.input.assistantScope as { denyTools: string[] }).denyTools).toEqual(expect.arrayContaining(["delegate_code", "save_rule", "lark_write"]));
      await waitForRun(app, next.id);
      expect(notifiedBy(next.id)!.title).toBe("小王 在「项目 A 讨论群」找你：照你定的做完了");
      expect(notifiedBy(next.id)!.body).toContain("做完了：现在加");

      // 先不加: nothing for the assistant to do, no run.
      const m2 = msg("@本人 另一批账号也加白", { thread_id: "omt_decide2" });
      store([m2]);
      const h2 = handlingOf((await waitForRun(app, queueMention(app, group, [m2], "ou_owner")!.id)).id);
      await waitForRun(app, h2.id);
      const ask2 = getAsk(app, JSON.parse(notifiedBy(h2.id)!.context).askId);
      await answerAsk(app, ask2.id, { choice: 1, by: OWNER });
      expect(getRun(app, h2.id).output.decidedRun).toBeUndefined();
      expect(getAsk(app, ask2.id).status).toBe("answered");
      // The owner's own words instead of a choice: the handling goes on with them.
      const m3 = msg("@本人 还有一批", { thread_id: "omt_decide3" });
      store([m3]);
      const h3 = handlingOf((await waitForRun(app, queueMention(app, group, [m3], "ou_owner")!.id)).id);
      await waitForRun(app, h3.id);
      await answerAsk(app, JSON.parse(notifiedBy(h3.id)!.context).askId, { text: "只加前十个", by: OWNER });
      const next3 = getRun(app, String(getRun(app, h3.id).output.decidedRun));
      expect(String(next3.input.task)).toContain("回答的是：只加前十个");
      await waitForRun(app, next3.id);
    } finally {
      app.config.mentions.reply.lark.group = "off";
      app.config.agents.default = "handle";
    }
  }, 180000);

  it("帮你回复 leaves it to the owner: its choices are buttons, and the choice starts the handling the triage chose", async () => {
    useDecision(false);
    app.config.mentions.firstLook = true;
    app.config.agents.default = "look-decide";
    try {
      const m = msg("@本人 周三能上线吗 [owner]", { thread_id: "omt_fl_owner" });
      store([m]);
      const ran = await waitForRun(app, queueMention(app, group, [m], "ou_owner")!.id);
      const look = await waitForRun(app, String(ran.output.lookRun));
      expect(look.output).toMatchObject({ outcome: "owner", delivered: { to: "dm" } });
      const n = notifiedBy(look.id)!;
      expect(n.title).toBe("小王 在「项目 A 讨论群」找你，要你定：周三上线要你点头");
      expect(n.body).toContain("**要你定**：快速结论 owner");
      expect(n.body).not.toContain("原消息");
      const ask = getAsk(app, JSON.parse(n.context).askId);
      expect(ask.options.map((o) => o.label)).toEqual(["可以上", "先不上"]);
      await answerAsk(app, ask.id, { choice: 0, by: OWNER });
      const next = getRun(app, String(getRun(app, look.id).output.decidedRun));
      expect(next.kind).toBe("agent");
      expect(next.input.resumeFromRun).toBeUndefined();
      expect(String(next.input.task)).toContain("本人选了「可以上」");
      expect(String(next.input.task)).toContain("# 帮你回复已经看过的");
      await waitForRun(app, next.id);
    } finally {
      app.config.mentions.firstLook = false;
      app.config.agents.default = "handle";
    }
  }, 120000);

  it("found ahead of the rules (the search for @s): it waits for the chat's own read; a rule that takes the message while a handling looks into it silences the handling", async () => {
    useDecision(true);
    decision.action = "handle";
    const m = msg("@本人 这三个合并请求帮忙评审", { thread_id: "omt_ahead" });
    store([m]);
    // The search found it first; the chat's read wakes it, but judging can still hold it.
    const first = queueMention(app, group, [m], "ou_owner", { ahead: true })!;
    const aheadDeadline = await waitingOn(first.id, "ahead", 4);
    const key = `lark:${m.message_id}`;
    const calls = decision.calls;
    startJudging(key);
    try {
      expect(queueMention(app, group, [m], "ou_owner")).toBeNull();
      expect(notBefore(first.id)).toBeLessThan(aheadDeadline);
      expect(await waitingOn(first.id, "rules", 8)).toBe(aheadDeadline + 4 * 60_000);
      expect(decision.calls).toBe(calls);
      expect(mentionIdsFor(m.message_id)).toEqual([first.id]);
    } finally {
      endJudging(app, key);
    }
    const triaged = await waitForRun(app, first.id);
    const h = handlingOf(triaged.id);
    // A rule fires on the message before the handling ends: the handling tells the owner nothing.
    const rule = saveRule(app, { name: "请我评审就开始评审", description: "有人 @ 我评审就开始", enabled: true, conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "notify" }] });
    await dispatchRuleEvent(app, ruleEvent(m));
    const done = await waitForRun(app, h.id);
    expect(done.quiet).toBe(true);
    expect(notifiedBy(h.id)).toBeUndefined();
    expect(one(app.db, "select reason from handled_messages where channel = 'yield:mention' and message_id = ?", m.message_id)).toBeTruthy();
    deleteRule(app, rule.id);
  }, 120000);

  it("the reminder's card opens the message itself in Feishu; one with a reply to send carries it as a link", async () => {
    const m = msg("@本人 这周能上线吗？", { thread_id: "omt_card" });
    store([m]);
    run(app.db, "update lark_messages set position = 42 where message_id = ?", m.message_id);
    const line = one<{ source_id: string; line: number }>(app.db, "select source_id, line from lark_message_lines where message_id = ?", m.message_id)!;
    const ref = `src:${line.source_id}#L${line.line}`;
    const mention: MentionInfo = { from: "r_x", chatId: "oc_team", chatName: "项目 A 讨论群", chatKind: "group", topicId: null, messageIds: [m.message_id], lastMessageId: m.message_id, senderId: "ou_wang", senderName: "小王", refs: [ref], reply: "draft", urgency: "normal", what: "问上线时间" };
    const id = createRun(app, { kind: "agent", title: "试卡片", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString(), input: { spec: "assistant", task: "", mention } }).id;
    const links = mentionLinks(app, id)!;
    expect(links.origin).toBe("https://applink.feishu.cn/client/chat/open?openChatId=oc_team&position=42");
    const n = notify(app, { title: "小王 在「项目 A 讨论群」找你：问上线时间", body: "周四下午能上。", runId: id, link: `#/runs/${id}` }, { push: false });
    const card = JSON.stringify(notificationCard(app, n));
    expect(card).toContain("打开原消息");
    expect(card).toContain("openChatId=oc_team&position=42");
    expect(card).not.toContain("打开链接");
    // A notification of any other run keeps the usual card.
    const other = createRun(app, { kind: "agent", title: "别的", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString(), input: { spec: "assistant", task: "" } }).id;
    expect(JSON.stringify(notificationCard(app, notify(app, { title: "别的事", body: "…", runId: other }, { push: false })))).not.toContain("打开原消息");
    // The draft card: the same link, apart from its buttons.
    app.config.lark.enabled = true;
    run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_owner') on conflict(key) do update set value = excluded.value");
    await draftMentionReply(app, id, mention, "周四下午可以上线。", { title: "小王 在「项目 A 讨论群」找你：问上线时间", markdown: "周四下午能上。" }, { chatId: "oc_owner" });
    expect(sent.at(-1)!.content).toContain("打开原消息 →");
  });

  it("the same chat messages are not notified about twice; a new state replaces the old one", () => {
    const m = msg("@勒 这周能上线吗？");
    const s = store([m]);
    const line = one<{ line: number }>(app.db, "select line from lark_message_lines where message_id = ?", m.message_id)!.line;
    const ref = `src:${s.id}#L${line}`;
    const first = notify(app, { title: "小王问上线时间", body: "…", sourceRefs: [ref] });
    expect(() => notify(app, { title: "小王追问上线", body: "…", sourceRefs: [ref] })).toThrow(/已经提醒过本人/);
    expect(notify(app, { title: "小王问上线时间：周四可上", body: "…", sourceRefs: [ref], replaces: first.id }).replaces).toBe(first.id);
    notify(app, { title: "同步完成", body: "…" });
    notify(app, { title: "同步完成", body: "…" });
  });
});
