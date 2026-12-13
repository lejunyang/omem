import type { App } from "../../../../core/app.ts";
import { all, one, run, tx } from "../../../../core/db.ts";
import { createAsk, getAsk, lapseAsk, type Ask } from "../../../../kernel/asks/asks.ts";
import { askHandlers, disabledAskModule } from "../../../../kernel/asks/handlers.ts";
import { larkUser } from "../bot/lark-bots.ts";
import { getInteraction, type Interaction } from "../messages/lark-send.ts";

/**
 * Business cards posted before their kind became a question (docs/v2/restructure/channels.md 2.13).
 * A card that can be restored completely is rebound to a question: the same Feishu message and face,
 * its row turned into `purpose = 'ask'` with the old name kept in `payload.legacyPurpose`. A card that
 * cannot stays on its old callback, with the same `allowed`. Nothing here sends a Feishu request.
 */

export type LegacyRow = Pick<Interaction, "id" | "messageId" | "chatId" | "conversationId" | "runId" | "purpose" | "payload" | "bot"> & {
  /** `allowed` as omem users through the bot that posted the card; [] is anyone in the chat today (never rebound); null when one id has no user. */
  allowedUsers: string[] | null;
};

export type LegacyClick = { name?: string; value?: unknown; formValue?: unknown };

export type LegacyCard = {
  purpose: Interaction["purpose"];
  /** Reads only, sends nothing. The question for a card that can be restored completely; null keeps it on its old callback. */
  convert(app: App, row: LegacyRow): { create: Parameters<typeof createAsk>[1] } | { existing: string } | null;
  /** A click on the old card's buttons or form as a click on the question's card (opt_N, approve, reject, form fields, ui.actions values). */
  click(row: LegacyRow, action: LegacyClick): LegacyClick;
};

const DUPLICATE = "同一张旧卡的重复提问";
/**
 * The registrations. Hoisted and made on first use, not a module `const`: when this file is the first one
 * loaded, its own imports come back round to the hooks files, which register here before this module's
 * body has run.
 */
var registered: Map<string, LegacyCard> | undefined;
function table() {
  return (registered ??= new Map<string, LegacyCard>());
}

/** Each batch that turns a card into a question calls this from its own hooks/<name>.ts. Returns the undo. */
export function registerLegacyCard(card: LegacyCard): () => void {
  if (card.purpose === "ask") throw new Error("提问卡不需要换绑");
  const cards = table();
  if (cards.has(card.purpose)) throw new Error(`旧卡 ${card.purpose} 已经登记过转换器`);
  cards.set(card.purpose, card);
  return () => { if (cards.get(card.purpose) === card) cards.delete(card.purpose); };
}

export function legacyCardFor(purpose: string) {
  return table().get(purpose);
}

export function legacyRow(app: App, inter: Interaction): LegacyRow {
  // An entry may be an open_id of this bot or a user_id every bot shares (as mayAct and tellDeciders read it).
  const users = inter.allowed.map((id) => larkUser(app, { open_id: id }, inter.bot) ?? larkUser(app, { user_id: id }, inter.bot));
  const { id, messageId, chatId, conversationId, runId, purpose, payload, bot } = inter;
  return { id, messageId, chatId, conversationId, runId, purpose, payload, bot, allowedUsers: users.some((u) => !u) ? null : [...new Set(users as string[])] };
}

/** Whether the question's answerers are exactly the card's clickers. */
function sameAnswerers(ask: Ask, users: string[]) {
  const answerers = new Set(ask.answerers ?? [ask.userId]);
  return answerers.size === users.length && users.every((u) => answerers.has(u));
}

/** Why a handler cannot take this card's answers, or null. */
function handlerProblem(handler: string | null | undefined) {
  if (!handler) return "提问没有 handler";
  if (!askHandlers.has(handler)) return `handler ${handler} 没有登记`;
  const off = disabledAskModule(handler);
  return off ? `handler ${handler} 所属的模块 ${off} 已关闭` : null;
}

type LegacyAsk = { id: string; card: string };
/** Questions made for old cards, by card, first by `created_at` then `id`. `count` tells when a pull added asks since. */
type LegacyIndex = { count: number; byCard: Map<string, string[]> };

const askCount = (app: App) => one<{ n: number }>(app.db, "select count(*) n from asks")!.n;

function legacyIndex(app: App): LegacyIndex {
  const count = askCount(app);
  const byCard = new Map<string, string[]>();
  for (const a of all<LegacyAsk>(app.db, "select id, json_extract(context, '$.legacyCard') card from asks where json_extract(context, '$.legacyCard') is not null order by created_at, id"))
    byCard.set(a.card, [...(byCard.get(a.card) ?? []), a.id]);
  return { count, byCard };
}

/**
 * One old card with several questions (two devices both rebound it, or one was pulled in): keeps the first
 * by `created_at` then `id`, so every device keeps the same one; lapses the other pending ones and points
 * the cards that waited on them at the one kept. Called at startup and before a click on a rebound card.
 */
