import { larkMaterialRecalled } from "../messages/recall-material.ts";
import { groupForm, isApp, persistChatMessages } from "../messages/lark-messages.ts";
import { resourceKeys } from "../docs/lark-resource-keys.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleIngest } from "../../../../kernel/agent/jobs.ts";
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { importCapturedFile, keepOriginal, needsDocumentConversion } from "../../../../context/sources/import.ts";
import { materialIntake } from "../../../../kernel/identity/capture/arriving.ts";
import { LeftOut } from "../../../../kernel/identity/capture/rules.ts";
import { MaterialHeld } from "../../../../kernel/identity/capture/screen.ts";
import type { Inbound } from "./messages.ts";
import type { keptOf } from "./group-capture.ts";

export function botResources(app: App, client: any, { cfg, groupName, groupSpace, botOpenId, extra, kept }: {
  cfg: { defaultSpace: string };
  groupName: (chatId: string) => string;
  groupSpace: (chatId: string) => string | Promise<string>;
  botOpenId: string | null;
  extra: { id: string } | null;
  /** What is kept of a group's message (group-capture.ts). */
  kept: (m: Inbound) => Awaited<ReturnType<typeof keptOf>> | Promise<Awaited<ReturnType<typeof keptOf>>>;
}) {
  /**
   * Images and files sent to the bot (or in its groups) become sources; the ingest role reads them. In a
   * group whose message is only stored they are kept for whoever asks about them; one that needs converting stays
   * the original file, since converting it ends in 整理.
   * `inline`: an image inside a rich-text message, saved under the address `lark_message_file` gives it
   * (lark-message-files.ts), so reading it later finds this one.
   */
  const saveResource = async (msg: { message_id: string; message_type: string; content: string }, m: Inbound, inline?: string) => {
    const c = inline ? {} : (JSON.parse(msg.content || "{}") as { image_key?: string; file_key?: string; file_name?: string });
    const key = inline ?? c.file_key ?? c.image_key;
    if (!key || await larkMaterialRecalled(app, m.chatId, m.messageId)) return;
    const { store, ingest, capture, storing } = m.chatType === "group" ? await kept(m) : { store: true, ingest: true };
    if (!store) return;
    if (m.chatType === "group" && await one(app.db, "select 1 from lark_messages m,json_each(m.resources) r where m.chat_id=? and m.message_id=? and r.key=?", m.chatId, m.messageId, key)) return;
    const dir = await mkdtemp(join(tmpdir(), "omem-lark-"));
    try {
      const type = inline ? "image" : msg.message_type;
      const name = inline ?? c.file_name ?? `${msg.message_id}.${type === "media" ? "mp4" : type === "audio" ? "ogg" : type === "image" ? "png" : "bin"}`;
      const file = join(dir, name.replace(/[\\/]/g, "_") + (inline ? ".png" : ""));
      const res = await client.im.messageResource.get({ path: { message_id: msg.message_id, file_key: key }, params: { type: type === "image" ? "image" : "file" } });
      await res.writeFile(file);
      if (await larkMaterialRecalled(app, m.chatId, m.messageId)) return;
      const place = await capture?.place() ?? { spaceId: m.chatType === "group" ? await groupSpace(m.chatId) : cfg.defaultSpace }, { spaceId } = place;
      const stored = await keepOriginal(app, file);
      const converts = m.chatType === "group" && needsDocumentConversion(file), deferred = converts && ingest;
      let left = false, waits = false;
      const r = converts ? null : await importCapturedFile(app, spaceId, file, inline ? `lark:${m.chatId}/${msg.message_id}/${key}/${key}` : `lark:${m.chatId}/${name}`).catch((e) => {
        // Left out by a plugin, or one has to look at it first and does not answer: then it is read as a file that takes converting is.
        if (e instanceof LeftOut) return left = true, null;
        if (e instanceof MaterialHeld && m.chatType === "group") return waits = true, null;
        throw e;
      });
      if (left) return await materialIntake().dropFile(app, stored);
      if (await larkMaterialRecalled(app, m.chatId, m.messageId)) return;
      if (m.chatType === "group") {
        await persistChatMessages(app, { chatId: m.chatId, ...place, name: groupName(m.chatId), chat: await groupForm(app, m.chatId), messages: [{ message_id: m.messageId, chat_id: m.chatId, msg_type: m.type ?? "file", content: m.text, raw_content: m.raw, create_time: m.createTime, thread_id: m.topicId, parent_id: m.parentId, root_id: m.rootId, sender: { id: m.senderId, name: m.senderName, sender_type: m.fromApp ? "app" : "user" }, ...(m.screened?.covered ? { covered: true as const } : {}) }], resources: new Map([[m.messageId, { [key]: { type, sourceId: r?.id, ...(r?.covered ? {} : { file: stored }), name, ...(deferred || waits ? { parse: { status: "pending" as const } } : {}) } }]]), ...storing });
      }
      if (ingest && r && r.status !== "unchanged") await scheduleIngest(app, spaceId, [r.id], `飞书${m.chatType === "group" ? "群" : "私聊"}附件`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  /**
   * The bot's ids for the people in a message (sender and mentions carry open_id, and user_id when the
   * app may read it), so it can @ them later; the email is looked up once per new person.
   */
  const learnPeopleFromEvent = async (data: any) => {
    const { learnBotPerson, rememberPerson } = await import("../identity/lark-people.ts");
    const people: { id?: { open_id?: string; user_id?: string }; name?: string }[] = [
      ...(isApp({ sender: data.sender }) ? [] : [{ id: data.sender?.sender_id }]),
      ...((data.message?.mentions ?? []) as { id?: { open_id?: string; user_id?: string }; name?: string }[]),
    ];
    for (const p of people) {
      const openId = p.id?.open_id;
      if (!openId?.startsWith("ou_") || openId === botOpenId) continue;
      // lark_people keeps the main bot's open_ids; the other bots add what is the same in every app.
      if (extra) {
        if (p.id?.user_id) await rememberPerson(app, { userId: p.id.user_id, name: p.name ?? "" });
        continue;
      }
      await rememberPerson(app, { botOpenId: openId, userId: p.id?.user_id || null, name: p.name ?? "" });
      await learnBotPerson(app, client, openId);
    }
  };

  /** The images of a reply a module claimed (one under a prototype version's message), fetched when it asks. */
  const replyImages = async (msg: { message_id: string; message_type: string; content: string }) => {
    const keys = msg.message_type === "image" ? [String((JSON.parse(msg.content || "{}") as { image_key?: string }).image_key ?? "")] : msg.message_type === "post" ? [...resourceKeys(msg.content).required] : [];
    const images: { data: Uint8Array; name: string }[] = [];
    for (const key of keys.filter((k) => k.startsWith("img_")).slice(0, 6)) {
      const dir = await mkdtemp(join(tmpdir(), "omem-lark-"));
      try {
        const file = join(dir, `${key}.png`);
        const res = await client.im.messageResource.get({ path: { message_id: msg.message_id, file_key: key }, params: { type: "image" } });
        await res.writeFile(file);
        images.push({ data: await readFile(file), name: `${key}.png` });
      } catch (e) {
        console.warn(`[omem] 回复里的飞书图片没取到：${(e as Error).message}`);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    return images;
  };

  return { saveResource, learnPeopleFromEvent, replyImages };
}
