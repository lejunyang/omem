import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { all } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { firstLookChannel } from "../../../../src/kernel/agent/first-look/first-look-channel.ts";
import { canContinue, firstLookRun, type FirstLookInput } from "../../../../src/kernel/agent/first-look/first-look.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { createRun, getRun, listRuns, setRunOutput, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { ladderToday } from "../../../../src/kernel/runs/ladder.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { queueListenLook } from "../../../../src/loops/intake/listen-first-look.ts";
import { mentionChannel } from "../../../../src/loops/mentions/channel.ts";
import { queueMentionLook } from "../../../../src/loops/mentions/first-look.ts";
import { runActions } from "../../../../src/loops/rules/actions.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../../src/loops/rules/types.ts";
import { routeSituation } from "../../../../src/loops/situations/instances.ts";

const userId = "owner", text = "周五验收吗？", sender = "小王";
const chat = { id: "oc_a", name: "项目 A", kind: "group" as const };
let app: Awaited<ReturnType<typeof testApp>>;
const event = (id: string): RuleEvent => ({
  chat, key: `lark:${id}`, kind: "message", via: "test", at: new Date().toISOString(), sender: { kind: "user", name: sender },
  message: { id, text, type: "text", mentionsOwner: false, mentionsBot: false },
});
beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).ownerOpenId = "ou_owner";
  app.config.firstLook.ladder = "shared";
  vi.spyOn(runner, "runRole").mockImplementation(async (_, input) => {
    await setRunOutput(app, input.runId!, { firstLook: { outcome: "answered", text: "周五验收。", point: "确认验收日期" } });
    return { ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  vi.spyOn(decision, "decisionReady").mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  app.db.close();
});
async function run(job: Run) {
  await firstLookRun({ app, run: job, event() {}, output: v => setRunOutput(app, job.id, v), signal: new AbortController().signal });
  return getRun(app, job.id);
}

it("原来快看答完还会复核，现在四个入口都只记 answered，发送位置和接着查分别读设置", async () => {
  const judge = vi.spyOn(decision, "decide").mockResolvedValue(null);
  const channel = firstLookChannel();
  const send = vi.spyOn(channel, "send").mockResolvedValue({ messageId: "om_answer", interactionId: null });
  vi.spyOn(channel, "ownerInChat").mockResolvedValue(true);
  Object.assign(app.config.firstLook, { ruleCanContinue: false, watchCanContinue: true, situationCanContinue: true });
  app.config.mentions.to = "dm";
  app.config.mentions.firstLook = { probes: [], canContinue: true };
  const rule = await saveRule(app, {
    name: "验收", description: "确认日期", enabled: true, trigger: { event: "message" }, judge: "code",
    conditions: { field: "message.text", op: "contains", value: "验收" },
    actions: [{ type: "agent", spec: "assistant", reply: "none", firstLook: true, firstTo: "dm" }],
  });
  const [action] = await runActions(app, rule, event("om_rule"), "");
  const r = await run(await getRun(app, action.runId!));
  const watch = await saveContext(app, { kind: "place", userId, name: chat.name, chats: [chat.id],
    knobs: { reply: "draft", firstLook: true, firstTo: "ephemeral" } });
  const w = await run(await getRun(app, (await queueListenLook(app, watch, chat, { id: "om_watch", text, sender, at: new Date().toISOString() }))!));
  const situation = await saveContext(app, { kind: "situation", userId, name: chat.name, note: "核对日期",
    knobs: { reply: "draft", firstLook: true, firstTo: "dm" } });
  await routeSituation(app, situation, event("om_situation"), "rule");
  const s = await run((await listRuns(app, { kind: "first-look" })).find(x => x.input.source === "situation")!);
  const from = await createRun(app, { userId, kind: "mention", title: "验收", spaceId: "personal" });
  const m = await run(await queueMentionLook(app, mentionChannel("lark"), from, {
    channel: "lark", chatId: chat.id, chatName: chat.name, chatKind: chat.kind, messageIds: ["om_mention"], topicId: null,
  }, [{ id: "om_mention", text, sender, atMs: Date.now(), senderId: "ou_wang", topicId: null, ref: null, sourceId: null, quoted: null }],
  { action: "notify", handler: "assistant", what: "", reason: "", urgency: "normal", canProgress: false, by: "设置" }, {}));
  for (const [job, actor, to, more] of [[r, "rule", "dm", false], [w, "watch", "ephemeral", true],
    [s, "situation", "dm", true], [m, "mention", "dm", true]] as const) {
    expect(job.output).toMatchObject({ outcome: "answered", delivered: { to } });
    expect(await canContinue(app, job.input as unknown as FirstLookInput)).toBe(more);
    expect(await all(app.db, "select actor, verdict from handled_messages where run_id = ? and decision is not null", job.id))
      .toEqual([{ actor, verdict: "answered" }]);
  }
  expect(send.mock.calls.map(([, target, content]) => [target.kind, "buttons" in content && content.buttons.continueDeep]))
    .toEqual([["dm", false], ["ephemeral", true], ["dm", true]]);
  expect(judge).not.toHaveBeenCalled();
  expect((await ladderToday(app, userId)).quick.used).toBe(4);
});

it("原来成员快看答完要复核，现在主人关掉接着查并用尽快看总数，成员仍按原设置", async () => {
  const member = await createUser(app, { id: "reader", name: "小林" });
  app.config.firstLook.watchCanContinue = false;
  app.config.firstLook.perDay.quick = 0;
  const judge = vi.spyOn(decision, "decide").mockResolvedValue(null);
  const c = await saveContext(app, { kind: "place", userId: member.id, name: chat.name, chats: [chat.id], knobs: { firstLook: true } });
  const job = await run(await getRun(app, (await queueListenLook(app, c, chat, { id: "om_member", text, sender, at: new Date().toISOString() }))!));
  expect(judge).toHaveBeenCalledOnce();
  expect(await canContinue(app, job.input as unknown as FirstLookInput)).toBe(true);
  expect((await ladderToday(app, userId)).quick.used).toBe(0);
});

it.each(["rule", "watch"])("原来 %s 交接前先发还在查，现在深查触顶就停在快看", async actor => {
  const send = vi.spyOn(firstLookChannel(), "send");
  vi.mocked(runner.runRole).mockImplementation(async (_, input) => {
    await setRunOutput(app, input.runId!, { firstLook: { outcome: "escalate", text: "已收到计划", next: "核对日期" } });
    return { ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  app.config.firstLook.perDay.deep = 0;
  let id: string;
  if (actor === "rule") {
    const rule = await saveRule(app, {
      name: "验收", description: "确认日期", enabled: true, trigger: { event: "message" }, judge: "code",
      conditions: { field: "message.text", op: "contains", value: "验收" },
      actions: [{ type: "agent", spec: "assistant", reply: "none", firstLook: true }],
    });
    id = (await runActions(app, rule, event("om_limit"), ""))[0].runId!;
  } else {
    const watch = await saveContext(app, { kind: "place", userId, name: chat.name, chats: [chat.id], knobs: { firstLook: true } });
    id = (await queueListenLook(app, watch, chat, { id: "om_limit", text, sender, at: new Date().toISOString() }))!;
  }
  const job = await run(await getRun(app, id));
  expect(job.output).toMatchObject({ outcome: "escalate", quiet: true, skipped: "今天的深查次数已到上限" });
  expect(job.output.deep).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
  expect((await ladderToday(app, userId)).deep.used).toBe(0);
});
