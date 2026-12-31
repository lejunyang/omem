import type { App } from "../src/core/app.ts";
import { addMember, createUser } from "../src/core/users.ts";
import { saveRole } from "../src/kernel/identity/permissions.ts";
import { addMessage, createThread } from "../src/kernel/agent/session/threads.ts";
import { registerChannel } from "../src/kernel/channels/registry.ts";
import { saveTracking } from "../src/context/items/tracking/settings.ts";
import { bindRequest } from "../src/loops/flows/requests/policy.ts";
import { addItemEvent, upsertItem } from "../src/context/items/store.ts";
import { createRun } from "../src/kernel/agent/run/runs.ts";
import { saveFlow } from "../src/loops/flows/definitions.ts";
import { answerAsk, createAsk, getAsk } from "../src/kernel/asks/asks.ts";
import { reportStage, startFlow } from "../src/loops/flows/engine.ts";
import { getStage } from "../src/loops/flows/store.ts";
import { flowQuestionCard } from "../src/loops/flows/stages/dependencies.ts";

/** A real stage and a child with an inert question. No installation handler, package download or grant. */
export async function seedFlowDecision(app: App, spaceId: string) {
  const item = await upsertItem(app, undefined, { spaceId, kind: "todo", title: "部分退款改造 · 前端复审" }, "user");
  await startFlow(app, item.id, { name: "变更复审", stages: [
    { id: "prepare", name: "准备评审环境", by: { run: {} }, note: "按仓库指定的版本准备依赖。", effect: "local", fixed: false },
    { id: "review", name: "核对改动", by: "wait", note: "核对按商品行退款的计算结果。", fixed: false },
    { id: "share", name: "分享结论", by: "owner", fixed: false },
  ] }, { actor: "owner", userId: item.userId });
  const parentId = (await getStage(app, item.id, "prepare")).control.runId!;
  const job = await createRun(app, { kind: "agent", spaceId, parentId, userId: item.userId, title: "前端复审", input: { itemId: item.id } });
  const question = [
    "商城前端需要 `workkit 2.4.0`。确认后安装 `@example/workkit@2.4.0`，再按项目要求运行 `workkit install`。",
    "只安装到独立目录，不改默认版本。仓库或全局授权也适用于有交办权限的成员。换工具、来源、版本要求或安装动作时会重新询问。",
  ].join("\n\n");
  const stageCard = await flowQuestionCard(app, job, item.userId, "等你批准安装", question);
  if (!stageCard) throw new Error("演示阶段没有关联到提问");
  const ask = await createAsk(app, { userId: item.userId, runId: job.id, question, allowText: false,
    options: ["只允许这次", "允许这个仓库", "允许所有仓库", "不允许"].map(label => ({ label })), context: { stageCard } });
  await reportStage(app, item.id, "prepare", { state: "blocked", note: "按仓库指定的版本准备依赖，批准后原复审继续。", waitingOn: "你确认安装", wait_for: job.id },
    { actor: "assistant", userId: item.userId, runId: parentId });
  return { item, ask };
}

/** Run the real local request stage with a synthetic team, no issuance or delivery to an external service. */
export async function seedAcceptance(app: App, spaceId: string, thread?: string) {
  const reviewer = "demo-reviewer";
  await createUser(app, { id: reviewer, name: "小陈" });
  await saveRole(app, { id: "demo-review", name: "验收成员", scope: "space", permissions: ["space.read", "items.view", "work.view"] });
  await addMember(app, spaceId, reviewer, "demo-review");
  const previous = "demo-earlier-reviewer";
  await createUser(app, { id: previous, name: "小周" });
  await addMember(app, spaceId, previous, "demo-review");
  const conversationId = thread ?? (await createThread(app, { channel: "web", userId: "owner", spaceId, title: "本次交付" })).id;
  const { pmo } = await saveTracking(app, spaceId, "owner", {
    pmo: { mode: "assist", tickets: false, conversations: [conversationId] },
    roles: [{ id: "reviewers", label: "业务验收", who: reviewer }],
  });
  const begin = async (item: { id: string; userId: string }) => {
    await addItemEvent(app, item.id, "request", "已确认本次交付范围", "owner");
    await bindRequest(app, item.id, { spaceId, conversationId, revision: pmo!.revision! });
    await startFlow(app, item.id, "demo-local-review", { actor: "owner", userId: item.userId });
    return async () => getAsk(app, (await getStage(app, item.id, "accept")).askId!);
  };
  await saveFlow(app, JSON.stringify({ id: "demo-local-review", name: "交付核实", stages: [
    { id: "accept", name: "业务验收", by: "wait", acceptance: { independent: true, role: "reviewers" }, fixed: true, note: "核对商品明细、退款合计与尾差去向。" },
  ] }), "owner");
  const prior = await begin(await upsertItem(app, undefined, { spaceId, title: "核对运费退款总额", kind: "todo" }, "user"));
  await answerAsk(app, (await prior()).id, { value: { reviewer: previous, version: "第 1 版，运费只退一次" }, by: "owner" });
  await answerAsk(app, (await prior()).id, { choice: 0, by: previous });
  const item = await upsertItem(app, undefined, { spaceId, title: "按商品行核对退款金额", detail: "拆成多行时总金额不变，尾差归最后一行。", kind: "todo" }, "user");
  const ask = await begin(item);
  return { item, ask, reviewer };
}

/** A local-only channel for the approval screen. Never connects to anyone. */
export async function seedReceipt(app: App, spaceId: string) {
  const reviewer = "demo-accounting", channel = "sample", chatId = "room", topicId = "may";
  await createUser(app, { id: reviewer, name: "小陶" });
  await saveRole(app, { id: "demo-bill-reviewer", name: "对账验收", scope: "space", permissions: ["space.read", "items.view", "work.view"] });
  await addMember(app, spaceId, reviewer, "demo-bill-reviewer");
  registerChannel(app, {
    id: channel, provider: channel, label: "演示", caps: { topics: true }, maxLength: 4000,
    direct: () => null, inChat: async id => id === chatId, send: async () => ({ channel, chatId, topicId, messageId: "received" }),
  });
  const thread = await createThread(app, { channel, key: chatId + "#" + topicId, spaceId, title: "对账小组 · 月末结算", userId: "owner", settings: { group: true } });
  const { pmo } = await saveTracking(app, spaceId, "owner", { pmo: { mode: "assist", tickets: false, conversations: [thread.id] } });
  const ref = await addMessage(app, thread.id, "user", "安排按渠道核对入账金额", null, { externalId: "order-one" });
  const item = await upsertItem(app, undefined, { spaceId, title: "按渠道核对入账金额", kind: "todo", sourceRefs: ["msg:" + ref] }, "user");
  await addItemEvent(app, item.id, "request", "已确认本次交付范围", "owner");
  await bindRequest(app, item.id, { spaceId, conversationId: thread.id, revision: pmo!.revision! });
  await startFlow(app, item.id, { name: "交付跟踪", stages: [
    { id: "accept", name: "业务验收", by: "wait", acceptance: { independent: true }, fixed: true },
  ] }, { actor: "owner", userId: item.userId });
  await answerAsk(app, (await getStage(app, item.id, "accept")).askId!, {
    value: { reviewer, version: "第 2 版，对照三份渠道账单核实日期和金额。" }, by: item.userId,
  });
}