export function settleLegacyCard(app: App, cardId: string): void {
  tx(app.db, () => {
    const asks = all<{ id: string; status: Ask["status"]; lapsed: string | null }>(app.db,
      "select id, status, json_extract(context, '$.lapsed') lapsed from asks where json_extract(context, '$.legacyCard') = ? order by created_at, id", cardId);
    if (asks.length < 2) return;
    const [keep, ...rest] = asks;
    // Lapsed elsewhere and pulled in: a card here may still point at it.
    const losers = rest.filter((a) => a.status === "pending" || a.lapsed === DUPLICATE);
    if (!losers.length) return;
    // Repointed first, so lapsing finds no card of its own to close on Feishu.
    for (const a of losers) run(app.db, "update card_interactions set payload = json_set(payload, '$.askId', ?) where purpose = 'ask' and json_extract(payload, '$.askId') = ?", keep.id, a.id);
    for (const a of losers) if (a.status === "pending") lapseAsk(app, a.id, DUPLICATE);
  });
}

class Kept extends Error {}

/** Rebinds one row inside its own transaction. The question's id, or Kept with the reason. */
function rebind(app: App, id: string, index: LegacyIndex): string {
  // A pull from another process may have added this card's question since the index was read.
  if (askCount(app) !== index.count) Object.assign(index, legacyIndex(app));
  const inter = getInteraction(app, id);
  const card = inter && inter.status === "open" && inter.messageId ? table().get(inter.purpose) : undefined;
  if (!inter || !card) throw new Kept("记录已经变化");
  const row = legacyRow(app, inter);
  if (!row.allowedUsers) throw new Kept("allowed 里有人对不上 omem 用户");
  // Anyone in the chat may click it today, and a question always has a list of answerers.
  if (!row.allowedUsers.length) throw new Kept("allowed 为空（群里谁都能点），提问没有不限人的回答名单");
  const found = index.byCard.get(id)?.[0];
  let ask: Ask;
  if (found) {
    // Rebound on another device: that question is used as it is, answered or lapsed too.
    ask = getAsk(app, found);
    const problem = handlerProblem(ask.handler) ?? (sameAnswerers(ask, row.allowedUsers) ? null : `已有提问 ${ask.id} 的回答名单和卡片的 allowed 不同`);
    if (problem) throw new Kept(problem);
  } else {
    const plan = card.convert(app, row);
    if (!plan) throw new Kept("");
    if ("create" in plan) {
      const problem = handlerProblem(plan.create.context?.handler as string | undefined);
      if (problem) throw new Kept(problem);
      ask = createAsk(app, { ...plan.create, context: { ...plan.create.context, notificationOnly: true, legacyCard: id } });
    } else {
      ask = getAsk(app, plan.existing);
      if (ask.status !== "pending") throw new Kept(`提问 ${ask.id} 已经不等回答`);
      const problem = handlerProblem(ask.handler);
      if (problem) throw new Kept(problem);
    }
    // Thrown inside the transaction: a question just made for it is rolled back.
    if (!sameAnswerers(ask, row.allowedUsers)) throw new Kept(`提问的回答名单和卡片的 allowed 不同`);
  }
  const changed = run(app.db, "update card_interactions set purpose = 'ask', payload = json_set(payload, '$.askId', ?, '$.legacyPurpose', ?) where id = ? and purpose = ? and status = 'open'",
    ask.id, inter.purpose, id, inter.purpose).changes;
  if (changed !== 1) throw new Error(`卡片记录 ${id} 改动了 ${changed} 行`);
  return ask.id;
}

/**
 * Rebinds the open old cards whose purpose has a converter. First settles old cards with several
 * questions (whatever their purpose), then each row in its own transaction: a row that throws is left
 * as it was and tried again on the next start. Synchronous; may run again.
 */
export function migrateLegacyCards(app: App): { moved: number; kept: number; failed: number } {
  const out = { moved: 0, kept: 0, failed: 0 };
  const index = legacyIndex(app);
  for (const [card, asks] of index.byCard) {
    if (asks.length < 2) continue;
    try {
      settleLegacyCard(app, card);
    } catch (e) {
      console.warn(`[omem] 旧卡 ${card} 的重复提问没有收掉：${(e as Error).message}`);
    }
  }
  // Oldest first, `id` breaking ties, whatever order each database returns them in.
  const rows = [...table().keys()].flatMap((purpose) => all<{ id: string; created_at: string }>(app.db,
    "select id, created_at from card_interactions where status = 'open' and message_id is not null and purpose = ?", purpose))
    .sort((a, b) => a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const { id } of rows) {
    try {
      const askId = tx(app.db, () => rebind(app, id, index));
      index.byCard.set(id, [askId]);
      index.count = askCount(app);
      out.moved++;
    } catch (e) {
      if (e instanceof Kept) {
        out.kept++;
        if (e.message) console.log(`[omem] 旧卡 ${id} 留在旧回调上：${e.message}`);
      } else {
        out.failed++;
        console.warn(`[omem] 旧卡 ${id} 换绑失败，下次启动再试：${(e as Error).message}`);
      }
    }
  }
  if (out.moved || out.kept || out.failed) console.log(`[omem] 旧卡换绑：换绑 ${out.moved} 张，留在旧回调 ${out.kept} 张，失败 ${out.failed} 张`);
  return out;
}
