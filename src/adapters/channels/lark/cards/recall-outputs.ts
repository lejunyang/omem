import { recalledRun } from "./recall-mark.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, setKv, dbBegun, dbTurn } from "../../../../core/db.ts";
import { larkClientFor, setLarkRecallGuard } from "../messages/lark-send.ts";
import { activeCotMessage, recallCot } from "./lark-cot.ts";

async function marker(app: App, runId: string, bot: string) {
  const mark = await recalledRun(app, runId);
  return mark?.bot === bot ? mark : undefined;
}
export async function larkOutputRecalled(app: App, runId: string) {
  return !!await recalledRun(app, runId);
}

export function bindLarkOutputRecall(app: App) {
  // A cancelled run may try a different destination (the owner's DM) as a fallback. Never send.
  setLarkRecallGuard(async to => !!to.runId && await larkOutputRecalled(app, to.runId));
}

type Scope = { runId: string; bot: string; chatId: string };
type Sent = { runId: string | null; bot: string; chatId: string | null; messageId: string; ephemeral?: boolean; purpose?: string };
type Receipt = "pending" | "ephemeral" | "done";
const receiptKey = (scope: Scope) => `lark_recalled_outputs:${JSON.stringify([scope.runId, scope.bot, scope.chatId])}`;
async function receipts(app: App, scope: Scope): Promise<Record<string, Receipt>> {
  return JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", receiptKey(scope)))?.value ?? "{}");
}

async function recordReceipt(app: App, scope: Scope, messageId: string, state: Receipt) {
  await setKv(app.db, receiptKey(scope), JSON.stringify({ ...await receipts(app, scope), [messageId]: state }));
}

const deletes = new WeakMap<App, Map<string, Promise<void>>>();
// A failed delete (network, rate limit) is tried again a few times on its own; the receipt keeps it
// pending, so a later recall of the same turn or the next attempt here finishes it.
const RETRY_MS = [60_000, 10 * 60_000, 60 * 60_000];
function retryLater(app: App, scope: Scope, messageId: string, ephemeral: boolean | undefined, attempt: number) {
  const wait = RETRY_MS[attempt];
  if (wait === undefined) return;
  setTimeout(() => dbTurn(async () => {
    try {
      if (!app.db || (await receipts(app, scope))[messageId] === "done") return;
      void dbTurn(() => deletePosted(app, scope, messageId, ephemeral, attempt + 1)); await dbBegun();
    } catch { /* The app closed meanwhile; the receipt stays pending. */ }
  }), wait).unref?.();
}

async function deletePosted(app: App, scope: Scope, messageId: string, ephemeral?: boolean, attempt = 0) {
  if ((await receipts(app, scope))[messageId] === "done") return;
  let pending = deletes.get(app);
  if (!pending) deletes.set(app, pending = new Map());
  const key = JSON.stringify([scope.bot, messageId]);
  const existing = pending.get(key);
  if (existing) return existing;
  await recordReceipt(app, scope, messageId, ephemeral ? "ephemeral" : "pending");
  await run(app.db, "update card_interactions set status = 'expired' where run_id = ? and bot = ? and chat_id = ? and message_id = ? and status = 'open'",
    scope.runId, scope.bot, scope.chatId, messageId);
  const gone = ephemeral ? 18051 : 230011;
  const request = dbTurn(async () => {
    try {
      const client = larkClientFor(scope.bot);
      const r = ephemeral
        ? await client.request({ method: "POST", url: "/open-apis/ephemeral/v1/delete", data: { message_id: messageId } }) as { code?: number; msg?: string }
        : await client.im.message.delete({ path: { message_id: messageId } });
      if (r?.code !== 0 && r?.code !== gone) throw new Error(r?.msg ?? "飞书未确认撤回");
      await recordReceipt(app, scope, messageId, "done");
    } catch (e) {
      const code = (e as { response?: { data?: { code?: unknown } }; code?: unknown })?.response?.data?.code ?? (e as { code?: unknown })?.code;
      if (Number(code) === gone) await recordReceipt(app, scope, messageId, "done");
      else {
        console.warn(`[omem] 飞书机器人 ${scope.bot} 回收任务输出失败（${messageId}）：${(e as Error).message}`);
        retryLater(app, scope, messageId, ephemeral, attempt);
      }
    }
  }).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

/** A confirmed SDK send can finish after the original event has already requested cancellation. */
export async function recallSentOutput(app: App, sent: Sent) {
  const { runId, chatId } = sent;
  if (!runId || !chatId) return false;
  const recalled = await marker(app, runId, sent.bot);
  if (recalled?.chatId !== chatId || recalled.messageId === sent.messageId) return false;
  void dbTurn(() => deletePosted(app, { runId, bot: sent.bot, chatId }, sent.messageId, sent.ephemeral || sent.purpose === "ephemeral")); await dbBegun();
  return true;
}

export async function recallRunOutputs(app: App, runId: string, bot: string, chatId: string) {
  const recalled = await marker(app, runId, bot);
  if (recalled?.chatId !== chatId) return;
  const scope = { runId, bot, chatId };
  const queue = new Map<string, boolean>();
  for (const row of await all<{ message_id: string; purpose: string }>(app.db, "select message_id, purpose from lark_sent where run_id = ? and bot = ? and chat_id = ?", runId, bot, chatId))
    queue.set(row.message_id, row.purpose === "ephemeral");
  // Older ask cards already had a durable run binding here, even before they carried one in lark_sent.
  for (const row of await all<{ message_id: string; payload: string }>(app.db, `select message_id, payload
    from card_interactions where run_id = ? and bot = ? and chat_id = ? and purpose = 'ask' and message_id is not null`, runId, bot, chatId))
    queue.set(row.message_id, JSON.parse(row.payload ?? "{}").ephemeral === true);
  for (const [id, receipt] of Object.entries(await receipts(app, scope))) if (receipt !== "done") queue.set(id, receipt === "ephemeral");
  queue.delete(recalled.messageId);
  const activeBubble = await activeCotMessage(app, runId, bot, chatId);
  await Promise.all([
    ...[...queue.entries()].filter(([id]) => id !== activeBubble).map(([id, ephemeral]) => dbTurn(() => deletePosted(app, scope, id, ephemeral))),
    dbTurn(() => recallCot(app, runId, bot, chatId)).then((recalledBubble) => dbTurn(async () => {
      if (recalledBubble) await recordReceipt(app, scope, recalledBubble, "done");
      // The native bubble must be completed first. If the native delete failed, use normal recall.
      else if (activeBubble && activeBubble !== recalled.messageId) return deletePosted(app, scope, activeBubble);
    })),
  ]);
}
