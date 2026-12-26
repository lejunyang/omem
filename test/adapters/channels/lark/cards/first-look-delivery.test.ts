import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../helpers.ts";
import { all, run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { createRun, getRun, setRunOutput } from "../../../../../src/kernel/agent/run/runs.ts";
import { ruleFirstLook } from "../../../../../src/loops/rules/listen/first-look.ts";
import { deliverFirst, deliverDeep, firstLookCardSpec, type FirstLookInput, type Outcome } from "../../../../../src/kernel/agent/first-look/first-look.ts";
import { saveRule } from "../../../../../src/loops/rules/store.ts";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { setOwnerInChatForTests } from "../../../../../src/adapters/channels/lark/bot/lark-guest.ts";
import * as guest from "../../../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { buildCard, onLarkSent, setLarkClient, setLarkBotClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import "../../../../../src/adapters/channels/lark/hooks/rules-cards.ts";

// Generated through the pre-move entrypoints at c13919ae3c04032cfb161eaca8b0f265cf22336c.
const file = new URL("./fixtures/first-look.json", import.meta.url);
const generating = process.env.GENERATE_FIRST_LOOK_FIXTURES === "1";
const fixtures: Record<string, unknown> = generating ? {} : JSON.parse(readFileSync(file, "utf8"));
let app: Awaited<ReturnType<typeof testApp>>;
let calls: { bot: string; op: string; args: unknown }[];
let failEphemeral: boolean;
let aliases: Map<string, string>;
const chat = { id: "oc_example", name: "项目 A", kind: "group" as const };
const outcome: Outcome = { outcome: "answered", text: "模板需要更新。", evidence: "任务记录已核对。", next: "核对模板版本", by: "model" };
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-14T11:00:00Z"));
  app = await testApp(); app.config.timezone = "Asia/Shanghai"; testLarkConfig(app).ownerOpenId = "ou_owner";
  testLarkConfig(app).bots = [{ id: "helper", ownerOpenId: "ou_helper_owner" }] as never;
  calls = []; aliases = new Map(); failEphemeral = false;
  onLarkSent(async s => { await run(app.db, "insert into lark_sent(message_id,chat_id,run_id,conversation_id,purpose,bot,at) values (?,?,?,?,?,?,?)", s.messageId, s.chatId, s.runId, s.conversationId, s.purpose, s.bot, new Date().toISOString()); });
  for (const bot of ["main", "helper"]) {
    const send = (op: string) => async (args: unknown) => {
      calls.push({ bot, op, args });
      if (op === "ephemeral" && failEphemeral) return { code: 230002, msg: "bot or user not in chat" };
      return { code: 0, data: { message_id: `om_card_${calls.length}` } };
    };
    setLarkBotClient(bot, { request: send("ephemeral"), im: { message: { create: send("dm"), reply: send("reply"), patch: send("patch") } } } as never);
  }
  setLarkCliForTests(() => { throw new Error("测试不联网"); });
  setOwnerInChatForTests(chat.id, true);
});
afterEach(async () => {
  vi.restoreAllMocks(); vi.useRealTimers(); onLarkSent(null); setLarkClient(null); setLarkBotClient("helper", null); setLarkCliForTests(null); app.db.close();
  await new Promise<void>(r => setImmediate(r));
});
function normalized(value: unknown): unknown {
  if (typeof value === "string") {
    if (aliases.has(value)) return aliases.get(value);
    if (value.startsWith("{") || value.startsWith("[")) { try { return normalized(JSON.parse(value)); } catch { /* plain text */ } }
    return [...aliases].reduce((text, [id, name]) => text.replaceAll(id, name), value);
  }
  if (Array.isArray(value)) return value.map(normalized);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, normalized(v)]));
  return value;
}
async function check(name: string, extra: unknown) {
  const interactions = await all<{ id: string }>(app.db, "select id from card_interactions order by rowid");
  interactions.forEach((row, i) => aliases.set(row.id, `interaction-${i + 1}`));
  const actual = normalized({ calls, extra,
    interactions: await all(app.db, "select id,message_id,chat_id,conversation_id,run_id,purpose,status,allowed,payload,bot,handled_at,handled_by from card_interactions order by rowid"),
    sent: await all(app.db, "select message_id,chat_id,run_id,purpose,bot from lark_sent order by rowid"),
    notifications: await all(app.db, "select title,body,link,user_id from notifications order by rowid"),
  });
  if (generating) { fixtures[name] = actual; writeFileSync(file, JSON.stringify(fixtures, null, 2) + "\n"); }
  else expect(actual).toEqual(fixtures[name]);
}
async function look(to: FirstLookInput["to"], first = outcome, patch: Partial<FirstLookInput> = {}) {
  const action = { type: "agent" as const, spec: "assistant", reply: "auto" as const, firstLook: true, firstTo: to };
  const rule = await saveRule(app, { name: "核对模板", description: "核对导出", enabled: true, trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "导出" }, judge: "code", actions: [action] }, "user", "owner");
  aliases.set(rule.id, "rule-1");
  const queued = await ruleFirstLook(app, rule, rule.actions[0] as Parameters<typeof ruleFirstLook>[2], { key: "lark:om_question", kind: "message", at: new Date().toISOString(), via: "bot", chat, sender: { name: "小王", kind: "user" }, message: { id: "om_question", text: "导出失败 <任务> [模板]", type: "text", mentionsOwner: false, mentionsBot: false } }, "核对记录", {});
  const r = await getRun(app, queued!.runId); aliases.set(r.id, "look-1");
  const input = { ...(r.input as unknown as FirstLookInput), ...patch };
  await run(app.db, "update runs set input = ? where id = ?", JSON.stringify(input), r.id);
  const d = await deliverFirst(app, r, input, input.messages, first);
  await setRunOutput(app, r.id, { delivered: d, firstLookResult: first, outcome: first.outcome });
  await run(app.db, "update runs set status = 'done' where id = ?", r.id);
  return { r: await getRun(app, r.id), d, input };
}
const click = (messageId: string, action: string, direction?: string) => handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: messageId }, action: direction === undefined ? { value: { action } } : { name: "submit", form_value: { direction } } }, async () => "本人");
it("每组按钮和表单逐字段等于基线", async () => {
  for (let mask = 0; mask < 16; mask++) {
    const body = { title: "帮你回复", color: "green", blocks: [{ markdown: "模板需要更新。" }] };
    const buttons = { share: !!(mask & 1), continueDeep: !!(mask & 2), stop: !!(mask & 4), dismiss: !!(mask & 8) };
    await check(`buttons/${mask}`, buildCard(firstLookCardSpec(body, buttons, "深查已经交了结论") as never));
  }
});
for (const to of ["chat", "ephemeral", "dm"] as const) for (const kind of ["answered", "escalate", "owner"] as const) {
  it(`基线发送 ${to}/${kind}`, async () => { const { d } = await look(to, { ...outcome, outcome: kind }); await check(`${to}/${kind}`, d); });
}
it.each([true, false, null])("本人在群三态 %s", async known => {
  if (known === null) vi.spyOn(guest, "ownerInChatKnown").mockResolvedValue(null);
  else setOwnerInChatForTests(chat.id, known);
  const { d } = await look("ephemeral", outcome, { bot: "helper" }); await check(`membership/${known}`, d);
});
it("ephemeral 失败改私聊", async () => { failEphemeral = true; const { d } = await look("ephemeral"); await check("fallback/failure", d); });
it("机器人下没有用户 id 改私聊", async () => { delete testLarkConfig(app).bots[0].ownerOpenId; const { d } = await look("ephemeral", outcome, { bot: "helper" }); await check("fallback/id", d); });
it("主机器人没有私聊目标发通知", async () => { testLarkConfig(app).ownerOpenId = undefined; const { d } = await look("dm"); await check("fallback/notification", d); });
it("已知私聊会话用主机器人", async () => { await run(app.db, "insert into kv(key,value) values ('lark_owner_chat','oc_private')"); const { d } = await look("dm", outcome, { bot: "helper" }); await check("dm/chat", d); });
it.each(["main", "helper"])("成员在 %s 下的 id", async bot => {
  await createUser(app, { id: "member", name: "小林" }); await linkIdentity(app, "member", "lark", "ou_member", { kind: "alias" });
  const { d } = await look("ephemeral", outcome, { userId: "member", bot }); await check(`member/${bot}`, d);
});
it("私聊触发改私聊本人", async () => { const { d } = await look("chat", outcome, { chat: { ...chat, kind: "p2p" } }); await check("p2p", d); });
for (const to of ["chat", "ephemeral", "dm"] as const) for (const answer of ["模板需要更新，已核对。", null]) {
  it(`深查 ${to}/${!!answer}`, async () => {
    const { r, d } = await look(to, { ...outcome, outcome: "escalate" });
    const deep = await createRun(app, { userId: "owner", kind: "agent", title: "深查", input: { firstLook: { runId: r.id } } }); aliases.set(deep.id, "deep-1");
    await deliverDeep(app, deep, answer);
    await check(`deep/${to}/${!!answer}`, { d, output: (await getRun(app, r.id)).output });
  });
}
for (const action of ["share", "dismiss", "stop", "continue"] as const) {
  it(`旧卡点击 ${action}`, async () => {
    const { r, d } = await look("ephemeral", { ...outcome, outcome: "escalate" });
    const deep = await createRun(app, { userId: "owner", kind: "agent", title: "深查", input: { firstLook: { runId: r.id } }, parentId: r.id }); aliases.set(deep.id, "deep-1");
    await setRunOutput(app, r.id, { deep: { runId: deep.id } });
    const result = await click(d.messageId!, action, action === "continue" ? "核对版本" : undefined);
    await check(`click/${action}`, { result, output: (await getRun(app, r.id)).output, deepStatus: (await getRun(app, deep.id)).status });
  });
}
it("分享没有触发消息时保留原错误并重开卡片", async () => {
  const { d } = await look("ephemeral");
  await run(app.db, "update card_interactions set payload = json_set(payload, '$.replyTo', '') where id = ?", d.interactionId!);
  const result = await click(d.messageId!, "share");
  await check("share/no-message", result);
});
