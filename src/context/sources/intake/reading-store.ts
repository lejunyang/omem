import { seqSome } from "../../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, iterate, one } from "../../../core/db.ts";
import { HttpError, json, newId } from "../../../core/util.ts";
import { storedChannelSemantics } from "../../../kernel/channels/stored-semantics.ts";
import { chatLinesSince } from "../../../kernel/identity/chat-readers.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { listVisibleProposals, readProposalDetail, submitHostProposal } from "../../../kernel/proposals/service.ts";
import type { Level, Proposal, ProposalKind } from "../../../kernel/proposals/types.ts";
import { retimeIngest } from "../jobs/ingest.ts";
import { getSource, type Source } from "../store.ts";
import { isPrivateChat } from "./archive.ts";
import { setReadingTier } from "./attention.ts";
import { chatOfSource, knownGroup } from "./chat-copies.ts";
import { ingestKept, keptSources, openedSources } from "./ingest-result.ts";
import { clearReadingEmpty, readingPace } from "./reading.ts";
import { participated, supportsReadingTier } from "./reading-tier.ts";

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    ingestRulesNaming: (app: App, chatId: string, title: string, limit: number) => string | Promise<string>;
  }
}

const kind = "reading-store";
const day = 86400_000;
type Chat = { sourceId: string; title: string; empty: number; lastKeptAt: string | null; newLines: number };
export type ReadingStoreChange = { chats: Chat[]; exclude: string[] };

/** 成员采集的会话可能只有群成员记录，本机采集的会话还可以从采集游标认出单聊。 */
async function groupChat(app: App, source: Source, chat: string) {
  if (await isPrivateChat(app, source) || source.meta.chatKind === "bot") return false;
  return await storedChannelSemantics("lark")?.capturedGroup(app, chat) ?? await knownGroup(app, chat);
}

