import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { getRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { scriptAction, scriptTrigger, type ScriptInput, type ScriptDecision } from "../../../../../src/loops/rules/script.ts";
import { saveRule } from "../../../../../src/loops/rules/store.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { buildCard, getInteraction, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { scriptCard } from "../../../../../src/adapters/channels/lark/cards/renderers/rules-cards.ts";
import * as people from "../../../../../src/adapters/channels/lark/identity/lark-people.ts";
import { registerChannel } from "../../../../../src/kernel/channels/registry.ts";
import { larkChannelInstance } from "../../../../../src/adapters/channels/lark/channel/instance.ts";
import { proposalCard } from "../../../../../src/adapters/channels/lark/cards/renderers/rules-cards.ts";
import { proposeProbe, getProbe, type Proposal, type ProposalDecision } from "../../../../../src/loops/rules/probes/probes.ts";
import * as db from "../../../../../src/core/db.ts";
import "../../../../../src/adapters/channels/lark/hooks/rules-cards.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const sent: any[] = [];
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-13T11:00:00Z"));
  app = await testApp();
  app.config.timezone = "Asia/Shanghai";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  sent.length = 0;
  const send = async (args: unknown) => { sent.push(args); return { code: 0, data: { message_id: `om_card_${sent.length}` } }; };
  setLarkClient({ im: { message: { create: send, patch: async () => ({ code: 0 }) } } });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); setLarkClient(null); syncModules({}); app.db.close(); });

const fixtures = JSON.parse(readFileSync(new URL("./rules-card-fixtures/script.json", import.meta.url), "utf8")) as { input: ScriptInput; state?: ScriptDecision["state"]; expected: unknown }[];
it("脚本卡和处理后的卡逐字段等于迁移前的 JSON", () => {
  for (const { input, state, expected } of fixtures) expect(buildCard(scriptCard(input, scriptTrigger(input), state, undefined, "Asia/Shanghai") as never)).toEqual(expected);
});

const event = fixtures[0].input.event;
const action = { type: "script" as const, runtime: "node" as const, code: "console.log('示例')", timeoutSec: 20, approval: { by: "owner" as const } };
async function rule(a = action) {
  return saveRule(app, { name: "项目 A", description: "核对导出", enabled: true, trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "导出" }, judge: "code", actions: [a] }, "user", "owner");
}
const click = (messageId: string, act: string, who = "ou_owner") => handleCardAction(app, { operator: { open_id: who }, context: { open_message_id: messageId }, action: { value: { action: act } } });
it.each([true, false])("脚本保留原批准权限和提醒，并发点击只处理一次：%s", async approve => {
  const r = await scriptAction(app, await rule(), action, event, "");
  const [row] = await all<{ id: string; payload: string; allowed: string; message_id: string; purpose: string }>(app.db, "select id,payload,allowed,message_id,purpose from card_interactions");
  expect(row.purpose).toBe("rule-script"); expect(JSON.parse(row.allowed)).toEqual(["ou_owner"]);
  await createUser(app, { id: "reader", name: "小林" }); await linkIdentity(app, "reader", "lark", "ou_reader", { kind: "alias" });
  const denied = await handleCardAction(app, { operator: { open_id: "ou_reader" }, context: { open_message_id: row.message_id }, action: { value: { action: "approve" } } }, async id => id === "ou_owner" ? "本人" : "小林");
  expect(denied.toast).toEqual({ type: "error", content: "只有 本人 可以处理，已提醒" });
  expect((await all<{ body: string }>(app.db, "select body from notifications")).map(n => n.body)).toContain("小林点了卡片上的按钮，这张卡片只有你能点，没有执行。要照做就去卡片上点，不做也可以在会话里回他。");
  const replies = await Promise.all([click(row.message_id, approve ? "approve" : "decline"), click(row.message_id, approve ? "approve" : "decline")]);
  expect(replies.filter(r => r.toast.content === (approve ? "已批准，开始执行" : "不执行"))).toHaveLength(1);
  expect((await getRun(app, r.runId!)).input.approval).toMatchObject({ status: approve ? "approved" : "declined", decidedBy: "本人" });
  expect((await getInteraction(app, row.id))?.status).toBe("done");
  expect(await all(app.db, "select id from asks")).toEqual([]);
  expect(await listAsks(app, { userId: "owner" })).toEqual([]);
});
it("脚本过期后点击仍取消运行并画原来的过期卡", async () => {
  const r = await scriptAction(app, await rule(), action, event, "");
  await run(app.db, "update runs set created_at = ? where id = ?", "2020-01-01T00:00:00Z", r.runId!);
  const [row] = await all<{ message_id: string }>(app.db, "select message_id from card_interactions");
  const reply = await click(row.message_id, "approve");
  expect(JSON.stringify(reply.card)).toContain("已过期，没有执行");
  expect((await getRun(app, r.runId!)).status).toBe("cancelled");
});
it("没有 omem 用户的审批人继续收到原权限的旧卡", async () => {
  vi.spyOn(people, "resolveMention").mockResolvedValue({ userId: "ou_external", name: "小林", email: null });
  const a = { ...action, approval: { by: "person", person: "小林" } } as unknown as typeof action;
  await scriptAction(app, await rule(a), a, event, "");
  const [row] = await all<{ purpose: string; allowed: string }>(app.db, "select purpose,allowed from card_interactions");
  expect(row.purpose).toBe("rule-script"); expect(JSON.parse(row.allowed)).toEqual(["ou_external"]);
  expect(await all(app.db, "select id from asks")).toHaveLength(0);
});
it("飞书关闭时没有审批处理者，沿用没有机器人身份时的错误", async () => {
  app.config.modules.disabled = ["lark"]; syncModules(app.config);
  await expect(scriptAction(app, await rule(), action, event, "")).rejects.toThrow("主机器人还不知道你是谁，没法发审批卡片");
  expect(await all(app.db, "select id from asks")).toHaveLength(0); expect(sent).toHaveLength(0);
});

