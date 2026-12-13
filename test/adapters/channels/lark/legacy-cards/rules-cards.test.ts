import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../../helpers.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { createRun, getRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { answerAsk, createAsk, getAsk } from "../../../../../src/kernel/asks/asks.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { getInteraction, recordInteraction, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { legacyCardFor } from "../../../../../src/adapters/channels/lark/cards/legacy-cards.ts";
import { start as larkStart } from "../../../../../src/adapters/channels/lark/module/start.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { probeLegacyCard, scriptLegacyCard } from "../../../../../src/adapters/channels/lark/hooks/rules-cards.ts";
import { getProbe, proposalAskInput } from "../../../../../src/loops/rules/probes/probes.ts";
import { scriptAskInput, type ScriptInput } from "../../../../../src/loops/rules/script.ts";
import * as bot from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import * as messages from "../../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import * as docs from "../../../../../src/adapters/channels/lark/docs/lark-docs.ts";
import * as roll from "../../../../../src/adapters/channels/lark/messages/lark-chat-roll.ts";
import * as wiki from "../../../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import * as knowledge from "../../../../../src/adapters/channels/lark/docs/lark-knowledge.ts";
import * as auth from "../../../../../src/adapters/channels/lark/identity/lark-auth.ts";
import * as db from "../../../../../src/core/db.ts";

let app: ReturnType<typeof testApp>;
const requests: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-13T11:00:00Z"));
  app = testApp(); app.config.timezone = "Asia/Shanghai"; app.config.lark.enabled = true; app.config.lark.ownerOpenId = "ou_owner";
  createUser(app, { id: "reader", name: "小王" }); linkIdentity(app, "reader", "lark", "ou_reader", { kind: "alias" });
  requests.length = 0;
  setLarkClient({ im: { message: { create: async () => { requests.push("create"); return { code: 0 }; }, patch: async () => { requests.push("patch"); return { code: 0 }; } } } });
  setLarkCliForTests(async () => ({ code: 0, data: {} }));
  // The real module start still migrates; its connection and unrelated recovery jobs stay local.
  vi.spyOn(bot, "startLarkBot").mockResolvedValue({ stop() {} } as never);
  vi.spyOn(messages, "cleanUpLarkIds").mockResolvedValue(undefined);
  vi.spyOn(docs, "migrateMissingDocReaders").mockImplementation(() => {});
  vi.spyOn(docs, "resumeRefresh").mockReturnValue(false);
  vi.spyOn(roll, "startChatRollMigration").mockImplementation(() => {});
  vi.spyOn(wiki, "resumeCrawls").mockImplementation(() => {});
  vi.spyOn(knowledge, "backfillFailures").mockReturnValue(0);
  vi.spyOn(auth, "watchOwnerLogin").mockImplementation(() => {});
  vi.spyOn(auth, "cliUser").mockResolvedValue(null);
});
afterEach(() => { setLarkClient(null); setLarkCliForTests(null); vi.restoreAllMocks(); vi.useRealTimers(); syncModules({}); app.db.close(); });
const start = async () => { const stop = await larkStart.start!({ app, background: true }); await Promise.resolve(); stop?.(); };
const proposal = { name: "导出状态", description: "核对导出状态", runtime: "node" as const, code: "console.log('示例')", why: "先核对模板" };
const scriptInput: ScriptInput = { ruleId: "rule-a", ruleName: "项目 A", runtime: "node", code: "console.log('示例')", timeoutSec: 20,
  event: { key: "lark:om_example", kind: "message", at: "2026-12-13T11:00:00Z", via: "bot", message: { id: "om_example", text: "请核对导出", type: "text", mentionsOwner: false, mentionsBot: false } },
  approval: { by: "owner", status: "waiting", approver: { id: "ou_owner", idType: "open_id", name: "本人", why: "规则要本人批准" } } };
