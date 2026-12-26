import { seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { run } from "../../../core/db.ts";
import { roleTools } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { getRun, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { classify } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { ITEM_ROLE } from "../../items/item-role.ts";
import { itemAccess } from "../../items/access.ts";
import { listItems, type Item } from "../../items/store.ts";
import { materialChat } from "../../items/work/chat-follow-state.ts";
import { itemMaterials } from "../../items/work/materials.ts";
import { queryTerms, terms } from "../../search/tokenize.ts";
import { matchedQueryWords } from "../../wiki/distill/demand.ts";
import { chatIdOf } from "../intake/chat-brief.ts";
import { supportsReadingTier } from "../intake/reading-tier.ts";
import { chatOpenItems } from "../profiles.ts";
import { getSource, readSource } from "../store.ts";

export type Reading = { sourceId: string; from: number; to: number; version: string };
export type WatchItem = { itemId: string; parts: Reading[] };

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    ingestWatchContext: (app: App, userId: string, itemIds: string[]) => string | Promise<string>;
    ingestFollow: (ctx: RunContext, userId: string, spaces: string[], reading: Reading[], copyLines?: Record<string, number[]>) => Promise<{
      briefs(): Promise<string[]>;
      finish(notHere: Set<string>): Promise<void>;
    } | undefined>;
  }
}

/** 预查和精读用同一份关联规则。查询词只对照这次分给这份副本的行。 */
export async function watchMatches(app: App, userId: string, watching: Item[], reading: Reading[], copyLines?: Record<string, number[]>) {
  const items = await seqFilter(watching, async i => (i.kind === "watch" || i.kind === "waiting") && i.userId === userId &&
    !classify("items", i).length && await itemAccess(app, userId, i, "read"));
  const matches = new Map<string, { item: Item; parts: Reading[] }>();
  if (!items.length || !roleTools(app, "ingest").tools.includes("notify")) return matches;
  const places = await seqFlatMap(items, async item => seqMap((await itemMaterials(app, item.id))
    .filter(m => m.kind === "source" || m.kind === "conversation"), async m => ({ itemId: item.id, kind: m.kind, ref: m.ref, chat: m.kind === "conversation" ? await materialChat(app, m, userId) : undefined })));
  for (const part of reading) {
    const { sourceId, from, to } = part;
    const s = await getSource(app, sourceId);
    if (!supportsReadingTier(s)) continue;
    const chat = chatIdOf(s);
    const tied = new Set(chat ? (await chatOpenItems(app, chat, userId)).map(i => i.id) : []);
    if (chat) for (const following of extensions("ingestItemsFollowing"))
      for (const i of await following(app, sourceId, userId)) tied.add(i.id);
    for (const link of places) {
      if (link.kind === "source" ? link.ref === sourceId : s.uri === `conversation:${link.ref}` || chat && link.chat === chat)
        tied.add(link.itemId);
    }
    const selected = copyLines?.[sourceId];
    const ranges: Reading[] = [];
    if (!selected) ranges.push(part);
    else for (const line of selected) {
      const previous = ranges.at(-1);
      if (previous && previous.to + 1 === line) previous.to = line;
      else ranges.push({ ...part, from: line, to: line });
    }
    let words: Set<string> | undefined;
    for (const item of items) {
      const refs = [...item.sourceRefs, ...item.watch?.sources ?? []];
      if (!tied.has(item.id) && !refs.some(r => r.replace(/^src:/, "").split("#")[0] === sourceId || r === s.uri || r === chat)) {
        const query = item.watch?.query;
        if (!query || (item.watch?.spaces?.length && !item.watch.spaces.includes(s.spaceId))) continue;
        if (!words) {
          const text = (await readSource(app, sourceId, from, to)).text;
          const lines = selected ? text.split("\n").filter((_, i) => selected.includes(from + i)).join("\n") : text;
          words = new Set(terms(`${s.title}\n${lines}`));
        }
        if (!matchedQueryWords(queryTerms(query), words)) continue;
      }
      if (!matches.has(item.id)) matches.set(item.id, { item, parts: [] });
      matches.get(item.id)!.parts.push(...ranges);
    }
  }
  return matches;
}

/** 这批对上了本人在盯或在等的事项：巡检已经把它交给精读，轻判不能再把它跳过。 */
export async function watchedHere(app: App, userId: string, spaces: string[], reading: Reading[], copyLines?: Record<string, number[]>) {
  if (app.config.supervise.heartbeat.material !== "ingest" || !contextActive("items") || !contextActive("skills")) return false;
  return (await watchMatches(app, userId, await listItems(app, { status: "active", userId, spaceIds: spaces, limit: Number.MAX_SAFE_INTEGER }), reading, copyLines)).size > 0;
}

/** 预判跳过时只交接进度。要读时才取事项现状、技能副本和角色的模型设置。 */
export async function prepareIngestFollow(ctx: RunContext, userId: string, spaces: string[], reading: Reading[], copyLines: Record<string, number[]> | undefined, skipped: boolean) {
  const { app } = ctx;
  if (!contextActive("items") || !contextActive("skills")) return;
  const [prepare] = extensions("ingestFollow");
  const follow = app.config.flows.follow.enabled ? await prepare?.(ctx, userId, spaces, reading, copyLines) : undefined;
  if (skipped) return follow?.finish(new Set());
  const watch: string[] = [];
  let recent = "";
  if (app.config.supervise.heartbeat.material === "ingest") {
    const open = await listItems(app, { status: "active", userId, spaceIds: spaces, limit: Number.MAX_SAFE_INTEGER });
    const matches = await watchMatches(app, userId, open, reading, copyLines);
    if (matches.size) {
      const watchItems: WatchItem[] = [];
      for (const { item, parts } of matches.values()) {
        watchItems.push({ itemId: item.id, parts });
        const refs = parts.map(p => `src:${p.sourceId}#L${p.from}-L${p.to}`).join("、");
        watch.push(`- ${item.id} [${item.kind === "watch" ? "关注" : "等待"}] ${item.title}${item.waitingOn ? `（等 ${item.waitingOn}）` : ""}${item.watch?.query ? `，关注 ${item.watch.query}` : ""}${item.dueAt ? `，截止 ${item.dueAt}` : ""} · ${refs}`);
      }
      const input = { ...(await getRun(app, ctx.run.id)).input, watchItems };
      await run(app.db, "update runs set input=? where id=?", JSON.stringify(input), ctx.run.id);
      const [watchContext] = extensions("ingestWatchContext");
      recent = await watchContext(app, userId, [...matches.keys()]);
    }
  }
  if (!follow && !watch.length) return;
  const { roles, roleGroups, roleModels } = app.config.agents;
  const profileRole = roles[ITEM_ROLE] || roleGroups[ITEM_ROLE] || roleModels[ITEM_ROLE] ? ITEM_ROLE : undefined;
  return {
    options: { ingestItems: { follow: await follow?.briefs() ?? [], watch, recent }, ...(follow && { addTools: ["note_item_change"], profileRole }) },
    finish: follow?.finish,
  };
}