const proposalFixtures = JSON.parse(readFileSync(new URL("./rules-card-fixtures/probes.json", import.meta.url), "utf8")) as { proposal: Proposal; state?: ProposalDecision; expected: unknown }[];
it("探针待保存、已保存和不要的卡逐字段等于迁移前 JSON", () => {
  for (const { proposal, state, expected } of proposalFixtures) expect(buildCard(proposalCard(proposal, state, "Asia/Shanghai") as never)).toEqual(expected);
});
it.each(["save", "drop"])("飞书实例已登记时探针仍发原卡，%s 只生效一次", async act => {
  const stop = registerChannel(app, larkChannelInstance(app, "main"));
  try {
    const proposal = proposalFixtures[0].proposal;
    await proposeProbe(app, { runId: null }, proposal);
    const [inter] = await all<{ id: string; purpose: string; payload: string; allowed: string; message_id: string }>(app.db, "select id,purpose,payload,allowed,message_id from card_interactions");
    expect(inter.purpose).toBe("probe-proposal"); expect(JSON.parse(inter.allowed)).toEqual(["ou_owner"]);
    expect(JSON.parse(inter.payload)).toMatchObject({ holder: "ou_owner" });
    expect(sent[0].data.receive_id).toBe("ou_owner");
    await createUser(app, { id: "reader", name: "小王" }); await linkIdentity(app, "reader", "lark", "ou_reader", { kind: "alias" });
    const denied = await handleCardAction(app, { operator: { open_id: "ou_reader" }, context: { open_message_id: inter.message_id }, action: { value: { action: act } } }, async id => id === "ou_owner" ? "本人" : "小王");
    expect(denied.toast).toEqual({ type: "error", content: "只有 本人 可以处理，已提醒" });
    expect((await all<{ body: string }>(app.db, "select body from notifications")).map(n => n.body)).toContain("小王点了卡片上的按钮，这张卡片只有你能点，没有执行。要照做就去卡片上点，不做也可以在会话里回他。");
    const replies = await Promise.all([click(inter.message_id, act), click(inter.message_id, act)]);
    expect(replies.filter(r => r.toast.content === (act === "save" ? "已保存" : "不要了"))).toHaveLength(1);
    expect(await all(app.db, "select id from asks")).toEqual([]);
    expect((await getProbe(app, proposal.name))?.via ?? null).toBe(act === "save" ? "proposal" : null);
    expect(await all(app.db, "select target from owner_choices where kind = 'probe'")).toHaveLength(act === "save" ? 0 : 1);
    expect((await click(inter.message_id, act)).toast.content).toBe("已经处理过了");
    expect(await listAsks(app, { userId: "owner" })).toHaveLength(0);
  } finally { stop(); }
});
it("探针保存失败保留可点击卡片，恢复后可再点保存", async () => {
  const proposal = proposalFixtures[0].proposal;
  await proposeProbe(app, { runId: null }, proposal);
  const [inter] = await all<{ id: string; message_id: string }>(app.db, "select id,message_id from card_interactions");
  const originalRun = db.run;
  const spy = vi.spyOn(db, "run").mockImplementation((database, sql, ...params) => {
    if (sql.startsWith("insert into kv")) throw new Error("暂时不可用");
    return Reflect.apply(originalRun, undefined, [database, sql, ...params]);
  });
  expect((await click(inter.message_id, "save")).toast.type).toBe("error");
  expect(await one(app.db, "select status,handled_at,handled_by from card_interactions where id = ?", inter.id)).toEqual({ status: "open", handled_at: null, handled_by: null });
  spy.mockRestore();
  expect((await click(inter.message_id, "save")).toast.content).toBe("已保存");
});
it("飞书关闭时探针提议沿用未知机器人身份的错误，不建提问", async () => {
  app.config.modules.disabled = ["lark"]; syncModules(app.config);
  await expect(proposeProbe(app, { runId: null }, proposalFixtures[0].proposal)).rejects.toThrow("主机器人还不知道你是谁，没法发只给你看的卡片");
  expect(await all(app.db, "select id from asks")).toHaveLength(0); expect(sent).toHaveLength(0);
});
it("指定用户审批的卡保留点击当时的署名和原答题人", async () => {
  await createUser(app, { id: "approver", name: "小林" }); await linkIdentity(app, "approver", "lark", "ou_approver", { kind: "alias" });
  vi.spyOn(people, "resolveMention").mockResolvedValue({ userId: "ou_approver", name: "小林", email: null });
  const a = { ...action, approval: { by: "person", person: "小林" } } as unknown as typeof action;
  const r = await scriptAction(app, await rule(a), a, event, "");
  const [row] = await all<{ message_id: string; allowed: string; payload: string }>(app.db, "select message_id,allowed,payload from card_interactions");
  expect(JSON.parse(row.allowed)).toEqual(["ou_approver"]);
  expect(await all(app.db, "select id from asks")).toEqual([]);
  expect((await click(row.message_id, "approve")).toast.type).toBe("error");
  const result = await handleCardAction(app, { operator: { open_id: "ou_approver" }, context: { open_message_id: row.message_id }, action: { value: { action: "approve" } } }, async () => "小林（审批人）");
  expect(result.toast.content).toBe("已批准，开始执行");
  expect((await getRun(app, r.runId!)).input.approval).toMatchObject({ decidedBy: "小林（审批人）" });
});
it("脚本运行归属变了时保留原错误，卡片仍按旧路关闭", async () => {
  const r = await scriptAction(app, await rule(), action, event, "");
  const [row] = await all<{ id: string; message_id: string }>(app.db, "select id,message_id from card_interactions");
  await createUser(app, { id: "reader", name: "小王" });
  await run(app.db, "update runs set user_id = ? where id = ?", "reader", r.runId!);
  const reply = await click(row.message_id, "approve");
  expect(reply.toast.type).toBe("error"); expect(reply.toast.content).toContain("这台机器的主人");
  expect((await getInteraction(app, row.id))?.status).toBe("done");
  expect((await click(row.message_id, "approve")).toast.content).toBe("已经处理过了");
});
