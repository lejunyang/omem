import { seqEach, seqFilter, seqMap } from "../../../../core/seq.ts";
import { ERASED, heldMessage } from "../../../../kernel/base/message-origins.ts";
import { blockedRefs, materialBlock } from "../../../../kernel/identity/capture/blocks.ts";
import { type Covered, coveredAs, coveredLines, lineIn, saidIn, saidInFull } from "./covered.ts";
import { currentLarkMaterials, larkResourceRecalled, larkMaterialRecalled } from "./recall-material.ts";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { noteCapturedMessages } from "../../../../loops/situations/watch.ts";
import { basename, extname, join } from "node:path";
import type { App } from "../../../../core/app.ts";
import { all, one, run, tx, dbTurn } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import { hasStoredFile } from "../../../../kernel/db/stored-files.ts";
import { existingChatSpace } from "../../../../kernel/identity/capture-space.ts";
import { hostAccount, personalSpaceOwner } from "../../../../kernel/identity/space-jobs.ts";
import { LeftOut, type CaptureScope } from "../../../../kernel/identity/capture/rules.ts";
import { MaterialHeld } from "../../../../kernel/identity/capture/screen.ts";
import { labelsOf, UNJUDGED } from "../../../../kernel/identity/capture/labels.ts";
import { materialIntake } from "../../../../kernel/identity/capture/arriving.ts";
import { importCapturedFile, keepOriginal, needsDocumentConversion } from "../../../../context/sources/import.ts";
import { resourceKeys } from "../docs/lark-resource-keys.ts";
import { queueResourceParsing } from "../docs/lark-resource-parse.ts";
import { appendedRange, findSourceByUri, sourceText, upsertSource, WrittenElsewhere, type UpsertResult } from "../../../../context/sources/store.ts";
import { larkActing, larkCli } from "../lark-cli.ts";
import { rollChatSource, rollDue } from "./lark-chat-roll.ts";
import { noteDocLinks } from "../../../../context/sources/links/doc-links.ts";
import { cliIdsIn, learnCliPeople, peopleByCliIds } from "../identity/lark-people.ts";
import { MENTION_WITH_ID, withoutOpenIds } from "../identity/open-id.ts";
export { MENTION_WITH_ID, withoutOpenIds };
export { fillResources, fillResourcesInBackground, fillResourcesStatus, missingResources } from "./fill-resources.ts";

/**
 * Feishu messages as structured rows (`lark_messages`) next to the chat source text.
 *
 * The chat source stays one line per message — that is what search, citations
 * (`src:<id>#L12`) and agents read. The rows keep what a line cannot: the raw
 * rendered content with its line breaks, which message it replies to, the
 * images and files it carries, reactions, and who sent it. The web renders a
 * chat from them, and the line format gains a short quote of the replied-to
 * message so agents see the context too.
 */
export type LarkResource = { message_id?: string; key: string; type?: string; local_path?: string; size_bytes?: number; error?: boolean };
export type LarkMessage = {
  message_id: string;
  chat_id?: string;
  chat_name?: string;
  msg_type: string;
  content: unknown;
  raw_content?: string;
  create_time: string;
  sender?: { id?: string; id_type?: string; sender_type?: string; name?: string };
  deleted?: boolean;
  thread_id?: string;
  /** lark-cli's quoted-reply target (a message id); the raw API calls it `parent_id`. */
  reply_to?: string;
  parent_id?: string;
  upper_message_id?: string;
  root_id?: string;
  mentions?: { id?: string | { open_id?: string }; name?: string }[];
  thread_replies?: LarkMessage[];
  resources?: LarkResource[];
  reactions?: unknown;
  thread_has_more?: boolean;
  /** Set on replies that came nested under their thread host. */
  nested?: boolean;
  /** Set on a thread host whose replies all came nested with it. */
  expanded?: boolean;
  /** Not what came: a plugin, or the look for passwords and keys, covered or rewrote it on the way in (personal/screen.ts). */
  covered?: true;
  /** What was put on it then, for rules to go by. */
  labels?: string[];
  /** lark-cli: the message's place in its chat; `applink …/chat/open?openChatId=…&position=` opens the chat there. */
  message_position?: string | number;
};

export const timeMs = (t: string) => (/^\d+$/.test(t) ? Number(t) : Date.parse(t));
export const fmtTime = (t: string | number) => {
  const ms = typeof t === "number" ? t : timeMs(t);
  return Number.isNaN(ms) ? String(t) : new Date(ms).toISOString().slice(0, 16).replace("T", " ");
};

/** 飞书读消息的接口读不出新版卡片，正文一律换成这句话；群里看到的是正常的卡片。 */
const NEW_CARD = /请升级至最新版本客户端/;