type Kind = "rule-script" | "probe-proposal";
let seq = 0;
function oldCard(kind: Kind, allowed = ["ou_owner"], payload?: Record<string, unknown>) {
  const job = kind === "rule-script" ? createRun(app, { userId: "owner", kind, title: "项目 A", input: scriptInput as never, notBefore: "2026-12-16T11:00:00Z" }) : null;
  const messageId = `om_old_${++seq}`;
  const id = recordInteraction(app, { messageId, chatId: null, conversationId: null, runId: job?.id ?? null, purpose: kind, allowed,
    payload: payload ?? (job ? { runId: job.id } : { proposal, at: "2026-12-13T11:00:00Z" }), bot: "main" });
  return { id, messageId, job };
}
const click = (card: { messageId: string }, act: string, who = "ou_owner") => handleCardAction(app, { operator: { open_id: who }, context: { open_message_id: card.messageId }, action: { value: { action: act } } });
const askIds = (card: string) => all<{ id: string }>(app.db, "select id from asks where json_extract(context, '$.legacyCard') = ? order by created_at,id", card).map(a => a.id);
function remoteAsk(kind: Kind, card: ReturnType<typeof oldCard>, userId = "owner") {
  const input = kind === "rule-script" ? scriptAskInput(app, card.job!.id, userId) : proposalAskInput(proposal, { runId: null }, userId);
  return createAsk(app, { ...input, context: { ...input.context, legacyCard: card.id } });
}
it.each<Kind>(["rule-script", "probe-proposal"])("%s 两次真实模块启动只换绑一次，原消息不发不改", async kind => {
  const card = oldCard(kind); const before = getInteraction(app, card.id)!;
  await start(); await start();
  expect(askIds(card.id)).toHaveLength(1);
  expect(getInteraction(app, card.id)).toMatchObject({ id: before.id, messageId: before.messageId, purpose: "ask", allowed: before.allowed, status: "open", payload: { ...before.payload, askId: askIds(card.id)[0], legacyPurpose: kind } });
  if (kind === "probe-proposal") expect(JSON.parse(one<{ context: string }>(app.db, "select context from asks where id = ?", askIds(card.id)[0])!.context).deliverTo).toEqual({ channel: "lark", chatId: "ou_owner", kind: "p2p" });
  expect(requests).toEqual([]);
});
it.each([ ["rule-script", "approve"], ["rule-script", "decline"], ["probe-proposal", "save"], ["probe-proposal", "drop"] ] as const)("%s 的旧按钮 %s 同样生效，权限和结果不变", async (kind, act) => {
  const card = oldCard(kind); await start();
  const id = askIds(card.id)[0];
  expect((await click(card, act, "ou_reader")).toast.content).toMatch(/^只有 .+ 可以处理/);
  await expect(answerAsk(app, id, kind === "rule-script" ? { approved: true, by: "reader" } : { choice: 0, by: "reader" })).rejects.toMatchObject({ status: 403 });
  const replies = await Promise.all([click(card, act), click(card, act)]);
  const toast = act === "approve" ? "已批准，开始执行" : act === "decline" ? "不执行" : act === "save" ? "已保存" : "不要了";
  expect(replies.filter(r => r.toast.content === toast)).toHaveLength(1);
  expect(getAsk(app, id)).toMatchObject({ status: "answered", answeredBy: "owner" });
  expect((await click(card, act)).toast.content).toBe("已经处理过了");
  if (kind === "rule-script") expect(getRun(app, card.job!.id).input.approval).toMatchObject({ status: act === "approve" ? "approved" : "declined", decidedBy: "本人" });
  else expect(getProbe(app, proposal.name)?.via ?? null).toBe(act === "save" ? "proposal" : null);
});
it.each<Kind>(["rule-script", "probe-proposal"])("%s 网页先答再点旧卡只处理一次", async kind => {
  const card = oldCard(kind); await start(); const id = askIds(card.id)[0];
  await answerAsk(app, id, kind === "rule-script" ? { approved: true, by: "owner" } : { choice: 0, by: "owner" });
  expect((await click(card, kind === "rule-script" ? "approve" : "save")).toast.content).toBe("已经处理过了");
});
it.each<Kind>(["rule-script", "probe-proposal"])("%s 缺少 payload 不换绑，保留原记录", async kind => {
  const card = oldCard(kind, ["ou_owner"], {}); const before = getInteraction(app, card.id);
  await start(); await start(); expect(getInteraction(app, card.id)).toEqual(before); expect(askIds(card.id)).toEqual([]);
});
it.each<Kind>(["rule-script", "probe-proposal"])("%s 外部审批人不换绑，旧分支效果只做一次", async kind => {
  const card = oldCard(kind, ["ou_external"]); const before = getInteraction(app, card.id);
  await start(); await start(); expect(getInteraction(app, card.id)).toEqual(before); expect(askIds(card.id)).toEqual([]);
  const act = kind === "rule-script" ? "approve" : "save";
  expect((await click(card, act, "ou_owner")).toast.type).toBe("error");
  expect((await click(card, act, "ou_external")).toast.type).toBe("success");
  expect((await click(card, act, "ou_external")).toast.content).toBe("已经处理过了");
});
it.each<Kind>(["rule-script", "probe-proposal"])("%s 转换失败不影响另一行，下次启动再试", async kind => {
  const bad = oldCard(kind); const good = oldCard(kind);
  const converter = kind === "rule-script" ? scriptLegacyCard : probeLegacyCard;
  const original = converter.convert;
  let fail = true;
  vi.spyOn(converter, "convert").mockImplementation((app, row) => {
    if (row.id === bad.id && fail) { fail = false; throw new Error("暂时读不到"); }
    return original(app, row);
  });
  await start(); expect(getInteraction(app, bad.id)?.purpose).toBe(kind); expect(getInteraction(app, good.id)?.purpose).toBe("ask");
  await start(); expect(getInteraction(app, bad.id)?.purpose).toBe("ask"); expect(askIds(bad.id)).toHaveLength(1);
});
it.each<Kind>(["rule-script", "probe-proposal"])("%s 复用别的设备已有提问；权限不符的留旧路", async kind => {
  const good = oldCard(kind); const kept = oldCard(kind);
  const shared = remoteAsk(kind, good); remoteAsk(kind, kept, "reader");
  await start(); await start();
  expect(getInteraction(app, good.id)?.payload.askId).toBe(shared.id); expect(askIds(good.id)).toEqual([shared.id]);
  expect(getInteraction(app, kept.id)?.purpose).toBe(kind);
  expect((await click(good, kind === "rule-script" ? "approve" : "save")).toast.type).toBe("success");
  expect((await click(kept, kind === "rule-script" ? "approve" : "save")).toast.type).toBe("success");
});
it.each<Kind>(["rule-script", "probe-proposal"])("%s 两台都换绑后保留较早提问，并发仍只处理一次", async kind => {
  const card = oldCard(kind); await start(); const original = askIds(card.id)[0];
  const early = remoteAsk(kind, card); run(app.db, "update asks set created_at = ? where id = ?", "2026-12-12T11:00:00Z", early.id);
  await start(); expect(getAsk(app, original).status).toBe("cancelled"); expect(getInteraction(app, card.id)?.payload.askId).toBe(early.id);
  const act = kind === "rule-script" ? "approve" : "save"; const replies = await Promise.all([click(card, act), click(card, act)]);
  expect(replies.filter(r => r.toast.content === (kind === "rule-script" ? "已批准，开始执行" : "已保存"))).toHaveLength(1);
});
it("换绑后的探针保存失败能再试，效果和提问一起落库", async () => {
  const card = oldCard("probe-proposal"); await start(); const id = askIds(card.id)[0];
  const original = db.run;
  const spy = vi.spyOn(db, "run").mockImplementation((database, sql, ...params) => { if (sql.startsWith("insert into kv")) throw new Error("暂时不可用"); return Reflect.apply(original, undefined, [database, sql, ...params]); });
  const failed = await click(card, "save");
  expect(failed.toast).toEqual({ type: "error", content: "没有办成：暂时不可用" });
  expect(getAsk(app, id).status).toBe("pending");
  expect(one(app.db, "select status,handled_at,handled_by from card_interactions where id = ?", card.id)).toEqual({ status: "open", handled_at: null, handled_by: null });
  spy.mockRestore(); expect((await click(card, "save")).toast.content).toBe("已保存");
});

