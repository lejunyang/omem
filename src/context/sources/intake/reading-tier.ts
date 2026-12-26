import { seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { findUser } from "../../../core/users.ts";
import { storedChannelSemantics } from "../../../kernel/channels/stored-semantics.ts";
import { openIdsOf } from "../../../kernel/identity/chat-readers.ts";
import { classify } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { itemAccess } from "../../items/access.ts";
import { getItem } from "../../items/store.ts";
import { chatOpenItems, personIds, profileFacts, speakerProfiles } from "../profiles.ts";
import type { Source } from "../store.ts";
import { fixedReadingTier, LEVEL_LABELS } from "./attention.ts";
import { chatIdOf } from "./chat-brief.ts";

export const READING_TIERS = ["store", "follow", "normal", "digest"] as const;
export type ReadingTier = (typeof READING_TIERS)[number];

/** 关注级别决定是否整理。能整理的材料再看本人或成员固定的档位。 */
export async function readingOverride(app: App, source: Source, pinGiven?: Awaited<ReturnType<typeof fixedReadingTier>>) {
  const pin = pinGiven === undefined ? await fixedReadingTier(app, source.id) : pinGiven;
  const level = source.level?.level;
  if (level === "reference" || level === "ignore")
    return { tier: "store" as const, reason: `关注级别为${LEVEL_LABELS[level]}`, fixed: !!pin.tier };
  if (pin.tier) return { tier: pin.tier, reason: pin.by === "proposal" ? "采纳提议后固定" : pin.by === "owner" ? "本人手动固定" : "成员手动固定", fixed: true };
}

export function supportsReadingTier(source: Pick<Source, "kind" | "uri">) {
  return classify("sources", source).every(kind => kind === "chats");
}

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    ingestLinked: (app: App, linked: { refs: string[] } | { chats: string[] }) => unknown;
    ingestItemsFollowing: (app: App, sourceId: string, userId: string) => { id: string }[] | Promise<{ id: string }[]>;
    ingestChatWatch: (app: App, chatId: string, userId: string) => string | undefined | Promise<string | undefined>;
  }
}

/** 没有群关联可查时，只认事项的材料清单和直接引用的原文。 */
async function directlyReferenced(app: App, sourceId: string, userId: string) {
  return seqSome(await all<{ kind: string; space_id: string }>(app.db,
    `select kind,space_id from items where user_id=? and status not in ('done','cancelled','expired')
      and (id in (select item_id from item_materials where kind='source' and ref=?) or source_refs like ? or source_refs like ?)`,
    userId, sourceId, `%"src:${sourceId}"%`, `%"src:${sourceId}#%`), async item => !classify("items", item).length && await itemAccess(app, userId, { userId, spaceId: item.space_id }, "read"));
}

/** 同一条消息可能有几份副本，行号和交给哪份精读都按这份材料取。 */
async function speakerWorksOnItem(app: App, sourceId: string, userId: string, from: number) {
  const speakers = await storedChannelSemantics("lark")?.speakersFrom(app, sourceId, from) ?? [];
  // speakerProfiles 已经过滤过期、修订、无权查看和事项已结的事实。
  return seqSome(await speakerProfiles(app, speakers, userId), p => seqSome(p.facts, async f => {
    if (!f.itemId || (f.aspect !== "works_on" && f.aspect !== "key_in")) return false;
    const item = await getItem(app, f.itemId);
    return item.userId === userId && !classify("items", item).length;
  }));
}

/** 自动定档看近两周，只入库提议看近 30 天，恢复档位只看这份材料的未读行。 */
export async function participated(app: App, chatId: string, userId: string, since: number | { sourceId: string; from: number }) {
  const ids = new Set(await openIdsOf(app, userId, (await findUser(app, userId))?.email));
  const stored = storedChannelSemantics("lark");
  if (!stored) return false;
  const named = stored.ownerIds(app, userId);
  for (const key of [named.primary, ...named.extra]) if (key)
    for (const id of await personIds(app, key)) ids.add(id);
  return await stored.participatedSince(app, chatId, userId, ids, since);
}

export async function linkedItemReason(app: App, source: Source, userId: string) {
  if (!contextActive("items")) return;
  const chat = chatIdOf(source);
  const ordinary = async ({ id }: { id: string }) => !classify("items", await getItem(app, id)).length;
  if (chat ? await seqSome(await chatOpenItems(app, chat, userId), ordinary) : await directlyReferenced(app, source.id, userId))
    return "有未结事项关联这份材料";
  if (source.kind === "chat" && await seqSome(extensions("ingestItemsFollowing"), async following => seqSome(await following(app, source.id, userId), ordinary)))
    return "有未结事项在跟这个会话";
}

export async function automaticReadingTier(app: App, source: Source, userId: string, from: number): Promise<{ tier: Exclude<ReadingTier, "store">; reason: string }> {
  const linked = await linkedItemReason(app, source, userId);
  if (linked) return { tier: "follow", reason: linked };
  if (source.kind !== "chat") return { tier: "normal", reason: "这份材料按常规整理" };
  const chat = chatIdOf(source);
  const people = contextActive("people");
  if (chat) for (const watch of extensions("ingestChatWatch")) {
    const reason = await watch(app, chat, userId);
    if (reason) return { tier: "follow", reason };
  }
  if (contextActive("items") && people && await speakerWorksOnItem(app, source.id, userId, from))
    return { tier: "follow", reason: "本批发言人正在做未结事项或是其中的关键人" };
  const code = chat && people ? (await profileFacts(app, userId, `chat:${chat}`)).find(f => f.aspect === "kind")?.kindCode : undefined;
  if (code === "temporary" || code === "project" || code === "duty") return { tier: "normal", reason: "群画像标为工作类" };
  if (chat && await participated(app, chat, userId, Date.now() - 14 * 86400_000)) return { tier: "normal", reason: "近 14 天在这个会话发过言或被 @ 过" };
  const kind = code === "notice" ? "通知群，" : code === "public" ? "公开讨论群，" : "";
  return { tier: "digest", reason: `${kind}近 14 天没有发言或被 @ 的记录` };
}
