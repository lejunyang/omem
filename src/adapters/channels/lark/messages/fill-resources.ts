import type { App } from "../../../../core/app.ts";
import { all, one, dbBegun, dbTurn, dbAfter } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import { resourceKeys } from "../docs/lark-resource-keys.ts";
import { knownResourceFile, messageResourceFile, type ResourceRef } from "./lark-messages.ts";

/** Image and file keys a message refers to: `![Image](img_…)`, `[Image: img_…]`, `<file key="file_…">`, `<video key=…>`. */
const keysIn = (text: string) => [...resourceKeys(text).required];

/**
 * Images and files of captured messages that have no local copy: rows whose download failed or was
 * off, and lines of chat sources captured before rows were kept. `chatIds` limits it to those chats.
 */
export async function missingResources(app: App, chatIds?: string[]) {
  const out: { messageId: string; key: string }[] = [];
  const inChats = chatIds?.length ? ` and chat_id in (${chatIds.map(() => "?").join(",")})` : "";
  const rows = await all<{ message_id: string; content: string; raw_content: string | null; msg_type: string; resources: string }>(
    app.db,
    `select message_id, content, raw_content, msg_type, resources from lark_messages where (content like '%img_%' or content like '%file_%' or raw_content like '%key%' or resources != '{}')${inChats}`,
    ...(chatIds ?? []),
  );
  for (const r of rows) {
    const refs = json<Record<string, ResourceRef>>(r.resources, {});
    const keys = resourceKeys(r.content, r.raw_content, r.msg_type);
    for (const [key, ref] of Object.entries(refs)) if (!ref.optional && !keys.optional.has(key)) keys.required.add(key);
    for (const key of keys.required) if (!await knownResourceFile(app, r.message_id, key)) out.push({ messageId: r.message_id, key });
  }
  const uris = chatIds?.length ? ` and (${chatIds.map(() => "(uri = ? or uri like ?)").join(" or ")})` : " and uri like 'lark:oc_%'";
  const sources = await all<{ text: string }>(app.db, `select text from sources where kind = 'chat' and deleted_at is null${uris}`, ...(chatIds ?? []).flatMap((c) => [`lark:${c}`, `lark:${c}@%`]));
  for (const s of sources)
    for (const line of s.text.split("\n")) {
      const id = /\((om_[\w-]+)\)\s*$/.exec(line)?.[1];
      if (!id || !/(?:img|file)_/.test(line) || await one(app.db, "select 1 from lark_messages where message_id = ?", id)) continue;
      for (const key of keysIn(line)) if (!await knownResourceFile(app, id, key)) out.push({ messageId: id, key });
    }
  return out;
}

type FillProgress = { chats: string[] | null; total: number; done: number; fetched: number; failed: number; startedAt: string; finishedAt?: string };
let filling: FillProgress | null = null;
let lastFill: FillProgress | null = null;

/** Download every missing image and file (see missingResources) one at a time. The owner's lark-cli reads them; the bot is the fallback for its own chats. */
export async function fillResources(app: App, chatIds?: string[], onProgress?: (p: FillProgress) => void) {
  const todo = await missingResources(app, chatIds);
  const p: FillProgress = { chats: chatIds?.length ? chatIds : null, total: todo.length, done: 0, fetched: 0, failed: 0, startedAt: new Date().toISOString() };
  filling = p;
  try {
    for (const t of todo) {
      const file = await messageResourceFile(app, t.messageId, t.key).catch(() => null);
      if (file) p.fetched++;
      else p.failed++;
      p.done++;
      onProgress?.(p);
    }
  } finally {
    p.finishedAt = new Date().toISOString();
    lastFill = p;
    filling = null;
  }
  return p;
}

/** fillResources without waiting; the owner gets a notification when it is done. */
export async function fillResourcesInBackground(app: App, chatIds?: string[], notifyConversationId?: string) {
  if (filling) return { started: false, reason: "上一次补拉还没结束", progress: filling };
  const total = (await missingResources(app, chatIds)).length;
  if (!total) return { started: false, reason: "没有缺图片或附件的消息" };
  void dbTurn(() => fillResources(app, chatIds))
    .then(async (p) => dbAfter(async () => {
      const { notifyHost } = await import("../../../../kernel/asks/notify.ts");
      await notifyHost(app, { title: `飞书图片和附件补拉完成：${p.fetched}/${p.total}`, body: p.failed ? `${p.failed} 个读不到（多半是已过期、被撤回或没有权限）。` : "全部补齐。", ...(notifyConversationId ? { larkConversationId: notifyConversationId } : { urgency: "later" as const }) });
    }))
    .catch((e) => console.warn("[omem] 补拉飞书图片和附件失败：", (e as Error).message)); await dbBegun();
  return { started: true, total };
}

export function fillResourcesStatus() {
  return filling ? { running: true, ...filling } : lastFill ? { running: false, ...lastFill } : null;
}
