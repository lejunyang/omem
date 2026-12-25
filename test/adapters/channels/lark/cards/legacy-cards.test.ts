import { afterEach, expect, it, vi } from "vitest";
import { handleCardAction } from "../../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { getInteraction, recordInteraction } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { all, exec, run, sqliteOne } from "../../../../../src/core/db.ts";
import { v298 } from "../../../../../src/kernel/db/migrations/0298.ts";
import { createAsk, getAsk } from "../../../../../src/kernel/asks/asks.ts";
import { answeredMeanwhile } from "../../../../../src/loops/intake/listen-first-look.ts";
import type { FirstLookInput } from "../../../../../src/kernel/agent/first-look/first-look.ts";
import { workOverview } from "../../../../../src/context/items/work/work-http.ts";
import { sqliteTestApp } from "../../../../helpers.ts";

const apps: Awaited<ReturnType<typeof sqliteTestApp>>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await sqliteTestApp();
  apps.push(app);
  const at = "2026-12-10T06:30:00.000Z";
  const ask = (id: string, status: string, context: object) => run(app.db,
    "insert into asks(id,kind,status,created_at,answered_at,context) values(?,'question',?,?,?,?)",
    id, status, at, status === "pending" ? null : at, JSON.stringify(context));
  await ask("retired", "pending", { legacyCard: "bound", handler: "supervisor", longTaskId: "task" });
  await ask("answered", "answered", { legacyCard: "done" });
  await ask("cancelled", "cancelled", { legacyCard: "closed" });
  await ask("null", "pending", { legacyCard: null });
  await ask("current", "pending", { card: "live", handler: "mention-reply" });
  const card = (id: string, purpose: string, payload: object, status = "open") => run(app.db,
    "insert into card_interactions(id,message_id,purpose,payload,allowed,status,created_at) values(?,?,?,?,?,?,?)",
    id, "om_" + id, purpose, JSON.stringify(payload), '["ou_owner"]', status, at);
  await card("draft", "mention-reply", { runId: "run", text: "周四可以。" });
  await card("rest", "mention-reply-rest", { runId: "run", channel: "lark", kind: "group" });
  await card("bound", "ask", { askId: "retired", legacyPurpose: "supervisor", longTaskId: "task" });
  await card("done", "mention-reply", {}, "done");
  await card("live", "ask", { askId: "current", legacyPurpose: "mention-reply" });
  for (const purpose of ["listen-meeting", "meeting-answer", "watch-brief", "watch-draft", "watch-promote", "supervisor"])
    await card(purpose, purpose, {});
  return app;
}

it("0298 只作废旧用途和旧卡改绑的待答提问，重复执行保持原样", async () => {
  const app = await setup();
  const changes = () => sqliteOne(app.db, "select total_changes() n");
  const unaffected = async () => ({
    asks: await all(app.db, "select * from asks where id!='retired' order by id"),
    cards: await all(app.db, "select * from card_interactions where id not in ('draft','rest','bound') order by id"),
  });
  const before = await unaffected();
  await exec(app.db, v298[0]);
  const ask = await getAsk(app, "retired");
  expect(ask).toMatchObject({ status: "cancelled", answeredBy: null, lapsed: "旧飞书卡片已失效" });
  expect(new Date(ask.answeredAt!).toISOString()).toBe(ask.answeredAt);
  expect(await all(app.db, "select id from card_interactions where status='expired' order by id")).toEqual([{ id: "bound" }, { id: "draft" }, { id: "rest" }]);
  expect(await unaffected()).toEqual(before);
  const once = await changes();
  await exec(app.db, v298[0]);
  expect(await changes()).toEqual(once);
});

it.each([
  ["mention-reply", "draft", { tag: "button", value: { action: "drop:verbose" } }],
  ["mention-reply-rest", "rest", { tag: "button", value: { action: "keep-drafting" } }],
  ["ask", "bound", { tag: "button", value: { action: "暂停" } }],
] as const)("点击已作废的 %s 只给点击者提示", async (_purpose, id, action) => {
  const app = await setup();
  await exec(app.db, v298[0]);
  const warn = vi.spyOn(console, "warn");
  const error = vi.spyOn(console, "error");
  const nameOf = vi.fn(async () => "小林");
  const before = await sqliteOne(app.db, "select total_changes() n");
  for (const open_id of ["ou_owner", "ou_other"]) {
    const result = await handleCardAction(app, { operator: { open_id }, context: { open_message_id: "om_" + id }, action }, nameOf);
    expect(result).toEqual({ toast: { type: "warning", content: "这张卡已失效" } });
  }
  expect(await sqliteOne(app.db, "select total_changes() n")).toEqual(before);
  expect(nameOf).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});

it.each(["watch-draft", "ask"] as const)("%s 的关注草稿计入待办，先看一眼时让开", async purpose => {
  const app = await sqliteTestApp();
  apps.push(app);
  const ask = purpose === "ask" ? await createAsk(app, { userId: "owner", runId: null, conversationId: "conv_watch", question: "发这条草稿吗？", options: [{ label: "发送" }], context: { handler: "watch-draft", notificationOnly: true } }) : null;
  const card = await recordInteraction(app, { messageId: "om_watch", chatId: "oc_group", conversationId: "conv_watch", runId: null, purpose, allowed: ["ou_owner"], payload: { chatId: "oc_group", askId: ask?.id } });
  const input = { userId: "owner", chat: { id: "oc_group", name: "项目 A", kind: "group" }, listen: { contextId: "ctx", conversationId: "conv_watch", name: "项目 A" } } as unknown as FirstLookInput;
  const since = new Date(Date.now() - 60_000).toISOString();
  expect((await getInteraction(app, card))?.purpose).toBe(purpose);
  expect({ drafts: (await workOverview(app, "owner")).waiting.drafts, meanwhile: await answeredMeanwhile(app, input, [], since) }).toEqual({ drafts: 1, meanwhile: "这个群还有一条等本人确认的草稿" });
});
