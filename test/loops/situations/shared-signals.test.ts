import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { prefilterBatch } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { createUser } from "../../../src/core/users.ts";
import { getRun } from "../../../src/kernel/agent/run/runs.ts";
import { threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import * as decision from "../../../src/kernel/asks/decision.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import * as runAs from "../../../src/loops/rules/run-as.ts";
import * as fast from "../../../src/loops/situations/first-look.ts";
import { listSituations, routeSituation } from "../../../src/loops/situations/instances.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp();
  vi.spyOn(decision, "decisionReady").mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  app.db.close();
});

async function start(byChat: boolean, forMember?: string) {
  const c = await saveContext(app, { kind: "situation", userId: "owner", name: "项目 A", note: "核对进展",
    knobs: { reply: "shadow", firstLook: true, listen: "relevant", prefilter: true, forMember, ...(byChat ? { instanceKey: "chat" as const } : {}) } });
  const signal = (id: string) => routeSituation(app, c, { kind: "message", key: `lark:${id}`, at: new Date().toISOString(), via: "test",
    chat: { id: "oc_demo", name: "项目 A", kind: "group" }, message: { id, text: "项目 A 进展", type: "text", mentionsOwner: false, mentionsBot: false } }, "rule");
  await signal("om_first");
  const [round] = await listSituations(app, "owner", { contextId: c.id });
  const row = async (id: string) => (await threadMessages(app, round.conversationId)).find(m => m.meta.situationEvent === `lark:${id}`)!;
  return { round, signal, row };
}

it.each([
  ["legacy", false, ["situation", "watch"]],
  ["shared", false, ["situation"]],
  ["shared", true, ["watch"]],
] as const)("%s 按群=%s，归属与批次预筛合计只问应问的题", async (ladder, byChat, tasks) => {
  app.config.firstLook.ladder = ladder;
  const { round, signal, row } = await start(byChat);
  const judge = vi.spyOn(decision, "decide").mockResolvedValue({ choice: "yes", by: "示例模型", probabilities: { yes: 0.9 }, confidence: 0.9 });
  if (!byChat) judge.mockResolvedValueOnce({ choice: round.id, by: "示例模型", probabilities: { [round.id]: 0.9 }, confidence: 0.9 });
  await signal("om_next");
  const next = await row("om_next");
  expect(next.meta.situationLookRun).toBeUndefined();
  expect(await prefilterBatch(app, round.conversationId, [next])).toBeNull();
  expect(judge.mock.calls.map(call => call[3]?.task)).toEqual(tasks);
});

it("已同意为成员做的跟进仍按旧流程归属、预筛，后续信号只做预查", async () => {
  app.config.firstLook.ladder = "shared";
  app.config.firstLook.situationFollowup = true;
  await createUser(app, { id: "member", name: "小林" });
  vi.spyOn(runAs, "consented").mockResolvedValue(true);
  const { round, signal, row } = await start(false, "member");
  const judge = vi.spyOn(decision, "decide")
    .mockResolvedValueOnce({ choice: round.id, by: "示例模型", probabilities: { [round.id]: 0.9 }, confidence: 0.9 })
    .mockResolvedValueOnce({ choice: "yes", by: "示例模型", probabilities: { yes: 0.9 }, confidence: 0.9 });
  await signal("om_next");
  const next = await row("om_next");
  expect(next.meta.situationLookRun).toBeUndefined();
  expect(await prefilterBatch(app, round.conversationId, [next])).toBeNull();
  expect(judge.mock.calls.map(call => call[3]?.task)).toEqual(["situation", "watch"]);
});

it.each([
  ["legacy", true, false],
  ["shared", false, false],
  ["shared", true, true],
] as const)("%s 后续快看开关=%s，另排快看=%s，预查只跑一处", async (ladder, enabled, expected) => {
  app.config.firstLook.ladder = ladder;
  app.config.firstLook.situationFollowup = enabled;
  const probe = vi.spyOn(fast, "probeSituationSignal").mockResolvedValue("项目 A 的预查结果");
  const { round, signal, row } = await start(true);
  expect((await row("om_first")).meta.situationLookRun).toBeTypeOf("string");
  await signal("om_next");
  const next = await row("om_next");
  const id = next.meta.situationLookRun;
  if (expected) {
    expect(probe).not.toHaveBeenCalled();
    expect(await getRun(app, String(id))).toMatchObject({ kind: "first-look", lane: round.conversationId,
      input: { source: "situation", messages: [{ id: "om_next" }] } });
  } else {
    expect(id).toBeUndefined();
    expect(probe).toHaveBeenCalledOnce();
    expect(next.text).toContain("项目 A 的预查结果");
  }
});
