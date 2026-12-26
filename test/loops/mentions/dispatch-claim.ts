import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testHome } from "../../helpers.ts";
import { one } from "../../../src/core/db.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { dispatchLarkMessages } from "../../../src/adapters/channels/lark/messages/dispatch.ts";
import { persistChatMessages } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { cancelRun, getRun, listRuns, startWorker, stopWorker, updateQueuedRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import * as decisions from "../../../src/kernel/asks/decision-log.ts";
import { messageClaims } from "../../../src/kernel/runs/handling.ts";
import { mentionUsage, runMention } from "../../../src/loops/mentions/mentions.ts";
import { attachRuleReturns } from "../../../src/loops/mentions/rule-return.ts";
import * as triage from "../../../src/loops/mentions/triage.ts";
import { saveRule } from "../../../src/loops/rules/store.ts";
import { startSituation } from "../../../src/loops/situations/instances.ts";
import { saveSituation } from "../../../src/loops/situations/settings.ts";

// startWorker 每个进程只启动一次。两个模式用独立的测试文件复跑同一组认领和重启场景。
export function dispatchClaimScenarios(ladder: "legacy" | "shared") {
const owner = "ou_me", userId = "owner";
const chat = { id: "oc_project", name: "项目 A", kind: "group" } as const;
const conditions = { field: "message.text", op: "contains", value: "验收" } as const;
const notice = { action: "notify", what: "验收时间", handler: "assistant", urgency: "urgent", canProgress: false, reason: "需要确认", by: "设置" } as const;
let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp(await testHome({ firstLook: { ladder }, lark: { ownerOpenId: owner, replyClaim: "single" } }));
  setLarkCliForTests(async () => ({ data: { messages: [] } }));
  vi.spyOn(triage, "triageMaterial").mockResolvedValue({});
  vi.spyOn(triage, "triage").mockResolvedValue(notice);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLarkCliForTests(null);
  await setImmediate();
  await app.events.emit("close");
  app.db.close();
});

async function waitingRule() {
  await saveRule(app, {
    name: "验收时间", description: "查验收时间", enabled: true, trigger: { event: "message", waitMinutes: 10 }, conditions,
    actions: [{ type: "agent", spec: "assistant", task: "查验收时间", ownTopic: false, reply: "none" }],
  });
}

async function dispatch(id: string, text = "何时验收？") {
  const sender = { id: "ou_wang", name: "小王" };
  const messages = [{ message_id: id, chat_id: chat.id, sender: { ...sender, sender_type: "user" }, msg_type: "text",
    content: text, mentions: [{ id: owner }], create_time: String(Date.now()) }];
  await persistChatMessages(app, { chatId: chat.id, name: chat.name, spaceId: "personal", messages, owner });
  await dispatchLarkMessages(app, {
    route: "personal", chatId: chat.id, name: chat.name, kind: chat.kind, userId, owner, messages,
    ruleEvents: async () => [{ key: `lark:${id}`, kind: "message", at: new Date().toISOString(), via: "capture",
      chat, sender: { ...sender, kind: "user" }, message: { id, text, type: "text", mentionsOwner: true, mentionsBot: false } }],
  });
  return (await listRuns(app, { kind: "mention" }))[0].id;
}

const claims = (messageId: string) => messageClaims(app, { channel: "lark", messageId, userId, entry: "mention" });
const attempt = async (runId: string) => runMention({ app, run: await getRun(app, runId), signal: new AbortController().signal, event: vi.fn(), output: vi.fn() });
const reminders = async () => (await one<{ n: number }>(app.db, "select count(*) n from notifications"))!.n;

it("原来只等持续跟进的帮你回复，现在等它判断归属，判为无关后有人找你才分诊提醒", async () => {
  const { context } = await saveSituation(app, userId, { name: "验收", note: "核对时间", rule: { judge: "code", conditions } });
  await startSituation(app, userId, context.id, "项目 A 已开始验收");
  let decide!: (result: decisions.SceneResult) => void;
  const judge = vi.spyOn(decisions, "decideScene").mockReturnValueOnce(new Promise(resolve => { decide = resolve; }));
  const id = "om_situation", runId = await dispatch(id);
  await vi.waitFor(() => expect(judge).toHaveBeenCalledOnce());
  expect((await claims(id).lease())?.actor).toBe("situation");
  await expect(attempt(runId)).rejects.toMatchObject({ wait: { input: { wait: { kind: "claim" } } } });
  expect(triage.triage).not.toHaveBeenCalled();
  expect(await reminders()).toBe(0);
  decide({ id: "d_example", by: "测试", taken: "unrelated", choice: "unrelated", probabilities: {}, lowered: false, threshold: 0.6, confidence: null });
  await vi.waitFor(async () => expect((await claims(id).lease())?.actor).toBe("mention"));
  await attempt(runId);
  expect(triage.triage).toHaveBeenCalledOnce();
  expect(await reminders()).toBe(1);
  expect((await claims(id).lease())?.status).toBe("done");
});

