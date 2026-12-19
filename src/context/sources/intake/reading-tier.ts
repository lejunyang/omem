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
export function readingOverride(app: App, source: Source, pin = fixedReadingTier(app, source.id)) {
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
    ingestLinked: (app: App, linked: { refs: string[] } | { chats: string[] }) => void;
    ingestItemsFollowing: (app: App, sourceId: string, userId: string) => { id: string }[];
    ingestChatWatch: (app: App, chatId: string, userId: string) => string | undefined;
  }
}

/** 没有群关联可查时，只认事项的材料清单和直接引用的原文。 */
function directlyReferenced(app: App, sourceId: string, userId: string) {
  return all<{ kind: string; space_id: string }>(app.db,
    `select kind,space_id from items where user_id=? and status not in ('done','cancelled','expired')
      and (id in (select item_id from item_materials where kind='source' and ref=?) or source_refs like ? or source_refs like ?)`,
    userId, sourceId, `%"src:${sourceId}"%`, `%"src:${sourceId}#%`)
    .some(item => !classify("items", item).length && itemAccess(app, userId, { userId, spaceId: item.space_id }, "read"));
}

/** 同一条消息可能有几份副本，行号和交给哪份精读都按这份材料取。 */
function speakerWorksOnItem(app: App, sourceId: string, userId: string, from: number) {
  const speakers = storedChannelSemantics("lark")?.speakersFrom(app, sourceId, from) ?? [];
  // speakerProfiles 已经过滤过期、修订、无权查看和事项已结的事实。
  return speakerProfiles(app, speakers, userId).some(p => p.facts.some(f => {
    if (!f.itemId || (f.aspect !== "works_on" && f.aspect !== "key_in")) return false;
    const item = getItem(app, f.itemId);
    return item.userId === userId && !classify("items", item).length;
  }));
}

/** 自动定档看近两周，只入库提议看近 30 天，恢复档位只看这份材料的未读行。 */
export function participated(app: App, chatId: string, userId: string, since: number | { sourceId: string; from: number }) {
  const ids = new Set(openIdsOf(app, userId, findUser(app, userId)?.email));
  const stored = storedChannelSemantics("lark");
  if (!stored) return false;
  const named = stored.ownerIds(app, userId);
  for (const key of [named.primary, ...named.extra]) if (key)
    for (const id of personIds(app, key)) ids.add(id);
  return stored.participatedSince(app, chatId, userId, ids, since);
}

export function linkedItemReason(app: App, source: Source, userId: string) {
  if (!contextActive("items")) return;
  const chat = chatIdOf(source);
  const ordinary = ({ id }: { id: string }) => !classify("items", getItem(app, id)).length;
  if (chat ? chatOpenItems(app, chat, userId).some(ordinary) : directlyReferenced(app, source.id, userId))
    return "有未结事项关联这份材料";
  if (source.kind === "chat" && extensions("ingestItemsFollowing").some(following => following(app, source.id, userId).some(ordinary)))
    return "有未结事项在跟这个会话";
}

export function automaticReadingTier(app: App, source: Source, userId: string, from: number): { tier: Exclude<ReadingTier, "store">; reason: string } {
  const linked = linkedItemReason(app, source, userId);
  if (linked) return { tier: "follow", reason: linked };
  if (source.kind !== "chat") return { tier: "normal", reason: "这份材料按常规整理" };
  const chat = chatIdOf(source);
  const people = contextActive("people");
  if (chat) for (const watch of extensions("ingestChatWatch")) {
    const reason = watch(app, chat, userId);
    if (reason) return { tier: "follow", reason };
  }
  if (contextActive("items") && people && speakerWorksOnItem(app, source.id, userId, from))
    return { tier: "follow", reason: "本批发言人正在做未结事项或是其中的关键人" };
  const code = chat && people ? profileFacts(app, userId, `chat:${chat}`).find(f => f.aspect === "kind")?.kindCode : undefined;
  if (code === "temporary" || code === "project" || code === "duty") return { tier: "normal", reason: "群画像标为工作类" };
  if (chat && participated(app, chat, userId, Date.now() - 14 * 86400_000)) return { tier: "normal", reason: "近 14 天在这个会话发过言或被 @ 过" };
  const kind = code === "notice" ? "通知群，" : code === "public" ? "公开讨论群，" : "";
  return { tier: "digest", reason: `${kind}近 14 天没有发言或被 @ 的记录` };
}