/** 和连续读空一样，只看这一份自己的结果。每个空间倒着查一遍，找到最近一次就停；一直没有结果的会翻到底，所以看过几次运行就让出一下。 */
async function lastKept(app: App, userId: string, spaceId: string, chats: Chat[]) {
  const missing = new Map(chats.map(chat => [chat.sourceId, chat]));
  let looked = 0;
  // 中间会让出，游标不能一直开着：先只取编号，输入到时候再读。
  for (const row of await all<{ id: string; finished_at: string }>(app.db,
    `select id,finished_at from runs where user_id=? and space_id=? and kind='ingest' and status='done'
     order by finished_at desc`, userId, spaceId)) {
    const { sourceIds, sourceStarts }: { sourceIds: string[]; sourceStarts?: Record<string, number> } = json((await one<{ input: string }>(app.db, "select input from runs where id=?", row.id))?.input, { sourceIds: [] });
    if (++looked % 20 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    if (!sourceIds.some(id => missing.has(id)) || !await ingestKept(app, row.id)) continue;
    const opened = await openedSources(app, row.id, sourceIds.map(sourceId => ({ sourceId, from: sourceStarts?.[sourceId] ?? 1, to: Infinity })));
    for (const id of await keptSources(app, row.id, [...opened.keys()])) {
      const chat = missing.get(id);
      if (!chat) continue;
      chat.lastKeptAt = row.finished_at;
      missing.delete(id);
    }
    if (!missing.size) break;
  }
}

export async function proposeReadingStore(app: App) {
  const threshold = app.config.ingest.tiers.storeAfterEmpty;
  if (!threshold || !contextActive("chats")) return;
  const since = Date.now() - 30 * day;
  const pending = new Set<string>(), undone = new Set<string>();
  for (const row of await all<{ state: string; origin: string; from_scope: string; result_refs: string; change: string }>(app.db,
    `select state,origin,from_scope,result_refs,change from proposals where kind=? and
      (state='pending' or (state='withdrawn' and decided_at>?) or (state='expired' and updated_at>?))`, kind, new Date(since).toISOString(), new Date(since).toISOString())) {
    const { userId } = JSON.parse(row.origin);
    if (row.state === "pending") pending.add(`${userId}/${JSON.parse(row.from_scope).spaceId}`);
    // 放到过期的和撤销一样，30 天内不再提这几个会话。
    else if (row.state === "expired") for (const c of (JSON.parse(row.change) as ReadingStoreChange).chats) undone.add(`${userId}/src:${c.sourceId}`);
    else for (const ref of JSON.parse(row.result_refs)) undone.add(`${userId}/${ref}`);
  }
  const batches = new Map<string, { userId: string; spaceId: string; scope: Level; chats: Chat[] }>();
  type Row = { id: string; space_id: string; owner_id: string; kind: string; reading_empty: number };
  for await (const { id, space_id: spaceId, owner_id: userId, kind: spaceKind, reading_empty: empty } of iterate<Row>(app.db,
    `select s.id,s.space_id,p.owner_id,p.kind,s.reading_empty from sources s join spaces p on p.id=s.space_id
     where s.kind='chat' and s.deleted_at is null and s.reading_tier is null and s.reading_empty>=?
     order by s.reading_empty desc,s.id`, threshold)) {
    const key = `${userId}/${spaceId}`;
    if (pending.has(key) || undone.has(`${userId}/src:${id}`) || batches.get(key)?.chats.length === 20) continue;
    if (!await can(app, userId, "sources.edit", { kind: "source", id })) continue;
    const source = await getSource(app, id);
    const chat = await chatOfSource(app, id);
    if (!chat || !supportsReadingTier(source) || !await groupChat(app, source, chat)) continue;
    const pace = await readingPace(app, source, userId);
    if (pace.tier !== "digest" || pace.demoted.count < threshold) continue;
    if (await participated(app, chat, userId, since) ||
        await seqSome(extensions("ingestRulesNaming"), async naming => await naming(app, chat, source.title, 1))) continue;
    const scope: Level = spaceKind === "personal" ? { level: "personal", spaceId, userId } : { level: "space", spaceId };
    if (!batches.has(key)) batches.set(key, { userId, spaceId, scope, chats: [] });
    batches.get(key)!.chats.push({ sourceId: id, title: source.title, empty, lastKeptAt: null, newLines: (await chatLinesSince(app, id, since)).size });
  }
  for (const { userId, spaceId, scope, chats } of batches.values()) {
    await lastKept(app, userId, spaceId, chats);
    await submitHostProposal(app, userId, {
      ref: { kind, id: newId("p") }, from: scope, to: scope,
      title: `将 ${chats.length} 个长期没有读出结果的会话改为只入库`,
      change: { chats, exclude: [] } satisfies ReadingStoreChange,
      evidence: { refs: chats.map(c => `src:${c.sourceId}`) },
    });
  }
}

function summary(p: Proposal) {
  const { chats } = p.change as ReadingStoreChange;
  return ["采纳后消息照常保存、可检索，停止自动精读。", ...chats.map(c =>
    `${c.title}（${c.sourceId}）连续读空 ${c.empty} 次，最近一次读出结果：${c.lastKeptAt ?? "没有"}，近 30 天新增 ${c.newLines} 行。`)].join("\n");
}

const edit = z.object({ exclude: z.array(z.string()) });
/** 采纳时的备注只有写成 {"exclude":[材料 id]} 才算“这几个不改”；人随手写的一句话照常整批采纳。 */
function excluded(note: string | undefined, fallback: string[]) {
  if (!note?.trim().startsWith("{")) return fallback;
  try { return edit.parse(JSON.parse(note)).exclude; } catch { return fallback; }
}

export const readingStoreProposalKind: ProposalKind = {
  id: kind, label: "只入库", store: "proposals",
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind, id }),
  visibleTo: (_app, _userId, entries) => entries.map(() => false),
  decision: (_app, p) => ({ action: "resource.decide", ownerId: p.origin.userId! }),
  async validate() {},
  async preview(_app, p) {
    return [{ label: "精读档位", before: "汇总", after: summary(p) }];
  },
  async commit(app, p, caller, action, note) {
    if (action !== "adopt" && action !== "undo") return;
    const { chats, exclude } = p.change as ReadingStoreChange;
    const undo = action === "undo";
    const omitted = undo ? exclude : excluded(note, exclude);
    const resultRefs: string[] = [];
    for (const { sourceId } of chats) {
      const ref = `src:${sourceId}`;
      if (undo ? !p.resultRefs.includes(ref) : omitted.includes(sourceId)) continue;
      if (!await can(app, caller.userId, "sources.edit", { kind: "source", id: sourceId })) throw new HttpError(403, "没有权限修改这份材料的档位");
      if (!await setReadingTier(app, sourceId, undo ? null : "store", "proposal")) continue;
      if (undo) await clearReadingEmpty(app, sourceId);
      await retimeIngest(app, await getSource(app, sourceId));
      resultRefs.push(ref);
    }
    return { resultRefs: undo ? p.resultRefs : resultRefs, undoUntil: undo ? null : new Date(Date.now() + 7 * day).toISOString() };
  },
  summary: p => ({ text: summary(p), link: null }),
};
