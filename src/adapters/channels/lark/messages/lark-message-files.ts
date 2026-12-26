import { larkResourceRecalled } from "./recall-material.ts";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { App } from "../../../../core/app.ts";
import { captureSpace, hostCaptureSpace } from "../../../../kernel/identity/capture-space.ts";
import { one, run } from "../../../../core/db.ts";
import { storedPath } from "../../../../kernel/db/stored-files.ts";
import { HttpError, json } from "../../../../core/util.ts";
import { importFile } from "../../../../context/sources/import.ts";
import { larkActing, larkCli } from "../lark-cli.ts";
import { messageResourceFile, type ResourceRef } from "./lark-messages.ts";
import { resourceKeys } from "../docs/lark-resource-keys.ts";

/**
 * A Feishu message's attachment for an agent (agents/tools.ts `lark_message_file`, and `lark_read`'s
 * `im +messages-resources-download`, which lark-cli marks as a write because it saves a file): the
 * copy omem keeps. Capture usually saved it already, often as a source (lark-bot.ts, lark-messages.ts,
 * lark-resource-parse.ts); otherwise it is fetched the way the web shows it (`messageResourceFile`:
 * the person's lark-cli, the bot for chats it is in) and imported into the chat's space. Video and
 * audio are kept as files only: omem neither transcribes them nor takes frames.
 *
 * `may`: the caller's read scope — the chat's space, a chat the run itself is in, or a chat Feishu says
 * the caller is in (`reader`, auth/chat-readers.ts). The file goes into the chat's space, where its
 * messages are: completing the chat's capture, not the caller writing there, and those who read the
 * chat read its attachments the same way. Only a read-only run (`writable` empty) gets what is saved already.
 */
export type MessageFile = { key: string; name: string; chatId: string; sourceId?: string; path?: string; media?: boolean; unreadable?: string };

const MEDIA = /\.(mp4|mov|avi|webm|mkv|m4v|mp3|wav|ogg|opus|m4a|aac|flac|amr)$/i;

