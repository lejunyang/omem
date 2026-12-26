import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { createUser } from "../../../../src/core/users.ts";
import { modelSendStats } from "../../../../src/kernel/agent/ai/model-sends.ts";
import { continueFromCard } from "../../../../src/kernel/agent/first-look/first-look.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, getRun, setRunOutput, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import * as sessions from "../../../../src/kernel/agent/session/sessions.ts";
import { addMessage } from "../../../../src/kernel/agent/session/threads.ts";
import { claimMessage, messageClaims } from "../../../../src/kernel/runs/handling.ts";
import { ladderToday, takeLadder } from "../../../../src/kernel/runs/ladder.ts";
import { insights } from "../../../../src/loops/insights/insights.ts";
import { queueListenLook } from "../../../../src/loops/intake/listen-first-look.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { runActions } from "../../../../src/loops/rules/actions.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../../src/loops/rules/types.ts";
import { routeSituation } from "../../../../src/loops/situations/instances.ts";
import { saveSituation } from "../../../../src/loops/situations/settings.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const userId = "owner";
beforeEach(async () => {
  app = await testApp();
  app.config.timezone = "Asia/Tokyo";
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  app.db.close();
});

const event = (id: string, chatId = "oc_project"): RuleEvent => ({
  key: `lark:${id}`, kind: "message", at: new Date().toISOString(), via: "test",
  chat: { id: chatId, name: "项目 A", kind: "group" },
  sender: { name: "小王", kind: "user" },
  message: { id, text: "何时验收？", type: "text", mentionsOwner: false, mentionsBot: false },
});
const conditions = { field: "message.text", op: "contains", value: "验收" } as const;
const rule = (firstLook = false, reply: "none" | "silent" = "none") => saveRule(app, {
  name: "验收时间", description: "查验收时间", enabled: true, trigger: { event: "message" }, conditions, judge: "code",
  actions: [{ type: "agent", spec: "assistant", reply, firstLook }],
});
const held = async () => (await modelSendStats(app, 1)).daily.filter(row => row.outcome === "held").map(({ task, sends }) => [task, sends]);
const invoke = (r: Run) => __testHandlers.get(r.kind)!({
  app, run: r, signal: new AbortController().signal, event: vi.fn(), output: data => setRunOutput(app, r.id, data),
});
const fakeTurn = () => vi.spyOn(sessions, "threadTurn").mockResolvedValue({
  text: "已确认周一验收。", profileId: "fake", mode: "fresh", agent: "fake",
} as Awaited<ReturnType<typeof sessions.threadTurn>>);

async function watchBatch(person: string, meta: Record<string, unknown> = {}) {
  const { conversationId } = await saveContext(app, { userId: person, kind: "place", chats: ["oc_project"], knobs: { listen: "all" } });
  const id = await addMessage(app, conversationId!, "user", "何时验收？", null, { speaker: "小王", externalId: "om_watch", ...meta });
  return createRun(app, { userId: person, kind: "ask", title: "关注", lane: conversationId, input: { conversationId, messageIds: [id] } });
}

