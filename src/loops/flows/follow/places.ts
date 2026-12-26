import { seqFilter, seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { accessibleSpaces, canWrite } from "../../../core/users.ts";
import { now, truncate } from "../../../core/util.ts";
import { restrictedSourceFilter, sourceVisible } from "../../../kernel/identity/visibility.ts";
import { chatFollowChoices, chatFollowStates, chatMaterials, mainMaterialCopy } from "../../../context/items/work/chat-follow-state.ts";
import { addChange } from "../../../context/items/changes/changes.ts";
import { prepareMaterials } from "../../../context/items/work/materials.ts";
import { addItemEvent, findItem, isClosed, type Item } from "../../../context/items/store.ts";
import { descendantIds } from "../../../context/items/tree.ts";
import { syncFollowGroups } from "../../intake/listen-items.ts";
import { initFollow } from "./index.ts";

/**
 * Which chats an item follows is 整理's call (docs/v2/context/source-findings.md): a finding of an ingest run
 * that says the whole chat is about the item (`whole_chat`: a chat made for it, the project's group)
 * puts the chat among the item's materials; a chat the assistant put there that the last
 * EMPTY_BATCHES batches of 整理 of it said nothing about the item is no longer followed. The owner's
 * own choices win: a chat they took out is not put back, one they put in themselves is never dropped.
 */

/** Batches of 整理 of a chat with findings, none of them about the item, before it stops being followed. */
export const EMPTY_BATCHES = 5;

type ChatSource = { id: string; title: string; uri: string; space_id: string; captured_at: string };

/** The chat itself (not a monthly copy) as the item's person may read it, one copy, preferring the item's space. */
async function liveChatSource(app: App, item: Item, chat: string): Promise<ChatSource | null> {
  const scope = await accessibleSpaces(app, item.userId);
  const filter = await restrictedSourceFilter(app, item.userId);
  const copies = await seqFilter(await all<ChatSource>(app.db, `select sources.id,sources.title,sources.uri,sources.space_id,sources.captured_at from sources
    where sources.uri=? and sources.kind='chat' and sources.deleted_at is null and ${filter.sql}
      ${scope ? "and sources.space_id in (select value from json_each(?))" : ""}`,
  `lark:${chat}`, ...filter.params, ...(scope ? [JSON.stringify(scope)] : [])), async (s) => await sourceVisible(app, item.userId, s.id) === true);
  return copies.length ? await mainMaterialCopy(app, item, copies) : null;
}

const treeOf = async (app: App, item: Item) => [item.id, ...await descendantIds(app, item.id, await accessibleSpaces(app, item.userId) ?? undefined)];

/** The owner took this chat out of the item (or of something under it), or out of its 关注's list. */
async function takenOut(app: App, item: Item, chat: string) {
  if ((await chatFollowChoices(app, item.id)).dropped.has(chat)) return true;
  return seqSome(await treeOf(app, item), async (id) => (await chatFollowStates(app, id)).get(chat)?.state === "removed");
}

export type ChatLinkResult = { linked: boolean; why: string };

/**
 * A finding said the whole chat is about the item: put the chat among the item's materials (by the
 * assistant, noted 整理关联) and follow it from its current end. Only the writer's own open item;
 * never a chat the owner took out, one they added to the 关注's list themselves, or one already
 * linked under another item of the same tree. A chat put down earlier is followed again.
 */
export async function linkChatFromFinding(app: App, f: { findingId: string; itemId: string; chatId: string; userId: string; runId: string | null; refs: string[] }): Promise<ChatLinkResult> {
  const item = await findItem(app, f.itemId);
  if (!item || item.userId !== f.userId || isClosed(item.status) || item.status === "candidate") return { linked: false, why: "只给自己开着的事项挂整个群" };
  if (!await canWrite(app, item.userId, item.spaceId)) return { linked: false, why: "事项所在空间不能写" };
  const chat = f.chatId;
  if (await takenOut(app, item, chat)) return { linked: false, why: "本人从这件事里移除过这个群，不再挂回" };
  if ((await chatFollowChoices(app, item.id)).added.has(chat)) return { linked: false, why: "本人已经把这个群加进关注的群列表" };
  const links = (await chatMaterials(app, await treeOf(app, item), item.userId)).filter((l) => l.chat === chat);
  if (links.some((l) => l.item_id !== item.id)) return { linked: false, why: "这个群已经挂在下面的事项上" };
  const before = (await chatFollowStates(app, item.id)).get(chat)?.state;
  if (links.length && before !== "idle") return { linked: false, why: "这个群已经在事项材料里" };
  const source = await liveChatSource(app, item, chat);
  if (!source) return { linked: false, why: "事项的人读不到这个群" };
  let attach: Awaited<ReturnType<typeof prepareMaterials>>;
  try {
    attach = await prepareMaterials(app, [{ kind: "source", ref: source.id, note: "整理关联" }], item.userId, "agent", f.runId ?? undefined);
  } catch (e) {
    return { linked: false, why: (e as Error).message };
  }
  const done = await tx(app.db, async () => {
    // The owner may have taken it out while the source was being checked.
    if (await takenOut(app, item, chat)) return false;
    await attach(item.id);
    await run(app.db, `insert into item_chat_follow(item_id,chat_id,state,updated_at) values(?,?,'active',?)
      on conflict(item_id,chat_id) do update set state='active',empty_batches=0,last_batch=null,updated_at=excluded.updated_at`, item.id, chat, now());
    const summary = `${before === "idle" ? "重新跟进" : "开始跟进"}会话「${truncate(source.title, 120)}」：整理认为整个群都在谈这件事`;
    await addItemEvent(app, item.id, "note", summary, "host", f.refs);
    await addChange(app, { itemId: item.id, type: "info", origin: "context", summary, source: `context:${f.findingId}`, refs: f.refs });
    return true;
  });
  if (!done) return { linked: false, why: "本人从这件事里移除过这个群，不再挂回" };
  // A newly linked place starts at its current end (loops/flows/follow/index.ts), and the 关注's groups follow the materials.
  await initFollow(app, item.id);
  await syncFollowGroups(app, item.id);
  return { linked: true, why: before === "idle" ? "重新跟进这个群" : "已把这个群挂进事项材料" };
}

/** Items with this chat among their materials: a captured copy of it, or a Feishu conversation in it. */
async function itemsLinkedTo(app: App, chat: string): Promise<string[]> {
  return (await all<{ item_id: string }>(app.db, `select distinct item_id from item_materials where
      (kind='source' and ref in (select id from sources where kind='chat' and (uri=?1 or uri glob ?2)))
      or (kind='conversation' and ref in (select id from conversations where channel like 'lark%' and (external_id=?3 or external_id glob ?4)))`,
  `lark:${chat}`, `lark:${chat}@*`, chat, `${chat}#*`)).map((r) => r.item_id);
}

/**
 * One batch of 整理 is over (an ingest run that finished): for each chat it wrote findings about,
 * every item the assistant linked that chat to counts the batch. A finding of the batch about the item
 * (or something under it) starts the count over; EMPTY_BATCHES in a row without one stop following the
 * chat, its material kept. A chat the owner put in (by hand, or into the 关注's list) is not counted.
 * Returns the items that stopped following a chat.
 */
export async function settleIngestBatch(app: App, runId: string): Promise<string[]> {
  const byChat = new Map<string, Set<string>>();
  for (const r of await all<{ chat_id: string; item_id: string | null }>(app.db,
    "select chat_id, item_id from source_findings where run_id = ? and retracted = 0 and chat_id is not null", runId)) {
    const about = byChat.get(r.chat_id) ?? new Set<string>();
    if (r.item_id) about.add(r.item_id);
    byChat.set(r.chat_id, about);
  }
  const parked: string[] = [];
  for (const [chat, about] of byChat) {
    for (const itemId of await itemsLinkedTo(app, chat)) {
      const item = await findItem(app, itemId);
      if (!item || isClosed(item.status)) continue;
      const choices = await chatFollowChoices(app, item.id);
      if (choices.added.has(chat) || choices.dropped.has(chat)) continue;
      const materials = (await chatMaterials(app, [item.id], item.userId)).filter((l) => l.chat === chat);
      if (!materials.length || materials.some((l) => l.added_by !== "agent")) continue;
      const state = (await chatFollowStates(app, item.id)).get(chat);
      if (state && (state.state !== "active" || state.last_batch === runId)) continue;
      const streak = (await treeOf(app, item)).some((id) => about.has(id)) ? 0 : (state?.empty_batches ?? 0) + 1;
      const next = streak >= EMPTY_BATCHES ? "idle" : "active";
      const named = materials.find((m) => m.kind === "source");
      const title = (named && (await one<{ title: string }>(app.db, "select title from sources where id = ?", named.ref))?.title) || chat;
      await tx(app.db, async () => {
        await run(app.db, `insert into item_chat_follow(item_id,chat_id,state,empty_batches,last_batch,updated_at) values(?,?,?,?,?,?)
          on conflict(item_id,chat_id) do update set state=excluded.state,empty_batches=excluded.empty_batches,last_batch=excluded.last_batch,updated_at=excluded.updated_at`,
        item.id, chat, next, streak, runId, now());
        if (next !== "idle") return;
        const summary = `不再跟进会话「${truncate(title, 120)}」：最近 ${EMPTY_BATCHES} 批整理都没有这件事的内容`;
        await addItemEvent(app, item.id, "note", summary, "host");
        await addChange(app, { itemId: item.id, type: "info", origin: "context", summary, source: `context:${chat}:${runId}` });
      });
      if (next === "idle") {
        parked.push(item.id);
        await initFollow(app, item.id);
        await syncFollowGroups(app, item.id);
      }
    }
  }
  return parked;
}
