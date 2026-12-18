import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { all, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { createRun, getRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { getInteraction, recordInteraction, setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { legacyCardFor } from "../../../../../src/adapters/channels/lark/cards/legacy-cards.ts";
import { start as larkStart } from "../../../../../src/adapters/channels/lark/module/start.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { getProbe } from "../../../../../src/loops/rules/probes/probes.ts";
import type { ScriptInput } from "../../../../../src/loops/rules/script.ts";
import * as bot from "../../../../../src/adapters/channels/lark/bot/lark-bot.ts";
import * as messages from "../../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import * as docs from "../../../../../src/adapters/channels/lark/docs/lark-docs.ts";
import * as roll from "../../../../../src/adapters/channels/lark/messages/lark-chat-roll.ts";
import * as wiki from "../../../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import * as knowledge from "../../../../../src/adapters/channels/lark/docs/lark-knowledge.ts";
import * as auth from "../../../../../src/adapters/channels/lark/identity/lark-auth.ts";

let app: ReturnType<typeof testApp>;
const requests: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-13T11:00:00Z"));
  app = testApp(); app.config.timezone = "Asia/Shanghai"; testLarkConfig(app).enabled = true; testLarkConfig(app).ownerOpenId = "ou_owner";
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
it.each<Kind>(["rule-script", "probe-proposal"])("%s 完整材料仍留旧路，两次真实模块启动不重发、不改卡", async kind => {
  const card = oldCard(kind); const before = getInteraction(app, card.id)!;
  await start(); await start();
  expect(getInteraction(app, card.id)).toEqual(before); expect(askIds(card.id)).toEqual([]);
  expect(legacyCardFor(kind)?.convert(app, { ...before, allowedUsers: ["owner"] })).toBeNull();
  expect(requests).toEqual([]);
});
it.each<Kind>(["rule-script", "probe-proposal"])("%s 缺少 payload 或外部审批人仍保留原卡", async kind => {
  const missing = oldCard(kind, ["ou_owner"], {});
  const external = oldCard(kind, ["ou_external"]);
  const before = [getInteraction(app, missing.id), getInteraction(app, external.id)];
  await start(); await start();
  expect([getInteraction(app, missing.id), getInteraction(app, external.id)]).toEqual(before);
  expect(askIds(missing.id)).toEqual([]); expect(askIds(external.id)).toEqual([]);
});
it.each([ ["rule-script", "approve"], ["rule-script", "decline"], ["probe-proposal", "save"], ["probe-proposal", "drop"] ] as const)("%s 升级后旧按钮 %s 的权限、提醒和效果仍相同", async (kind, act) => {
  const card = oldCard(kind); await start();
  const denied = await handleCardAction(app, { operator: { open_id: "ou_reader" }, context: { open_message_id: card.messageId }, action: { value: { action: act } } }, async id => id === "ou_owner" ? "本人" : "小王");
  expect(denied.toast).toEqual({ type: "error", content: "只有 本人 可以处理，已提醒" });
  expect(all<{ body: string }>(app.db, "select body from notifications").map(n => n.body)).toContain("小王点了卡片上的按钮，这张卡片只有你能点，没有执行。要照做就去卡片上点，不做也可以在会话里回他。");
  const replies = await Promise.all([click(card, act), click(card, act)]);
  const toast = act === "approve" ? "已批准，开始执行" : act === "decline" ? "不执行" : act === "save" ? "已保存" : "不要了";
  expect(replies.filter(r => r.toast.content === toast)).toHaveLength(1);
  expect(getInteraction(app, card.id)?.status).toBe("done");
  if (kind === "rule-script") expect(getRun(app, card.job!.id).input.approval).toMatchObject({ status: act === "approve" ? "approved" : "declined", decidedBy: "本人" });
  else expect(getProbe(app, proposal.name)?.via ?? null).toBe(act === "save" ? "proposal" : null);
  expect(askIds(card.id)).toEqual([]);
});
it.each<Kind>(["rule-script", "probe-proposal"])("%s 外部审批人只让原来的人答，效果只做一次", async kind => {
  const card = oldCard(kind, ["ou_external"]); await start();
  const act = kind === "rule-script" ? "approve" : "save";
  expect((await click(card, act)).toast.type).toBe("error");
  expect((await click(card, act, "ou_external")).toast.type).toBe("success");
  expect((await click(card, act, "ou_external")).toast.content).toBe("已经处理过了");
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