it.each(["legacy", "shared"] as const)("%s 下规则同批只算一次，深查总数先到时只有共用阶梯会挡下关注和静默规则", async ladder => {
  expect(app.config.firstLook).toMatchObject({ ladder: "shared", perDay: { quick: null, deep: null } });
  app.config.firstLook.ladder = ladder;
  app.config.firstLook.perDay.deep = 1;
  const turn = fakeTurn();
  const r = await rule();
  const [a] = await runActions(app, r, event("om_first"), "");
  const [b] = await runActions(app, r, event("om_second"), "");
  expect(a.runId).toBeTruthy();
  expect(b.runId).toBe(a.runId);
  const out = await invoke(await watchBatch(userId, { addressed: true }));
  const [silent] = await runActions(app, await rule(false, "silent"), event("om_silent"), "");
  if (ladder === "legacy") {
    expect(turn).toHaveBeenCalledOnce();
    expect(silent.runId).toBeTruthy();
    expect(await held()).toEqual([]);
    return;
  }
  expect(turn).not.toHaveBeenCalled();
  expect(out).toMatchObject({ quiet: true, prefiltered: "今天的深查次数已到上限" });
  expect(silent).toMatchObject({ ok: false, detail: "今天的深查次数已到上限" });
  expect(await held()).toEqual([["agent:assistant", 1], ["ask:assistant", 1]]);
  const member = await createUser(app, { id: "reader", name: "小林" });
  await invoke(await watchBatch(member.id));
  expect(turn).toHaveBeenCalledOnce();
  expect(await held()).toHaveLength(2);
  const section = async (viewer: string, filters = {}) => (await insights(app, viewer, filters, { sections: ["yield"] })).sections[0];
  expect((await section(userId)).ladderToday).toEqual({ quick: { used: 0, limit: null }, deep: { used: 1, limit: 1 } });
  expect((await section(member.id))?.ladderToday).toBeUndefined();
  expect((await section(userId, { space: "personal" }))?.ladderToday).toBeUndefined();
});

it("原来规则快看份额用完直接深查，共用后照常深查、留一笔 held，快看总数留给其他入口", async () => {
  Object.assign(app.config.firstLook, { ladder: "shared", rulePerDay: 1, perDay: { quick: 2, deep: 1 } });
  const r = await rule(true);
  const [first] = await runActions(app, r, event("om_1"), "");
  expect((await getRun(app, first.runId!)).kind).toBe("first-look");
  const [next] = await runActions(app, r, event("om_2"), "");
  expect((await getRun(app, next.runId!)).kind).toBe("agent");
  expect(await held()).toEqual([["first-look:first-look", 1]]);
  expect(await ladderToday(app, userId)).toEqual({ quick: { used: 0, limit: 2 }, deep: { used: 1, limit: 1 } });
});

it("快看总数先到也回规则原动作，深查也用完时把认领交给下一个入口", async () => {
  app.config.firstLook.ladder = "shared";
  app.config.firstLook.perDay = { quick: 0, deep: 1 };
  testLarkConfig(app).replyClaim = "single";
  const fast = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("不应调用快看"));
  const r = await rule(true, "silent");
  const [first] = await runActions(app, r, event("om_fast"), "", { discussion: "请核对" });
  const out = await invoke(await getRun(app, first.runId!));
  const agent = await getRun(app, (out!.deep as { runId: string }).runId);
  expect(agent.input.silent).toMatchObject({ messageId: "om_fast" });
  expect(agent.input.task).toContain("请核对");
  expect(agent.input.firstLook).toBeUndefined();
  const messageId = "om_again";
  await claimMessage(app, userId, messageId, { rule: { waitMs: 0, ruleIds: [r.id] }, mention: true });
  const [second] = await runActions(app, r, event(messageId, "oc_other"), "");
  expect(await invoke(await getRun(app, second.runId!))).toMatchObject({ deep: { runId: null, detail: "今天的深查次数已到上限" } });
  expect((await messageClaims(app, { channel: "lark", messageId, entry: "mention", userId }).lease())?.actor).toBe("mention");
  expect(fast).not.toHaveBeenCalled();
  expect(await held()).toEqual([["agent:assistant", 1], ["first-look:first-look", 2]]);
});

it("原来规则快看份额会拦住接着查，共用后本人点卡片不受两级自动上限影响", async () => {
  Object.assign(app.config.firstLook, { ladder: "shared", rulePerDay: 1, perDay: { quick: 1, deep: 0 } });
  const [first] = await runActions(app, await rule(true), event("om_continue"), "");
  const look = await getRun(app, first.runId!);
  look.status = "done";
  look.output = { delivered: { to: "dm" }, firstLookResult: { outcome: "answered", text: "周一" } };
  await expect(continueFromCard(app, look, userId, "再核对一下")).resolves.toMatchObject({ how: "started" });
  expect(await held()).toEqual([]);
  expect((await ladderToday(app, userId)).deep.used).toBe(0);
});