export async function messageFile(app: App, messageId: string, key: string | undefined, may: { space(id: string): boolean | Promise<boolean>; chat(id: string): boolean; reader?(chatId: string, createMs: number | null): boolean | Promise<boolean>; writable?: string[] | null; archivedSpace?: string; user: string }): Promise<MessageFile> {
  const checkRecall = async () => { if (await larkResourceRecalled(app, messageId)) throw new HttpError(404, "消息附件不可用"); };
  await checkRecall();
  const row = await one<{ chat_id: string; content: string; raw_content: string | null; msg_type: string; resources: string; source_id: string | null; create_ms: number | null }>(
    app.db,
    "select chat_id, content, raw_content, msg_type, resources, source_id, create_ms from lark_messages where message_id = ?",
    messageId,
  );
  let chatId = row?.chat_id;
  let content = row?.content ?? "";
  let type = row?.msg_type ?? "";
  let createMs = row?.create_ms ?? null;
  if (!row) {
    // Not captured: Feishu says which chat it is in (a read).
    const v = await larkCli(["im", "+messages-mget", "--message-ids", messageId, "--as", "user", "--format", "json"]).catch((error) => {
      if (larkActing()?.ruleId) throw error;
      return null;
    });
    const m = ((v?.data?.messages ?? v?.data?.items ?? []) as { chat_id?: string; content?: unknown; msg_type?: string; message_type?: string; create_time?: string }[])[0];
    if (!m?.chat_id) throw new HttpError(404, `读不到消息 ${messageId}：omem 没有采集到它，当前飞书身份也读不到`);
    chatId = m.chat_id;
    content = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
    type = m.msg_type ?? m.message_type ?? "";
    createMs = Number(m.create_time) || null;
  }
  // Only a fresh read with a member's own login belongs in their collection.
  // A saved message still belongs to the chat's archive, even when a member asks for it.
  const login = !row && larkActing()?.userId;
  const spaceId = may.archivedSpace ?? (row?.source_id ? (await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", row.source_id))?.space_id : undefined)
    ?? (login && login === may.user ? await captureSpace(app, "lark", chatId!, login) : await hostCaptureSpace(app, "lark", chatId!));
  if (!await may.space(spaceId) && !may.chat(chatId!) && !await may.reader?.(chatId!, createMs)) throw new HttpError(403, "这条消息所在的群不在本次任务能读的范围内");

  await checkRecall();
  const refs = json<Record<string, ResourceRef>>(row?.resources, {});
  const keys = key ? [key] : [...new Set([...Object.keys(refs).filter((k) => !refs[k].optional), ...resourceKeys(content, row?.raw_content, type).required])];
  if (!keys.length) throw new HttpError(404, `消息 ${messageId} 没有附件`);
  if (keys.length > 1) throw new HttpError(400, `消息 ${messageId} 有 ${keys.length} 个附件，用 file_key 指定要哪个：${keys.join("、")}`);
  const k = keys[0];
  const ref = refs[k];
  const name = ref?.name ?? new RegExp(`key="${k}"[^>]*name="([^"]+)"`).exec(content)?.[1] ?? k;
  if (ref?.sourceId && await one(app.db, "select 1 from sources where id = ? and deleted_at is null", ref.sourceId)) return { key: k, name, chatId: chatId!, sourceId: ref.sourceId };

  if (may.writable && !may.writable.length) throw new HttpError(403, "附件尚未存为材料，本次运行只读，不能保存附件");
  const file = (ref?.file && await storedPath(app, ref.file) ? ref.file : null) ?? (await messageResourceFile(app, messageId, k));
  await checkRecall();
  const path = file ? await storedPath(app, file) : null;
  if (!file || !path) throw new HttpError(404, "下载不到这个附件");
  if (MEDIA.test(name) || MEDIA.test(file) || ["media", "audio"].includes(ref?.type ?? type)) return { key: k, name, chatId: chatId!, path, media: true };

  // Imported under its own name (the stored copy is named by its hash), like the bot's saved files.
  const dir = mkdtempSync(join(tmpdir(), "omem-msg-file-"));
  let imported: Awaited<ReturnType<typeof importFile>> = null;
  let unreadable: string | undefined;
  try {
    // An image known only by its key (`img_v3_…`) has no extension: the stored copy's tells the importer it is an image.
    const named = join(dir, name.replace(/[\\/:*?"<>|]/g, "_") + (extname(name) ? "" : extname(file)));
    copyFileSync(path, named);
    imported = await importFile(app, spaceId, named, { uri: `lark:${chatId}/${messageId}/${k}/${name}`, archive: true, user: may.user });
  } catch (e) {
    // No converter for this format on this machine: the file itself is still there.
    unreadable = (e as Error).message;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  await checkRecall();
  if (row) {
    const now = json<Record<string, ResourceRef>>((await one<{ resources: string }>(app.db, "select resources from lark_messages where message_id = ?", messageId))?.resources, {});
    const base = { ...(now[k] ?? { type: k.startsWith("img_") ? "image" : "file" }), file, name };
    now[k] = imported ? { ...base, sourceId: imported.id, parse: { status: "done" } } : base;
    await run(app.db, "update lark_messages set resources = ? where message_id = ?", JSON.stringify(now), messageId);
  }
  if (!imported) return { key: k, name, chatId: chatId!, path, ...(unreadable ? { unreadable } : {}) };
  return { key: k, name, chatId: chatId!, sourceId: imported.id };
}

/** `im +messages-resources-download --message-id … --file-key …` as lark_read gets it, or null. */
export function resourceDownload(command: string[]): { messageId: string; key?: string } | null {
  if (command[0] !== "im" || command[1] !== "+messages-resources-download") return null;
  const flag = (name: string) => {
    const i = command.findIndex((x) => x === name || x.startsWith(`${name}=`));
    if (i < 0) return undefined;
    return command[i].includes("=") ? command[i].slice(name.length + 1) : command[i + 1];
  };
  const messageId = flag("--message-id");
  return messageId ? { messageId, key: flag("--file-key") } : null;
}
