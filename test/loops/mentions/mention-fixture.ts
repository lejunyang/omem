import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeEach, expect, vi } from "vitest";
import { createRun, getRun, updateQueuedRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { all, one } from "../../../src/core/db.ts";
import { setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { type MentionInfo } from "../../../src/loops/mentions/mentions.ts";
import { persistChatMessages, type LarkMessage } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { boot } from "../../../src/main.ts";
import { readyHome } from "../../helpers.ts";

const fake = (id: string, env: Record<string, string>) => ({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env });

export async function mentionFixture() {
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
  const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  afterAll(async () => {
    setLarkCliForTests(null);
    setLarkClient(null);
    setDecisionFetchForTests(null);
    await releaseAll();
    await server.close();
  });

  // The decision model: answers per question, counted.
  const decision = { action: "handle", progress: 0.9, calls: 0, sure: 0.8 };
  const useDecision = (on: boolean, onFirstRequest?: () => Promise<void>) => {
    if (!on) {
      app.config.ai.decision = { provider: "", model: "", fallback: "general", gatekeeper: true };
      setDecisionFetchForTests(null);
      return;
    }
    app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai", backends: [] } as never];
    app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
    setKey(home, "d", "key-1");
    setDecisionFetchForTests(async (_url, init) => {
      if (onFirstRequest) {
        const fire = onFirstRequest;
        onFirstRequest = undefined;
        await fire();
      }
      decision.calls++;
      const questions: { name: string; type: string; choices: { value: string }[] }[] = JSON.parse(String(init!.body)).questions;
      return Response.json({ answers: questions.map(({ name, type, choices }) => {
        if (type === "predicate") return { type, name, probability: decision.progress };
        const triage = choices.some(c => c.value === "ignore");
        const choice = triage ? decision.action : "assistant";
        const sure = triage ? decision.sure : 0.8;
        return { type, name, choice, probabilities: choices.map(({ value }) => ({
          value, probability: value === choice ? sure : (1 - sure) / (choices.length - 1),
        })) };
      }) });
    });
  };

  const read = new Set<string>();
  const recalled = new Set<string>();
  const cli: string[][] = [];
  const bot = { inChat: false };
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
      if (args.includes("+chat-members-list")) return { data: { bots: bot.inChat ? [{ app_id: "cli_bot", name: "omem" }] : [] } };
      if (args.includes("chat.members")) { bot.inChat = true; return { data: {} }; }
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
  const handlingOf = async (mentionRun: string) => getRun(app, String((await getRun(app, mentionRun)).output.handleRun));
  const notBefore = async (id: string) => Date.parse((await one<{ not_before: string }>(app.db, "select not_before from runs where id = ?", id))!.not_before);
  const waitingOn = (id: string, kind: string, minutes: number) => vi.waitFor(async () => {
    const r = await getRun(app, id);
    expect(r.status).toBe("queued");
    expect(r.input.wait).toMatchObject({ kind });
    expect(await notBefore(id)).toBe(Number(r.input.waitStartedAt) + minutes * 60_000);
    return notBefore(id);
  }, { timeout: 5000 });
  const mentionIdsFor = async (messageId: string) => (await all<{ id: string }>(app.db, `select runs.id from runs, json_each(runs.input, '$.messageIds') m
    where kind = 'mention' and m.value = ?`, messageId)).map((row) => row.id);
  const futureIngest = (source: string) => createRun(app, { userId: "owner", kind: "ingest", title: "整理新材料", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString(), input: { sourceIds: [source] } });
  const notifiedBy = (runId: string) => one<{ title: string; body: string; context: string }>(app.db, "select title, body, context from notifications where json_extract(context, '$.runId') = ?", runId);
  /** A short reminder held until the owner has had time to answer (mentions.ts holdReminder): its time comes now; the run as it ended. */
  const nudgeOf = async (mentionRun: string) => {
    const id = String((await getRun(app, mentionRun)).output.nudgeRun);
    await updateQueuedRun(app, id, { notBefore: new Date().toISOString() });
    return waitForRun(app, id);
  };
  /** What the held short reminder of a triage told the owner when its time came. */
  const reminded = async (mentionRun: string) => notifiedBy((await nudgeOf(mentionRun)).id);
  /** A handling that never starts, to try replies on. */
  const handling = async (over: Partial<MentionInfo> = {}) => {
    const m = msg("@勒 这周能上线吗？", over.chatKind === "p2p" ? { chat_id: over.chatId, mentions: [] } : {});
    await store([m], over.chatId ?? "oc_team");
    const mention: MentionInfo = { from: "r_x", chatId: "oc_team", chatName: "项目 A 讨论群", chatKind: "group", topicId: null, messageIds: [m.message_id], lastMessageId: m.message_id, senderId: "ou_wang", senderName: "小王", refs: [], reply: "auto", urgency: "normal", what: "问上线时间", ...over };
    return (await createRun(app, { userId: "owner", kind: "agent", title: "试回复", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString(), input: { spec: "assistant", task: "", mention } })).id;
  };

  const ruleEvent = (m: LarkMessage): RuleEvent => ({
    key: `lark:${m.message_id}`,
    kind: "message",
    at: new Date().toISOString(),
    chat: group,
    sender: { id: m.sender!.id, name: m.sender!.name!, kind: "user" },
    message: { id: m.message_id, text: String(m.content), type: "text", mentionsOwner: true, mentionsBot: false, topicId: m.thread_id ?? null, cardTitle: null },
    via: "test",
  });

  return { app, decision, useDecision, read, recalled, cli, bot, sent, msg, store, group, handlingOf, notBefore, waitingOn, mentionIdsFor, futureIngest, notifiedBy, nudgeOf, reminded, handling, ruleEvent };
}

export type MentionFixture = Awaited<ReturnType<typeof mentionFixture>>;