it("原来只看规则还在排队，现在到期就由有人找你接手，原来的规则记录仍在", async () => {
  await waitingRule();
  const id = "om_expired", runId = await dispatch(id);
  await vi.waitFor(async () => expect(await listRuns(app, { kind: "rule-fire" })).toHaveLength(1));
  const claim = claims(id);
  expect(await claim.lease()).toMatchObject({ actor: "rule", status: "waiting" });
  await expect(attempt(runId)).rejects.toMatchObject({ at: new Date((await claim.lease())!.expiresAt).toISOString() });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime((await claim.lease())!.expiresAt + 1);
  expect((await claim.rule())?.waiting).toBe(true);
  await attempt(runId);
  expect(await reminders()).toBe(1);
  expect(await claim.lease()).toMatchObject({ actor: "mention", status: "done" });
});

it("同一话题原来合批分诊，现在新消息按时提醒，等规则的那条留在原队列接着等", async () => {
  await waitingRule();
  const pending = "om_pending", fresh = "om_fresh";
  const runId = await dispatch(pending);
  await vi.waitFor(async () => expect(await listRuns(app, { kind: "rule-fire" })).toHaveLength(1));
  const until = (await claims(pending).lease())!.expiresAt;
  await updateQueuedRun(app, runId, {
    input: { ...(await getRun(app, runId)).input, wait: { kind: "claim", keys: [pending], until }, ingestBy: new Date().toISOString() },
    notBefore: new Date(until).toISOString(),
  });
  expect(await dispatch(fresh, "请确认评审时间")).toBe(runId);
  expect(Date.parse((await one<{ at: string }>(app.db, "select not_before as at from runs where id=?", runId))!.at)).toBeLessThan(until);
  await setImmediate();
  await attempt(runId);
  const after = await getRun(app, runId);
  expect(after.input.messageIds).toEqual([fresh]);
  expect((await listRuns(app, { kind: "mention" })).find(r => r.id !== runId)).toMatchObject({
    lane: after.lane, input: { messageIds: [pending], wait: { kind: "claim", until } },
  });
  expect(await reminders()).toBe(1);
  expect((await one<{ body: string }>(app.db, "select body from notifications"))!.body).toContain("请确认评审时间");
  expect((await claims(pending).lease())?.status).toBe("waiting");
});

it("原来分诊期间规则迟到仍会先提醒，现在等规则交回后沿用原结论，只分诊一次", async () => {
  attachRuleReturns(app);
  const id = "om_late", runId = await dispatch(id);
  vi.mocked(triage.triage).mockImplementationOnce(async () => {
    await waitingRule();
    await dispatch(id);
    return notice;
  });
  await attempt(runId);
  expect(await reminders()).toBe(0);
  expect((await claims(id).lease())?.actor).toBe("rule");
  const held = (await listRuns(app, { kind: "mention" })).find(r => r.parentId === runId)!;
  expect(held.input.wait).toMatchObject({ kind: "claim", keys: [id] });
  await vi.waitFor(async () => expect(await listRuns(app, { kind: "rule-fire" })).toHaveLength(1));
  await cancelRun(app, (await listRuns(app, { kind: "rule-fire" }))[0].id);
  expect((await claims(id).lease())?.actor).toBe("mention");
  await attempt(held.id);
  expect(await reminders()).toBe(1);
  expect(triage.triage).toHaveBeenCalledOnce();
  expect((await mentionUsage(app, "owner")).triage).toBe(1);
});

it("原来重启后等判断的运行会直接醒来，现在重开库仍等规则，规则取消后唤醒同一次运行", async () => {
  await waitingRule();
  const id = "om_restart", runId = await dispatch(id);
  await vi.waitFor(async () => expect(await listRuns(app, { kind: "rule-fire" })).toHaveLength(1));
  const [rule] = await listRuns(app, { kind: "rule-fire" });
  // 重启时进程里的判断标记已经消失，旧的等待点会把分诊提前到现在。
  const wait = { kind: "rules", keys: [`lark:${id}`] };
  await updateQueuedRun(app, runId, { input: { ...(await getRun(app, runId)).input, wait, ingestBy: new Date().toISOString() },
    notBefore: new Date(Date.now() + 8 * 60_000).toISOString() });
  const home = app.home;
  await app.events.emit("close");
  app.db.close();
  app = await testApp(home);
  attachRuleReturns(app);
  try {
    await startWorker(app);
    await vi.waitFor(async () => expect((await getRun(app, runId)).input.wait).toMatchObject({ kind: "claim", keys: [id] }), { timeout: 5000 });
    expect((await claims(id).lease())?.actor).toBe("rule");
    expect((await mentionUsage(app, "owner")).triage).toBe(0);
    expect(await reminders()).toBe(0);
    await cancelRun(app, rule.id);
    expect((await waitForRun(app, runId)).output.triage).toMatchObject({ action: "notify" });
    expect(await listRuns(app, { kind: "mention" })).toHaveLength(1);
    expect(await reminders()).toBe(1);
  } finally {
    stopWorker();
  }
}, 15_000);
}