it("原来持续跟进只看自己的新开份额，共用后还看已被关注用完的深查总数，两处拦截各记一次", async () => {
  app.config.firstLook.ladder = "shared";
  app.config.firstLook.perDay.deep = 1;
  const turn = fakeTurn();
  await invoke(await watchBatch(userId));
  const { context } = await saveSituation(app, userId, {
    name: "项目 A 跟进", note: "核对进度", rule: { judge: "code", conditions },
    knobs: { instanceKey: "chat", batchMinutes: 0, maxPerDay: 1 },
  });
  const { runId } = await routeSituation(app, context, event("om_start"), "rule");
  expect(await invoke(await getRun(app, runId!))).toMatchObject({ quiet: true, prefiltered: "今天的深查次数已到上限" });
  await expect(routeSituation(app, context, event("om_later", "oc_other"), "rule")).rejects.toThrow(/今天开始跟进的次数已到上限/);
  expect(turn).toHaveBeenCalledOnce();
  expect(await held()).toEqual([["ask:assistant", 2]]);
  expect((await ladderToday(app, userId)).deep.used).toBe(1);
});

it("共用阶梯按实例时区过零点，两级分别归零。手动接着查沿用原路", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-19T14:59:59Z"));
  app.config.firstLook.ladder = "shared";
  app.config.firstLook.perDay = { quick: 1, deep: 1 };
  for (const kind of ["quick", "deep"] as const) {
    expect(await takeLadder(app, userId, kind)).toBe(true);
    expect(await takeLadder(app, userId, kind)).toBe(false);
  }
  expect(await held()).toEqual([["agent:assistant", 1], ["first-look:first-look", 1]]);
  const turn = fakeTurn();
  await invoke(await watchBatch(userId, { firstLookRequested: "look" }));
  expect(turn).toHaveBeenCalledOnce();
  expect(await ladderToday(app, userId)).toEqual({ quick: { used: 1, limit: 1 }, deep: { used: 1, limit: 1 } });
  vi.setSystemTime(new Date("2026-12-19T15:00:00Z"));
  expect(await held()).toEqual([]);
  expect(await ladderToday(app, userId)).toEqual({ quick: { used: 0, limit: 1 }, deep: { used: 0, limit: 1 } });
  expect(await takeLadder(app, userId, "quick")).toBe(true);
  expect(await takeLadder(app, userId, "deep")).toBe(true);
});

it.each(["rule", "watch"])("原来 %s 的快看交给深查，现在总数只剩一次时也只扣一次", async actor => {
  Object.assign(app.config.firstLook, { ladder: "shared", perDay: { quick: 1, deep: 1 } });
  vi.spyOn(runner, "runRole").mockImplementation(async (_, input) => {
    await setRunOutput(app, input.runId!, { firstLook: { outcome: "escalate", text: "", next: "核对日期" } });
    return { ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  const turn = fakeTurn();
  const message = event("om_more");
  let id: string;
  if (actor === "rule") {
    id = (await runActions(app, await rule(true), message, ""))[0].runId!;
  } else {
    const c = await saveContext(app, { userId, kind: "place", chats: ["oc_project"], knobs: { firstLook: true, listen: "all" } });
    id = (await queueListenLook(app, c, message.chat!, { id: "om_more", text: "何时验收？", sender: "小王", at: message.at }))!;
  }
  const out = await invoke(await getRun(app, id));
  const next = await getRun(app, (out!.deep as { runId: string }).runId);
  expect(next.kind).toBe(actor === "rule" ? "agent" : "ask");
  if (actor === "watch") {
    await invoke(next);
    expect(turn).toHaveBeenCalledOnce();
  }
  expect(await ladderToday(app, userId)).toEqual({ quick: { used: 1, limit: 1 }, deep: { used: 1, limit: 1 } });
  expect(await held()).toEqual([]);
});
