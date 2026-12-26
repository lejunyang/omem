// Where a message goes that reaches the bot while it is at work in a Feishu group: a rule's run counts only in
// the topic it works in, and what is already in a topic is answered there, never moved to another one.
import { describe, expect, it } from "vitest";
import { frontFixture } from "./front-fixture.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { cancelRun, createRun, getRun, waitForAnswerRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { conversationMessages } from "../../../src/kernel/agent/session/threads.ts";
import { takeSteering } from "../../../src/loops/chat/steer.ts";
import { all, run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";

const future = new Date(Date.now() + 3600_000).toISOString();

describe("front desk in Feishu topics", async () => {
  const { app, lastCall, prompts, ready, release } = await frontFixture();

  /** A rule's run on a message posted in the chat itself: its topic is opened by the answer, so the trigger has none. */
  async function ruleOn(chatId: string, triggers: { messageId: string | null; topicId: string | null }[], rule: Record<string, unknown> = {}) {
    const r = await createRun(app, { userId: "owner", kind: "agent", lane: `rule:refund-rule:${chatId}`, title: "规则", spaceId: "personal", notBefore: future,
      input: { rule: { id: "refund-rule", name: "退款规则", ...rule }, spec: "assistant", task: "核对退款", lark: { chats: [chatId] },
        assistantScope: { userId: "owner", spaces: null, denyTools: [], lark: { chats: [chatId] } },
        triggers: triggers.map((t, i) => ({ ...t, at: new Date().toISOString(), summary: `第 ${i + 1} 笔退款`, publicSummary: `第 ${i + 1} 笔退款` })) } });
    await run(app.db, "update runs set status='running',started_at=? where id=?", new Date().toISOString(), r.id);
    return { r, close: () => run(app.db, "update runs set status='done' where id=?", r.id) };
  }
  const group = (chatId: string) => ({ userId: "owner", channel: "lark", chatId, isGroup: true, addressedToBot: true, mergeMs: 0 });

  it("knows a rule run's topic by the message it started from", async () => {
    const chat = "oc_places";
    const { r, close } = await ruleOn(chat, [{ messageId: "om_first", topicId: null }, { messageId: "om_second", topicId: null }]);
    await run(app.db, "insert into lark_messages(message_id,chat_id,thread_id,content,create_ms) values('om_second',?,'omt_second','第 2 笔退款',1)", chat);
    try {
      const elsewhere = [{ topicId: "omt_other", topicRootId: "om_other" }, { topicId: "omt_unknown" }, {}];
      for (const [i, at] of elsewhere.entries()) {
        const got = await receive(app, { ...group(chat), ...at, text: "另一笔也改一下", externalMessageId: `om_else_${i}`, mergeMs: 60_000 });
        expect((await getRun(app, got.runId!)).kind).toBe("ask");
        await cancelRun(app, got.runId!);
      }
      for (const [i, at] of [{ topicId: "omt_first", topicRootId: "om_first" }, { topicId: "omt_second" }].entries()) {
        const got = await receive(app, { ...group(chat), ...at, text: "进展怎样", externalMessageId: `om_here_${i}` });
        expect(await waitForRun(app, got.runId!)).toMatchObject({ kind: "front", input: { workingRunIds: [r.id] } });
      }
    } finally { await close(); }
  });

  it("a rule run without a trigger message holds no topic", async () => {
    const { close } = await ruleOn("oc_timed", [{ messageId: null, topicId: null }]);
    try {
      const got = await receive(app, { ...group("oc_timed"), topicId: "omt_any", text: "帮忙看一下", externalMessageId: "om_timed", mergeMs: 60_000 });
      expect((await getRun(app, got.runId!)).kind).toBe("ask");
      await cancelRun(app, got.runId!);
    } finally { await close(); }
  });

  it("a rule with separate replies takes what a colleague adds in its topic", async () => {
    const chat = "oc_approve";
    const { r, close } = await ruleOn(chat, [{ messageId: "om_ask", topicId: null }, { messageId: "om_next", topicId: null }], { mergeReply: "separate" });
    try {
      const got = await receive(app, { ...group(chat), topicId: "omt_ask", topicRootId: "om_ask", asker: "小林", askerId: "ou_colleague", larkSenderId: "ou_colleague",
        text: "辛苦帮忙处理 @front-pass", externalMessageId: "om_go" });
      const front = await waitForRun(app, got.runId!);
      expect(front.output).toMatchObject({ passedTarget: r.id });
      expect(front.output.movedTo).toBeUndefined();
      const prompt = prompts().findLast(p => p.includes(`msg:${got.messageId}`))!;
      expect(prompt).toContain("第 1 笔退款");
      expect(prompt).not.toContain("第 2 笔退款");
      expect(prompt).not.toContain("规则不接收追加事件");
      expect(lastCall().tools).toContain("hand_to_assistant");
      expect(lastCall().tools).not.toContain("start_separate");
      expect(await takeSteering(app, r.id)).toMatch(/有人在这个话题里补充了 1 条[\s\S]*辛苦帮忙处理/);
    } finally { await close(); }
  });

  it("another matter in someone else's topic waits for the turn at work and is answered in the same topic", async () => {
    const at = { ...group("oc_shared"), topicId: "omt_shared", topicRootId: "om_shared" };
    const work = await receive(app, { ...at, text: "核对退款 @hold shared", externalMessageId: "om_shared_work" });
    await ready("shared");
    const other = await createUser(app, { id: "shared-starter", name: "小林" });
    await run(app.db, "update runs set input=json_set(input,'$.userId',?) where id=?", other.id, work.runId!);
    const before = (await all(app.db, "select id from conversations")).length;
    const got = await receive(app, { ...at, text: "另外看看最近的需求 @front-hand", externalMessageId: "om_shared_other" });
    try {
      const front = await waitForRun(app, got.runId!);
      expect(front.kind).toBe("front");
      expect(lastCall()).toMatchObject({ name: "hand_to_assistant", answer: expect.stringContaining("排在手上这一轮之后") });
      expect(lastCall().tools).not.toContain("start_separate");
      const next = String(front.output.handedTo);
      expect(await getRun(app, next)).toMatchObject({ kind: "ask", status: "queued", lane: work.thread.id, input: { afterTurn: true, messageIds: [got.messageId] } });
      expect(await takeSteering(app, work.runId!)).toBeNull();
      // The author's own addition still reaches the turn at work, past the one waiting behind it.
      const more = await receive(app, { ...at, userId: other.id, text: "再核对一下渠道", externalMessageId: "om_shared_more" });
      expect(more.runId).not.toBe(next);
      expect((await waitForRun(app, more.runId!)).output.steeredInto).toBe(work.runId);
      expect((await getRun(app, next)).status).toBe("queued");
      release("shared");
      const answered = await waitForAnswerRun(app, got.runId!);
      expect(answered).toMatchObject({ id: next, status: "done" });
      expect((await getRun(app, work.runId!)).output.steered).toEqual([more.messageId]);
      expect(await conversationMessages(app, work.thread.id)).toContainEqual(expect.objectContaining({ role: "assistant", runId: next }));
      expect(await all(app.db, "select id from conversations")).toHaveLength(before);
    } finally { release("shared"); await waitForRun(app, work.runId!); }
  });
});