/** lark-cli renders content as readable text (Markdown with a few tags); older JSON bodies are still handled. */
export function messageText(m: Pick<LarkMessage, "content" | "msg_type">): string {
  const c = m.content;
  if (typeof c === "string") {
    if (!/^\s*\{/.test(c)) return c;
    try {
      const parsed = JSON.parse(c);
      // 写成人话：原样的 JSON 会让读记录的 Agent 以为是自己发坏了，再发一遍。
      if (Array.isArray(parsed?.elements) && NEW_CARD.test(c)) return `[卡片]${parsed.title ? ` ${parsed.title}` : ""}（接口读不出新版卡片的正文，群里显示正常）`;
      if (typeof parsed?.text === "string") return parsed.text;
      if (parsed?.file_name) return `[文件] ${parsed.file_name}`;
      if (parsed?.image_key) return `![Image](${parsed.image_key})`;
      if (parsed?.title || parsed?.content)
        return [parsed.title, ...(Array.isArray(parsed.content) ? parsed.content : []).map((line: { text?: string; href?: string }[]) => (Array.isArray(line) ? line.map((n) => n.text ?? n.href ?? "").join("") : "")).filter(Boolean)]
          .filter(Boolean)
          .join("\n");
    } catch {}
    return c;
  }
  if (c && typeof c === "object") {
    const o = c as Record<string, unknown>;
    if (typeof o.text === "string") return o.text;
    return JSON.stringify(c);
  }
  return `[${m.msg_type}]`;
}

/** Replies auto-expanded under their thread host become messages of their own, once each. */
export function flattenReplies(messages: LarkMessage[]): LarkMessage[] {
  const out = new Map<string, LarkMessage>();
  for (const m of messages) {
    const { thread_replies, ...host } = m;
    if (!out.has(host.message_id)) out.set(host.message_id, { ...host, expanded: Array.isArray(thread_replies) && !m.thread_has_more });
    for (const r of thread_replies ?? []) if (!out.has(r.message_id)) out.set(r.message_id, { ...r, thread_id: r.thread_id ?? m.thread_id, nested: true });
  }
  return [...out.values()];
}

// Receive events say "bot"; message-read APIs say "app".
export const isApp = (m: Pick<LarkMessage, "sender">) => m.sender?.sender_type === "app" || m.sender?.sender_type === "bot" || m.sender?.id_type === "app_id" || /^cli_/.test(m.sender?.id ?? "");
export const mentionIds = (m: LarkMessage) => (m.mentions ?? []).map((x) => (typeof x.id === "string" ? x.id : (x.id?.open_id ?? ""))).filter(Boolean);
export const parentOf = (m: LarkMessage) => {
  const p = m.reply_to || m.parent_id || m.upper_message_id || "";
  // In a topic every reply's parent is the root; that is the thread, not a quote.
  return p && p !== m.root_id ? p : p && !m.thread_id ? p : "";
};
function senderKind(m: LarkMessage, owner?: string) {
  if (m.msg_type === "system") return "system";
  if (owner && m.sender?.id === owner) return "owner";
  return isApp(m) ? "app" : "user";
}
const oneLine = (s: string) => s.replace(/\r?\n/g, " ⏎ ");
const plain = (s: string) =>
  s
    .replace(/<at [^>]*>([^<]*)<\/at>/g, "@$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "[图片]")
    .replace(/<card title="([^"]*)">/g, "[卡片] $1 ")
    .replace(/<\/?[a-z_]+[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();

type Quoted = { sender: string; text: string };

/** One line of the chat source: time, topic, sender, quote, text, resources, message id. */
export function formatLine(m: LarkMessage, opts: { owner?: string; quoted?: Quoted | null; resources?: Record<string, ResourceRef> }) {
  const who = `${m.sender?.name ?? m.sender?.id ?? (m.msg_type === "system" ? "系统" : "?")}${opts.owner && m.sender?.id === opts.owner ? "（本人）" : isApp(m) ? "（机器人）" : ""}`;
  const quote = opts.quoted ? ` ↩ 回复 ${opts.quoted.sender}「${plain(withoutOpenIds(opts.quoted.text)).slice(0, 40)}」` : "";
  const files = Object.values(opts.resources ?? {})
    .filter((r) => r.sourceId)
    .map((r) => ` → src:${r.sourceId}`)
    .join("");
  return `[${fmtTime(m.create_time)}${m.thread_id ? ` · 话题 ${m.thread_id}` : ""}] ${who}${quote}: ${oneLine(withoutOpenIds(messageText(m)))}${files} (${m.message_id})`;
}

// ---- resources -------------------------------------------------------------------

export type ResourceRef = { type: string; sourceId?: string; file?: string; name?: string; optional?: boolean;
  parse?: { status: "pending" | "done" | "failed"; runId?: string; error?: string } };

const MAGIC: [string, number[]][] = [
  [".png", [0x89, 0x50, 0x4e, 0x47]],
  [".jpg", [0xff, 0xd8, 0xff]],
  [".gif", [0x47, 0x49, 0x46, 0x38]],
  [".webp", [0x52, 0x49, 0x46, 0x46]],
  [".pdf", [0x25, 0x50, 0x44, 0x46]],
];
/** Downloaded resources often have no extension; give images and PDFs one so they import. */
export function withExtension(path: string) {
  if (extname(path)) return path;
  const head = readFileSync(path).subarray(0, 8);
  const ext = MAGIC.find(([, sig]) => sig.every((b, i) => head[i] === b))?.[0];
  if (!ext) return path;
  renameSync(path, path + ext);
  return path + ext;
}

/**
 * Downloaded resources (lark-cli `--download-resources`, files under `cwd`): kept as originals.
 * When the batch will be understood by the ingest role they also become sources, so the agent
 * can look at them; otherwise they are only files the chat view shows. `archive`: whether they may be filed elsewhere.
 */
export async function keepResources(app: App, spaceId: string, chatId: string, messages: LarkMessage[], cwd: string, asSources: boolean, strict = false, archive = true) {
  const byMessage = new Map<string, Record<string, ResourceRef>>();
  for (const m of await currentLarkMaterials(app, chatId, messages)) {
    const keys = resourceKeys(messageText(m), m.raw_content, m.msg_type);
    const saved = await one<{ resources: string }>(app.db, "select resources from lark_messages where message_id=?", m.message_id);
    const refs = json<Record<string, ResourceRef>>(saved?.resources, {});
    byMessage.set(m.message_id, refs);
    for (const r of m.resources ?? []) {
      if (await larkMaterialRecalled(app, chatId, m.message_id)) break;
      const optional = keys.optional.has(r.key);
      if (optional) refs[r.key] = { ...refs[r.key], type: r.type ?? "image", optional: true };
      if (r.error && refs[r.key]?.file && await hasStoredFile(app, refs[r.key].file!)) continue;
      if (optional && (r.error || !r.local_path)) continue;
      if (r.error || !r.local_path || !r.key) { if (strict) throw new Error(`附件下载未完成（${m.message_id}）`); continue; }
      const path = existsSync(r.local_path) ? r.local_path : join(cwd, r.local_path);
      if (!existsSync(path)) { if (strict && !optional) throw new Error(`附件文件缺失（${m.message_id}）`); continue; }
      try {
        const file = withExtension(path);
        const name = new RegExp(`<(?:file|video|audio) key="${r.key.replace(/[^\w-]/g, "")}"[^>]*?name="([^"]*)"`).exec(messageText(m))?.[1];
        const stored = await keepOriginal(app, file);
        const ref: ResourceRef = { ...(refs[r.key]?.file === stored ? refs[r.key] : {}), type: r.type ?? "file", name, file: stored, optional };
        refs[r.key] = ref;
        if (asSources && !optional && !ref.sourceId && needsDocumentConversion(file)) {
          ref.parse ??= { status: "pending" };
        } else if (asSources && !optional && !ref.sourceId) {
          const imported = await importCapturedFile(app, spaceId, file, `lark:${chatId}/${name ?? basename(file)}`, archive);
          if (imported) ref.sourceId = imported.id;
          // Covered on the way in: the file as it was sent is not kept either.
          if (imported?.covered) delete ref.file;
        }
      } catch (e) {
        if (e instanceof LeftOut) {
          const file = refs[r.key]?.file;
          delete refs[r.key];
          if (file) await materialIntake().dropFile(app, file);
          continue;
        }
        // A plugin has to look at it first and does not answer: read again later, as a file that takes converting is.
        if (e instanceof MaterialHeld) { refs[r.key].parse ??= { status: "pending" }; continue; }
        if (strict && !optional) throw e;
        console.warn(`[omem] 保存飞书附件失败（${m.message_id}/${r.key}）：${(e as Error).message}`);
      }
    }
    if (await larkMaterialRecalled(app, chatId, m.message_id)) { byMessage.delete(m.message_id); continue; }
    if (asSources) for (const [key, ref] of Object.entries(refs)) {
      if (!ref.optional && !keys.optional.has(key) && ref.file && !ref.sourceId && needsDocumentConversion(ref.file) && await hasStoredFile(app, ref.file))
        ref.parse ??= { status: "pending" };
    }
    if (strict) for (const key of keys.required) if (!refs[key]?.file || !await hasStoredFile(app, refs[key].file!))
      throw new Error(`附件下载未完成（${m.message_id}/${key}）`);
  }
  return byMessage;
}

// ---- storage ------------------------------------------------------------------------

/**
 * Lines a chat source already has for these messages: id → line number. The bot appends group
 * messages as they arrive and the owner's capture reads the same chat later, so each side skips what
 * the other wrote. Both write at the end, so only the tail is searched.
 */
export async function linesWritten(app: App, spaceId: string, uri: string, ids: string[]) {
  const out = new Map<string, number>();
  const src = ids.length ? await findSourceByUri(app, spaceId, uri) : undefined;
  if (!src || src.deletedAt) return out;
  const text = await sourceText(app, src.id);
  const from = Math.max(0, text.length - 200_000);
  for (const id of ids) {
    const at = text.indexOf(`(${id})`, from);
    if (at >= 0) out.set(id, text.slice(0, at).split("\n").length);
  }
  return out;
}

type Row = {
  message_id: string;
  chat_id: string;
  thread_id: string | null;
  parent_id: string | null;
  sender_id: string | null;
  sender_name: string;
  sender_kind: string;
  msg_type: string;
  content: string;
  create_ms: number;
  source_id: string | null;
  line: number | null;
  archive: string | null;
  resources: string;
  reactions: string;
  mentions: string;
};

export async function storeMessages(
  app: App,
  chatId: string,
  messages: LarkMessage[],
  opts: { owner?: string; sourceId?: string | null; firstLine?: number; lines?: Map<string, number>; archive?: string | null; resources?: Map<string, Record<string, ResourceRef>> },
) {
  messages = await currentLarkMaterials(app, chatId, messages);
  if (!messages.length) return;
  await tx(app.db, async () => {
    // The row is everyone's: it says what came as long as some copy still does.
    const others = new Set((await seqFilter(messages, async (m) => m.covered && await saidInFull(app, m.message_id, opts.sourceId))).map((m) => m.message_id));
    await seqEach(messages, (m, i) =>
      run(
        app.db,
        `insert into lark_messages(message_id,chat_id,thread_id,parent_id,sender_id,sender_name,sender_kind,msg_type,content,create_ms,source_id,line,archive,resources,reactions,mentions,raw_content,position)
         values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         on conflict(message_id) do update set thread_id = coalesce(excluded.thread_id, lark_messages.thread_id), parent_id = coalesce(excluded.parent_id, lark_messages.parent_id),
           content = case when ? = 1 then lark_messages.content else excluded.content end,
           sender_name = case when excluded.sender_name != '' then excluded.sender_name else lark_messages.sender_name end,
           sender_kind = case when excluded.sender_kind != 'user' then excluded.sender_kind else lark_messages.sender_kind end,
           source_id = coalesce(excluded.source_id, lark_messages.source_id), line = coalesce(excluded.line, lark_messages.line),
           archive = coalesce(excluded.archive, lark_messages.archive), resources = json_patch(lark_messages.resources, excluded.resources),
           reactions = excluded.reactions, mentions = case when excluded.mentions != '[]' then excluded.mentions else lark_messages.mentions end, raw_content = case when ? = 1 then excluded.raw_content else coalesce(excluded.raw_content, lark_messages.raw_content) end,
           position = coalesce(excluded.position, lark_messages.position)`,
        m.message_id,
        m.chat_id ?? chatId,
        m.thread_id ?? null,
        parentOf(m) || null,
        m.sender?.id ?? null,
        m.sender?.name ?? "",
        senderKind(m, opts.owner),
        m.msg_type,
        messageText(m),
        timeMs(m.create_time),
        opts.sourceId ?? null,
        opts.lines?.get(m.message_id) ?? (opts.firstLine !== undefined ? opts.firstLine + i : null),
        opts.archive ?? null,
        JSON.stringify(opts.resources?.get(m.message_id) ?? {}),
        JSON.stringify(Array.isArray(m.reactions) ? m.reactions : ((m.reactions as { counts?: unknown })?.counts ?? [])),
        JSON.stringify((m.mentions ?? []).map((x) => ({ id: typeof x.id === "string" ? x.id : (x.id?.open_id ?? ""), name: x.name ?? "" })).filter((x) => x.id)),
        m.raw_content ?? (typeof m.content === "object" ? JSON.stringify(m.content) : typeof m.content === "string" && /^\s*[{[]/.test(m.content) ? m.content : null),
        positionOf(m),
        Number(others.has(m.message_id)), Number(!!m.covered && !others.has(m.message_id)),
      ));
    // Which documents each message links (src/context/sources/links/doc-links.ts).
    for (const m of messages) await noteDocLinks(app, m.message_id, m.chat_id ?? chatId, messageText(m));
    // Its line in this chat source; the same message can be a line of several (each person's copy of a shared chat).
    if (opts.sourceId)
      await seqEach(messages, async (m, i) => {
        const line = opts.lines?.get(m.message_id) ?? (opts.firstLine !== undefined ? opts.firstLine + i : null);
        if (line !== null) await run(app.db, "insert into lark_message_lines(source_id,message_id,line,redactions) values(?,?,?,?) on conflict(source_id,message_id) do update set line = excluded.line, redactions = excluded.redactions",
          opts.sourceId!, m.message_id, line, m.covered ? await coveredAs(app, messageText(m)) : null);
      });
  });
  // A round of 持续跟进 watching a name these messages mention gets them (situations/watch.ts; nothing is read while none watches).
  await noteCapturedMessages(app, () => messages.map((m) => ({ id: m.message_id, text: messageText(m) })));
}

/** The message's place in its chat, when lark-cli gave one. */
export function positionOf(m: Pick<LarkMessage, "message_position">): number | null {
  const n = Number(m.message_position);
  return m.message_position !== undefined && m.message_position !== "" && Number.isInteger(n) && n >= 0 ? n : null;
}

/** Names and emails of the people in these messages (senders and @-mentions), for display and for the bot to @ them. */
export async function learnPeople(app: App, messages: LarkMessage[]) {
  const ids = messages.flatMap((m) => cliIdsIn(messageText(m), [isApp(m) ? undefined : m.sender?.id, ...mentionIds(m)]));
  await learnCliPeople(app, ids).catch((e) => console.warn(`[omem] 记录飞书联系人失败：${(e as Error).message}`));
}

/** Quoted (replied-to) messages: from what is stored, else fetched once and stored as context. */
export async function quotedMessages(app: App, chatId: string, messages: LarkMessage[], owner?: string, keeps: (m: LarkMessage) => boolean | Promise<boolean> = () => true, screen: (messages: LarkMessage[]) => Promise<LarkMessage[]> = async (m) => m): Promise<Map<string, Quoted>> {
  const out = new Map<string, Quoted>();
  const inBatch = new Map((await currentLarkMaterials(app, chatId, messages)).map((m) => [m.message_id, m]));
  const missing: string[] = [];
  for (const m of messages) {
    const p = parentOf(m);
    if (!p || out.has(p)) continue;
    const local = inBatch.get(p);
    if (local) {
      out.set(p, { sender: local.sender?.name ?? "?", text: messageText(local) });
      continue;
    }
    const row = await one<{ sender_name: string; content: string }>(app.db, "select sender_name, content from lark_messages where chat_id=? and message_id=?", chatId, p);
    if (row) out.set(p, { sender: row.sender_name || "?", text: row.content });
    else missing.push(p);
  }
  for (let i = 0; i < missing.length; i += 50) {
    try {
      const v = await larkCli(["im", "+messages-mget", "--message-ids", missing.slice(i, i + 50).join(","), "--no-reactions", "--as", "user", "--format", "json"]);
      const got = await screen(await currentLarkMaterials(app, chatId, await seqFilter(flattenReplies((v.data?.messages ?? []) as LarkMessage[]), async (m) => missing.includes(m.message_id) && await keeps(m))));
      await storeMessages(app, chatId, got, { owner });
      for (const m of got) out.set(m.message_id, { sender: m.sender?.name ?? "?", text: messageText(m) });
    } catch (e) {
      console.warn(`[omem] 读取被引用的飞书消息失败：${(e as Error).message}`);
    }
  }
  return out;
}

// ---- history archives ----------------------------------------------------------------

export const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

// ---- reading back (web) --------------------------------------------------------------

export type ChatMessageView = {
  id: string;
  line: number | null;
  time: string;
  threadId: string | null;
  parentId: string | null;
  sender: string;
  senderKind: string;
  msgType: string;
  content: string;
  resources: Record<string, ResourceRef & { url?: string }>;
  reactions: unknown[];
  /** People @-mentioned: name and email (ids stay on the server). */
  mentions: { name: string; email: string | null }[];
};

// The message and original file are shared. The parsed source, task and its
// diagnostics belong to the space that requested conversion.
export function localResources(app: App, spaceId: string) {
  const visible = new Map<string, boolean>();
  return async (refs: Record<string, ResourceRef>) => {
    const result: Record<string, ResourceRef> = {};
    for (const [key, ref] of Object.entries(refs)) {
      const id = ref.sourceId ?? ref.parse?.runId;
      if (id && !visible.has(id)) visible.set(id, !!(ref.sourceId
        ? await one(app.db, "select 1 from sources where id=? and space_id=? and deleted_at is null", id, spaceId)
        : await one(app.db, "select 1 from runs where id=? and space_id=?", id, spaceId)));
      if (id && !visible.get(id)) {
        const { sourceId, parse, ...original } = ref;
        result[key] = original;
      } else result[key] = ref;
    }
    return result;
  };
}

const toView = async (r: Row, local: ReturnType<typeof localResources>): Promise<ChatMessageView> => ({
  id: r.message_id,
  line: r.line,
  time: new Date(r.create_ms).toISOString(),
  threadId: r.thread_id,
  parentId: r.parent_id,
  sender: r.sender_name,
  senderKind: r.sender_kind,
  msgType: r.msg_type,
  content: r.content,
  resources: Object.fromEntries(Object.entries(await local(json(r.resources, {}))).map(([k, v]) => [k, { ...v, url: v.file ? `/api/files/${v.file}` : undefined }])),
  reactions: json(r.reactions, []),
  mentions: [],
});

/** Structured messages of a chat source (empty for sources captured before rows were kept) and the messages they quote. */
/** The messages kept for a chat source; `from` / `to` limit them to the lines on screen. */
export async function sourceMessages(app: App, sourceId: string, from = 1, to = Number.MAX_SAFE_INTEGER) {
  const source = await one<{ space_id: string; deleted_at: string | null }>(app.db, "select space_id, deleted_at from sources where id=?", sourceId);
  // A removed chat keeps only its tombstone: the rows behind it are not read through it either.
  if (source?.deleted_at) return { messages: [], quoted: {} };
  const space = source?.space_id;
  const local = localResources(app, space ?? "");
  const rows = await all<Row>(
    app.db,
    `select m.*, coalesce(l.line, case when m.source_id = ? then m.line end) line from lark_messages m left join lark_message_lines l on l.message_id = m.message_id and l.source_id = ?
     where (l.source_id is not null or m.source_id = ?) and (coalesce(l.line, case when m.source_id = ? then m.line end) is null or coalesce(l.line, case when m.source_id = ? then m.line end) between ? and ?)
     order by m.create_ms, m.line`,
    sourceId, sourceId, sourceId, sourceId, sourceId, from, to,
  );
  // As this copy has them. One with something covered in it does not show what is quoted from outside it either.
  const covered = await coveredLines(app, sourceId), asHere = (r: Row, c: Covered | null | undefined) => (c ? { ...r, content: c.text ?? r.content, resources: "{}" } : r);
  if (covered.size) rows.forEach((r, i) => { rows[i] = asHere(r, covered.get(r.message_id)); });
  const parents = new Set(rows.map((r) => r.parent_id).filter((p): p is string => !!p));
  const have = new Set(rows.map((r) => r.message_id));
  const quoted: Record<string, ChatMessageView & { sourceId: string | null }> = {};
  // Deleted from this space on purpose: another person's copy may still have the row (identity/capture/blocks.ts).
  const gone = await blockedRefs(app, { spaceId: space ?? "" }, [...parents]);
  for (const p of parents) {
    if (have.has(p)) continue;
    const here = covered.size ? await lineIn(app, space!, p) : null;
    const r = gone.has(p) || here === undefined ? undefined : await one<Row>(app.db, `select * from lark_messages where message_id = ? and ${heldMessage("lark_messages")}`, p);
    if (r) quoted[p] = { ...await toView(asHere(r, here), local), sourceId: r.source_id };
  }
  const views = await seqMap(rows, r => toView(r, local));
  // Mentions: the stored list (text messages) and `@名字(ou_…)` inside cards, resolved to name + email.
  const idsOf = (r: Row) => cliIdsIn(r.content, json<{ id: string }[]>(r.mentions, []).map((x) => x.id));
  const people = await peopleByCliIds(app, [...new Set(rows.flatMap(idsOf))]);
  rows.forEach((r, i) => {
    const seen = new Map<string, { name: string; email: string | null }>();
    // The name as written in the message, so the page can find it there.
    for (const x of json<{ id: string; name: string }[]>(r.mentions, [])) seen.set(x.id, { name: x.name || people.get(x.id)?.name || "", email: people.get(x.id)?.email ?? null });
    for (const m of r.content.matchAll(MENTION_WITH_ID)) seen.set(m[2], { name: m[1], email: people.get(m[2])?.email ?? null });
    views[i].mentions = [...seen.values()];
    views[i].content = withoutOpenIds(views[i].content);
  });
  for (const q of Object.values(quoted)) q.content = withoutOpenIds(q.content);
  return { messages: views, quoted };
}

// ---- resources on demand ---------------------------------------------------------------

/**
 * One image or file of a message, downloaded when the web first shows it. Lines captured before
 * resources were downloaded (or before rows were kept) carry only the key; the owner's lark-cli
 * reads it, the bot is the fallback for chats it is in. The stored file is remembered on the
 * message row, or in kv when there is no row.
 */
const pendingResources = new Map<string, Promise<string | null>>();
/** Keys that could not be read recently: a broken image is not fetched again on every render. */
const failedResources = new Map<string, number>();
export async function messageResourceFile(app: App, messageId: string, key: string): Promise<string | null> {
  if (await larkResourceRecalled(app, messageId)) return Promise.resolve(null);
  const cacheKey = `${app.home}:${larkActing()?.userId ?? "owner"}/${messageId}/${key}`;
  const known = await knownResourceFile(app, messageId, key);
  if (known) return Promise.resolve(known);
  if ((failedResources.get(cacheKey) ?? 0) > Date.now() - 10 * 60_000) return Promise.resolve(null);
  let p = pendingResources.get(cacheKey);
  if (!p) {
    p = dbTurn(() => downloadResource(app, messageId, key))
      .then((f) => (f ? f : (failedResources.set(cacheKey, Date.now()), null)))
      .finally(() => pendingResources.delete(cacheKey));
    pendingResources.set(cacheKey, p);
  }
  return p;
}

export async function knownResourceFile(app: App, messageId: string, key: string): Promise<string | null> {
  const row = await one<{ resources: string }>(app.db, "select resources from lark_messages where message_id = ?", messageId);
  const fromRow = row ? json<Record<string, ResourceRef>>(row.resources, {})[key]?.file : undefined;
  if (fromRow && await hasStoredFile(app, fromRow)) return fromRow;
  const kv = (await one<{ value: string }>(app.db, "select value from kv where key = ?", `lark_res:${messageId}/${key}`))?.value;
  return kv && await hasStoredFile(app, kv) ? kv : null;
}

async function downloadResource(app: App, messageId: string, key: string): Promise<string | null> {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "omem-res-"));
  try {
    let file: string | null = null;
    try {
      const v = await larkCli(["im", "+messages-mget", "--message-ids", messageId, "--download-resources", "--as", "user", "--format", "json"], 120_000, dir);
      const res = ((v.data?.messages ?? v.data?.items ?? []) as LarkMessage[]).flatMap((m) => m.resources ?? []).find((r) => r.key === key && !r.error && r.local_path);
      if (res?.local_path) {
        const path = existsSync(res.local_path) ? res.local_path : join(dir, res.local_path);
        if (existsSync(path)) file = await keepOriginal(app, withExtension(path));
      }
    } catch (error) {
      if (larkActing()?.ruleId) throw error;
    }
    if (await larkResourceRecalled(app, messageId)) return null;
    if (!file && !larkActing()?.ruleId) {
      // The bot reads resources of messages in chats it is a member of.
      const { larkClient } = await import("./lark-send.ts");
      try {
        const res = await larkClient().im.messageResource.get({ path: { message_id: messageId, file_key: key }, params: { type: key.startsWith("img_") ? "image" : "file" } });
        const target = join(dir, key.replace(/[^\w-]/g, "_"));
        await res.writeFile(target);
        file = await keepOriginal(app, withExtension(target));
      } catch {}
    }
    if (await larkResourceRecalled(app, messageId)) return null;
    if (!file) {
      console.warn(`[omem] 读取飞书消息资源失败：${messageId}/${key}`);
      return null;
    }
    const row = await one<{ resources: string }>(app.db, "select resources from lark_messages where message_id = ?", messageId);
    if (row) {
      const refs = json<Record<string, ResourceRef>>(row.resources, {});
      refs[key] = { ...(refs[key] ?? { type: key.startsWith("img_") ? "image" : "file" }), file };
      await run(app.db, "update lark_messages set resources = ? where message_id = ?", JSON.stringify(refs), messageId);
    } else await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", `lark_res:${messageId}/${key}`, file);
    return file;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * `owner`: the installation owner's id, kept on the shared message row. `self`: whom this copy is read for, marked “（本人）” in its text (the owner by default; "" marks nobody).
 * `chat`: its mode and kind as the listing said; left out, as capture recorded them before.
 * `scope`, `keeps`: what the person it is captured for said (personal/chats.ts chatCapture `said`, `keeps`): who this copy is for (null:
 * nothing; left out: as it is), and which messages it does without, so that a quote does not bring one back.
 */
type PersistInput = { chatId: string; spaceId: string; name: string; chat?: ChatForm; messages: LarkMessage[]; owner?: string; self?: string; resources?: Map<string, Record<string, ResourceRef>>; archive?: string; userId?: string; scope?: CaptureScope | null;
  keeps?: (m: LarkMessage) => boolean | Promise<boolean>;
  /** What a plugin came to on the way in (personal/screen.ts): labels, that `scope` is its word, and what quoted messages say. */
  labels?: string[]; scopeBy?: "plugin" | "unjudged"; quotes?: ReadonlyMap<string, string>;
  /** Messages deleted from this space on purpose, among the batch and what it replies to: not stored, nor quoted. */ gone?: ReadonlySet<string> };
/** Feishu's chat mode (p2p, group, topic) and what omem takes the chat for (a bot's one-to-one is `bot`). */
export type ChatForm = { mode: string; kind: string };
const recordedForm = (app: App, chatId: string) => one<ChatForm>(app.db, "select chat_mode mode, kind from lark_cursors where chat_id = ? and chat_mode != ''", chatId);
/** A chat known to be a group by how it was reached (the bot's group events, the search of @s): a topic group where capture listed it as one. */
export const groupForm = async (app: App, chatId: string): Promise<ChatForm> => await recordedForm(app, chatId) ?? { mode: "group", kind: "group" };
/** What is read of a chat source to place messages in it: never its text, which a busy chat has megabytes of. */
type ChatSourceRow = { id: string; space_id: string; uri: string; title: string; meta: string };
type PersistResult = { id: string | undefined; spaceId: string; status: UpsertResult["status"]; written: string[] };
const monthOfTime = (t: string) => { const ms = timeMs(t); return Number.isFinite(ms) ? monthOf(ms) : ""; };

/** Where each line of a chat text starts (an empty text has no lines). */
function lineStarts(text: string): number[] {
  if (!text) return [];
  const out = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) out.push(i + 1);
  return out;
}
/** Whether line `k` (0-based) of the text ends with `(<message id>)`, as every line of a message does. */
const lineIs = (text: string, starts: number[], k: number, id: string) => {
  const end = k + 1 < starts.length ? starts[k + 1] - 1 : text.length;
  return k >= 0 && k < starts.length && end - starts[k] >= id.length + 2 && text.startsWith(`(${id})`, end - id.length - 2);
};
/** The first line (0-based) at or after character `from` that ends with `(<message id>)`. */
function lineOfMessage(text: string, starts: number[], id: string, from = 0): number | undefined {
  const needle = `(${id})`;
  for (let at = text.indexOf(needle, from); at >= 0; at = text.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    if (end !== text.length && text[end] !== "\n") continue;
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= at) lo = mid; else hi = mid - 1; }
    return lo;
  }
  return undefined;
}

/** Both identities use the same chat/message location. Replayed messages update that line. */
/** `userId`: whose capture it is (the owner's by default). */
export async function persistChatMessages(app: App, input: PersistInput) {
  const at = { spaceId: (await liveChatSource(app, input))?.space_id ?? input.spaceId, userId: input.userId }, uri = `lark:${input.chatId}`;
  if (await materialBlock(app, at, { uri })) return { id: undefined, spaceId: input.spaceId, status: "unchanged" as const, written: [] };
  const gone = await blockedRefs(app, at, input.messages.flatMap(m => [m.message_id, parentOf(m)].filter(Boolean)));
  input = { ...input, gone, messages: (await currentLarkMaterials(app, input.chatId, input.messages)).filter(m => !gone.has(m.message_id)) };
  const inBatch = new Map(input.messages.map(m => [m.message_id, m]));
  if (input.archive) return persistInto(app, input, inBatch);
  // A busy chat's live source is put aside when a new month starts (lark-chat-roll.ts): the messages
  // up to its month still go to it, the later ones to the new live source.
  const live = await liveChatSource(app, input);
  const until = live ? await rollDue(app, { id: live.id, uri: live.uri, meta: json(live.meta, {}) }, input.messages) : null;
  if (!live || !until) return persistInto(app, input, inBatch);
  const before = input.messages.filter((m) => monthOfTime(m.create_time) <= until);
  const after = input.messages.filter((m) => monthOfTime(m.create_time) > until);
  const first = before.length ? await persistInto(app, { ...input, messages: before }, inBatch) : undefined;
  await rollChatSource(app, live.id);
  const last = await persistInto(app, { ...input, messages: after }, inBatch);
  // `id` stays the chat's live source; `written` also has the one put aside when its last lines came in this batch (to be read by 整理).
  return { ...last, written: [...(first?.written ?? []), ...last.written],
    status: first?.status === "created" || last.status === "created" ? "created" as const : first?.status === "updated" || last.status === "updated" ? "updated" as const : "unchanged" as const };
}

/** A member writes only in their selected space. The installation may follow a
 * previous move, but never use another account's personal copy as its own. */
async function liveChatSource(app: App, input: Pick<PersistInput, "chatId" | "spaceId" | "userId" | "scope">) {
  const find = (space: string) => one<ChatSourceRow>(app.db, "select id, space_id, uri, title, meta from sources where uri=? and space_id=? and deleted_at is null order by captured_at limit 1", `lark:${input.chatId}`, space);
  const local = await find(input.spaceId);
  if (local || input.userId || input.scope === "mine" || input.scope === "private") return local;
  const other = await existingChatSpace(app, "lark", input.chatId, (await hostAccount(app)).userId);
  return other ? await find(other) : undefined;
}

/** `onto`: the copy it turned out to be filed in, whose text was not the one the lines were put after. */
async function persistInto(app: App, input: PersistInput, inBatch: Map<string, LarkMessage>, onto?: ChatSourceRow): Promise<PersistResult> {
  const existing = onto ?? await liveChatSource(app, input);
  const spaceId = existing?.space_id ?? input.spaceId;
  const form = input.chat ?? await recordedForm(app, input.chatId);
  const theirs = await personalSpaceOwner(app, spaceId) === (input.userId ?? (await hostAccount(app)).userId);
  const local = localResources(app, spaceId);
  type Target = {
    source?: ChatSourceRow;
    /** The stored text, read once when the first message is placed in this source, and where its lines start. */
    text: string;
    starts: number[];
    had: number;
    /** All lines, split only when a message already there is written again. */
    lines?: string[];
    appended: string[];
    changed: boolean;
    positions: Map<string, number>;
    writes: { message: LarkMessage; line: number; resources: Record<string, ResourceRef> }[];
  };
  const targets = new Map<string, Target>();
  const validSources = new Map<string, ChatSourceRow | undefined>();
  let sourceId: string | undefined;
  let status: UpsertResult["status"] = "unchanged";
  const written: string[] = [];
  // Lines written as text only (before rows were kept) are of messages older than every row; a newer
  // message without a row is new, or its line was written just before a failed row write (the tail).
  let newestRow: number | null | undefined;
  const mayBeLegacy = async (m: LarkMessage) => {
    if (newestRow === undefined) newestRow = (await one<{ ms: number | null }>(app.db, "select max(create_ms) ms from lark_messages where chat_id = ?", input.chatId))?.ms ?? null;
    return newestRow === null || !(timeMs(m.create_time) > newestRow);
  };
  for (const m of input.messages) {
    const row0 = await one<{ source_id: string | null; line: number | null; resources: string }>(app.db, "select source_id,line,resources from lark_messages where chat_id=? and message_id=?", input.chatId, m.message_id);
    // Its line in a copy in this space, if any (the row's own columns may be another space's copy).
    const here = row0 ? await one<{ source_id: string; line: number }>(app.db, "select l.source_id, l.line from lark_message_lines l join sources s on s.id = l.source_id where l.message_id = ? and s.space_id = ? and s.deleted_at is null order by s.captured_at limit 1", m.message_id, spaceId) : undefined;
    const sameSpace = async (id: string | null) => !!id && (await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", id))?.space_id === spaceId;
    const row = row0 && { ...row0, source_id: here?.source_id ?? (await sameSpace(row0.source_id) ? row0.source_id : null), line: here?.line ?? (await sameSpace(row0.source_id) ? row0.line : null) };
    const resources = { ...json<Record<string, ResourceRef>>(row?.resources, {}), ...input.resources?.get(m.message_id) };
    if (row?.source_id && !validSources.has(row.source_id)) validSources.set(row.source_id, await one<ChatSourceRow>(app.db, "select id, space_id, uri, title, meta from sources where id=? and deleted_at is null", row.source_id));
    const legacy = !row?.source_id && await mayBeLegacy(m) ? await one<ChatSourceRow>(app.db, "select id, space_id, uri, title, meta from sources where deleted_at is null and space_id=? and (uri=? or uri glob ?) and instr(text,?)>0 limit 1", spaceId, `lark:${input.chatId}`, `lark:${input.chatId}@*`, `(${m.message_id})`) : undefined;
    const archive = input.archive ? await one<ChatSourceRow>(app.db, "select id, space_id, uri, title, meta from sources where deleted_at is null and space_id=? and uri=? limit 1", spaceId, `lark:${input.chatId}@${input.archive}`) : undefined;
    const known = row?.source_id ? validSources.get(row.source_id) : undefined;
    const source = known ?? legacy ?? (input.archive ? archive ?? onto : existing);
    const targetKey = source?.id ?? `new:${input.archive ?? "live"}`;
    let target = targets.get(targetKey);
    if (!target) {
      const text = source ? await sourceText(app, source.id) : "";
      const starts = lineStarts(text);
      target = { source, text, starts, had: starts.length, appended: [], changed: false, positions: new Map(), writes: [] };
      targets.set(targetKey, target);
    }
    // Where it goes: written in this batch already, its row's line, its line found in the text (a
    // legacy line, or one whose row write failed), else a new line at the end.
    let index = target.positions.get(m.message_id);
    if (index === undefined && known && row?.line && lineIs(target.text, target.starts, row.line - 1, m.message_id)) index = row.line - 1;
    if (index === undefined && source && target.text)
      index = lineOfMessage(target.text, target.starts, m.message_id, known || source === legacy ? 0 : Math.max(0, target.text.length - 200_000));
    if (index === undefined) index = target.had + target.appended.length;
    const parent = parentOf(m);
    const batchParent = inBatch.get(parent);
    const stored = !batchParent && parent ? await one<{ sender_id: string | null; sender_name: string; content: string; create_ms: number }>(app.db, "select sender_id,sender_name,content,create_ms from lark_messages where message_id=? and chat_id=?", parent, input.chatId) : undefined;
    // What this copy has in its place, or a plugin just made of it, goes before the row everyone shares.
    const said = stored && (await saidIn(app, spaceId, parent) ?? input.quotes?.get(parent));
    if (stored && said !== undefined) stored.content = said!;
    const quote = input.gone?.has(parent) ? { sender_name: "", content: ERASED } : batchParent ? { sender_name: batchParent.sender?.name ?? "?", content: messageText(batchParent) }
      : stored && await input.keeps?.({ message_id: parent, msg_type: "text", content: stored.content, create_time: String(stored.create_ms), sender: { id: stored.sender_id ?? "", name: stored.sender_name } }) !== false ? stored : undefined;
    const line = formatLine(m, { owner: theirs ? input.self ?? input.owner : input.owner, resources: await local(resources), quoted: quote ? { sender: quote.sender_name, text: quote.content } : null });
    if (index >= target.had) target.appended[index - target.had] = line;
    else {
      target.lines ??= target.text.split("\n");
      if (target.lines[index] !== line) target.changed = true;
      target.lines[index] = line;
    }
    target.positions.set(m.message_id, index);
    target.writes.push({ message: m, line: index + 1, resources });
  }
  for (const target of targets.values()) {
    const source = target.source;
    const meta: Record<string, unknown> = source ? json(source.meta, {}) : { chatId: input.chatId, ...(input.userId ? { capturedBy: input.userId } : {}), ...(input.archive ? { history: true, month: input.archive, via: "lark-cli" } : {}) };
    // A one-to-one never leaves its space by inference (intake/archive.ts isPrivateChat).
    if (form) Object.assign(meta, { chatMode: form.mode, chatKind: form.kind || form.mode });
    if (input.scope !== undefined && theirs) {
      if (input.scope) meta.captureScope = input.scope;
      else delete meta.captureScope;
      if (input.scope && input.scopeBy) meta.scopeBy = input.scopeBy;
      else delete meta.scopeBy;
    }
    const labels = [...new Set([...labelsOf(meta).filter((l) => l !== UNJUDGED || input.scope === undefined || !theirs), ...input.labels ?? [], ...(meta.scopeBy === "unjudged" ? [UNJUDGED] : [])])];
    if (labels.length) meta.labels = labels; else delete meta.labels;
    // Where the lines no ingest run has read begin (agents/jobs.ts scheduleIngest): without it every
    // new message had the whole chat read again from its first line. A replayed message changes no count.
    const added = target.writes.filter(w => w.line > target.had).map(w => w.line);
    if (added.length) Object.assign(meta, await appendedRange(app, source ? { id: source.id, meta } : null, Math.min(...added)));
    const uri = source?.uri ?? `lark:${input.chatId}${input.archive ? `@${input.archive}` : ""}`;
    // The newest month of a live source, for putting it aside when the next one begins (lark-chat-roll.ts).
    if (!uri.includes("@") && added.length) {
      const months = target.writes.filter(w => w.line > target.had).map(w => monthOfTime(w.message.create_time)).filter(Boolean);
      const newest = [...months, typeof meta.lastMonth === "string" ? meta.lastMonth : ""].sort().at(-1);
      if (newest) meta.lastMonth = newest;
    }
    const head = target.changed ? target.lines!.join("\n") : target.text;
    const text = !target.appended.length ? head : head ? `${head}\n${target.appended.join("\n")}` : target.appended.join("\n");
    let r: UpsertResult;
    try {
      r = await upsertSource(app, { archive: true, captureUserId: input.userId, spaceId: source?.space_id ?? spaceId, uri, title: source?.title ?? (input.archive ? `${input.name}（${input.archive} 历史）` : input.name), kind: "chat", text, previousText: source ? target.text : undefined, goesOn: source?.id ?? null, meta });
    } catch (e) {
      // Filed where a copy is that was not looked in: after what that has, once. What this batch wrote already is found where it is.
      if (!(e instanceof WrittenElsewhere) || onto) throw e;
      return persistInto(app, input, inBatch, await one<ChatSourceRow>(app.db, "select id, space_id, uri, title, meta from sources where id = ?", e.id));
    }
    sourceId = r.id;
    if (r.status !== "unchanged") status = status === "created" ? status : r.status;
    if (added.length && r.status !== "unchanged" && !written.includes(r.id)) written.push(r.id);
    // The source is written first: on failure the next call recovers each message id from its text.
    for (const w of target.writes) {
      // `archive` marks what a history backfill fetched; a live source put aside (`meta.rolledAt`) was captured live.
      await storeMessages(app, input.chatId, [w.message], { owner: input.owner, sourceId, firstLine: w.line, archive: source?.uri.includes("@") ? (meta.rolledAt ? undefined : source.uri.split("@").pop()) : source ? undefined : input.archive, resources: new Map([[w.message.message_id, w.resources]]) });
      if (Object.values(w.resources).some(r => r.file && r.parse?.status === "pending" && !r.parse.runId))
        await queueResourceParsing(app, sourceId, w.message.message_id, input.userId);
    }
  }
  return { id: sourceId, spaceId, status, written };
}
