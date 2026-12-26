import { seqSome } from "../../../../core/seq.ts";
import type { App, AppEvent } from "../../../../core/app.ts";
import { all, one, dbBegun, dbTurn, dbTurnAtFirstQuery, dbStart, dbAfter } from "../../../../core/db.ts";
import { getRun, stopRequested, stopRun } from "../../../../kernel/agent/run/runs.ts";
import { cancelAsk } from "../../../../kernel/asks/asks.ts";
import { messageFeedback } from "../../../../kernel/channels/message-feedback.ts";
import { channelOfBot } from "../bot-context.ts";
import { recallRunOutputs } from "../cards/recall-outputs.ts";
import { markRunRecalled, recalledRun } from "../cards/recall-mark.ts";
import { firstDelivery, type Inbound } from "./messages.ts";

type Trigger = { appId: string; tenant: string; bot: string; chatId: string; messageId: string };
const receipt = (t: Trigger) => "lark-recalled:" + JSON.stringify([t.appId, t.tenant, t.bot, t.chatId]);
const roots = (t: Trigger) => "lark-trigger:" + JSON.stringify([t.appId, t.tenant, t.bot, t.chatId, t.messageId]);
const active = (status: string) => status === "queued" || status === "running";
const recorded = async (app: App, channel: string, id: string) =>
  !!await one(app.db, "select 1 from handled_messages where channel=? and message_id=?", channel, id);
async function remember(app: App, channel: string, id: string) {
  await firstDelivery(app, id, channel);
}

async function runTree(app: App, t: Trigger) {
  const rows = await all<{ message_id: string }>(app.db, "select message_id from handled_messages where channel=?", roots(t));
  const seen = new Map<string, string>();
  const visit = rows.map(row => row.message_id);
  for (let i = 0; i < visit.length; i++) {
    const id = visit[i];
    if (seen.has(id)) continue;
    const row = await one<{ status: string }>(app.db, "select status from runs where id=?", id);
    if (!row) continue;
    seen.set(id, row.status);
    // Only follow actual ownership, never the conversation, topic, or working run a front desk was advising.
    visit.push(...(await all<{ id: string }>(app.db, "select id from runs where parent_id=?", id)).map(x => x.id));
  }
  return seen;
}

async function stopTree(app: App, t: Trigger) {
  const tree = await runTree(app, t);
  if (![...tree.values()].some(active) && !await seqSome([...tree.keys()], async id => !!await recalledRun(app, id))) return Promise.resolve();
  // Mark every output owner before stopping any worker; stopping a queued run emits events synchronously.
  for (const id of tree.keys()) await markRunRecalled(app, id, t);
  const stops = [...tree].filter(([id, status]) => active(status) && !stopRequested(id)).map(([id]) => dbTurn(() => stopRun(app, id)));
  for (const id of tree.keys()) {
    for (const ask of await all<{ id: string }>(app.db, "select id from asks where run_id=? and status='pending'", id)) await cancelAsk(app, ask.id, "发起任务的消息已撤回");
  }
  return Promise.all([...stops, ...[...tree.keys()].map(id => dbTurn(() => recallRunOutputs(app, id, t.bot, t.chatId)))]).then(() => {});
}

const watching = new WeakSet<App>();
function watchLateChildren(app: App) {
  if (watching.has(app)) return;
  watching.add(app);
  const listener = (e: AppEvent) => dbTurnAtFirstQuery(async () => {
    if (e.type !== "run" || e.status !== "queued") return;
    const parent = (await one<{ parent_id: string | null }>(app.db, "select parent_id from runs where id=?", e.runId))?.parent_id;
    const trigger = parent && await recalledRun(app, parent);
    if (!trigger) return;
    await markRunRecalled(app, e.runId, trigger);
    await dbStart(() => stopRun(app, e.runId));
  });
  app.events.on("event", listener);
  app.events.once("close", () => app.events.off("event", listener));
}

export function larkTriggerRecall(app: App, bot: string, appId: string) {
  watchLateChildren(app);
  type Address = { chatId: string; messageId: string; tenantKey?: string };
  const key = (m: Address): Trigger => ({ appId, tenant: m.tenantKey ?? "", bot, chatId: m.chatId, messageId: m.messageId });
  const pending = (m: Address) => recorded(app, receipt(key(m)), m.messageId);
  return {
    pending,
    // A merged supplement or a front handoff into someone else's turn never owns that turn.
    // In a private chat every message is addressed to the bot: the one that started the turn owns it too.
    async bind(m: Inbound, id: string) {
      if ((!m.mentionsBot && m.chatType !== "p2p") || m.fromApp) return false;
      const r = await getRun(app, id);
      const first = (r.input.messageIds as string[] | undefined)?.[0] ?? r.input.messageId;
      if (r.kind === "guest" ? r.input.messageId !== m.messageId : typeof first !== "string" ||
        JSON.parse((await one<{ meta: string }>(app.db, "select meta from messages where id=? and role='user'", first))?.meta ?? "{}").externalId !== m.messageId) return false;
      const t = key(m);
      await remember(app, roots(t), id);
      if (!await pending(m)) return false;
      void dbTurn(() => stopTree(app, t)).catch(e => console.warn("[omem] 清理已撤回消息的机器人回复失败", e)); await dbBegun();
      return true;
    },
    async recalled(data: { message_id?: unknown; chat_id?: unknown; tenant_key?: string; app_id?: string } | null) {
      if (typeof data?.message_id !== "string" || !data.message_id || typeof data.chat_id !== "string" || !data.chat_id) return {};
      if (data.app_id && data.app_id !== appId) return {};
      const t = key({ messageId: data.message_id, chatId: data.chat_id, tenantKey: data.tenant_key });
      await remember(app, receipt(t), t.messageId);
      await messageFeedback(app, { channel: channelOfBot(bot), messageId: t.messageId, what: "recalled", by: null });
      // Start cancellation synchronously, without waiting for material updates or remote deletions.
      await Promise.all([dbTurn(() => stopTree(app, t)), import("../messages/recall-material.ts").then(m => dbAfter(() => m.recallLarkMaterial(app, t.chatId, t.messageId)))]);
      return {};
    },
  };
}