function oldFirstLook(allowed = ["ou_owner"]) {
  const look = createRun(app, { userId: "owner", kind: "first-look", title: "项目 A", input: {
    source: "rule", userId: "owner", brief: "核对导出", probes: [], to: "ephemeral", direct: true,
    chat: { id: "oc_example", name: "项目 A", kind: "group" }, messages: [{ id: "om_question", text: "导出失败", sender: "小王", at: "2026-12-13T11:00:00Z" }],
  } });
  run(app.db, "update runs set status = 'done' where id = ?", look.id);
  const messageId = `om_first_${++seq}`;
  const payload = { lookRunId: look.id, stage: "first", body: { title: "帮你回复", color: "green", blocks: [{ markdown: "模板需要更新。" }] },
    buttons: { share: true, stop: true, dismiss: true }, share: "模板需要更新。", chatId: "oc_example", replyTo: "om_question", bot: "main", source: "rule" };
  const id = recordInteraction(app, { messageId, chatId: "oc_example", conversationId: null, runId: look.id, purpose: "first-look", allowed, payload, bot: "main" });
  return { id, messageId, payload };
}
it("先看一眼保留旧路，多次按钮和原地修改仍按当前 payload 生效", async () => {
  const replies: string[] = [];
  setLarkClient({ im: { message: { reply: async ({ data }: any) => { replies.push(data.content); return { code: 0, data: { message_id: "om_reply" } }; } } } });
  const card = oldFirstLook(); await start(); await start();
  expect(getInteraction(app, card.id)?.purpose).toBe("first-look"); expect(askIds(card.id)).toEqual([]);
  expect(legacyCardFor("first-look")?.convert(app, { ...getInteraction(app, card.id)!, allowedUsers: ["owner"] })).toBeNull();
  expect((await click(card, "share", "ou_reader")).toast.type).toBe("error");
  const attempts = await Promise.all([click(card, "share"), click(card, "share")]);
  expect(attempts.filter(r => r.toast.content === "已发到群里")).toHaveLength(1); expect(replies).toHaveLength(1);
  expect(getInteraction(app, card.id)).toMatchObject({ status: "open", payload: { buttons: { share: false, stop: true, dismiss: false } } });
  expect((await click(card, "stop")).toast.content).toBe("深查已经结束");
  expect(getInteraction(app, card.id)?.status).toBe("done");
  const changed = oldFirstLook();
  run(app.db, "update card_interactions set payload = ? where id = ?", JSON.stringify({ ...changed.payload, buttons: { dismiss: true } }), changed.id);
  await start(); expect((await click(changed, "share")).toast.content).toBe("好的"); expect(replies).toHaveLength(1);
});
it("先看一眼处理失败仍可再答；空 allowed 的接着查照旧拒绝", async () => {
  const card = oldFirstLook(); await start();
  let failing = true;
  setLarkClient({ im: { message: { reply: async () => { if (failing) throw new Error("发不出去"); return { code: 0, data: { message_id: "om_reply" } }; } } } });
  expect((await click(card, "share")).toast.content).toContain("没有办成"); expect(getInteraction(app, card.id)?.status).toBe("open");
  failing = false; expect((await click(card, "share")).toast.content).toBe("已发到群里");
  const unknown = oldFirstLook([]); const before = getInteraction(app, unknown.id); await start(); await start();
  expect(getInteraction(app, unknown.id)).toEqual(before); expect(askIds(unknown.id)).toEqual([]);
  const reply = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: unknown.messageId }, action: { name: "submit", form_value: { direction: "核对模板" } } });
  expect(reply.toast.content).toBe("无法确认卡片的主人"); expect(getInteraction(app, unknown.id)?.status).toBe("open");
});
