import { HttpError } from "../../core/util.ts";
import { FIELDS, type Condition, type Field, type Leaf, type RuleEvent } from "./types.ts";

/**
 * Fields absent from the event keep their original false result. An unknown user count stays
 * unknown through negation, so a rule cannot mistake a missing roster for an empty one.
 * `chat.bots` / `chat.hasOwnBot` are looked up only when a condition asks for them.
 */
export type FieldReader = (field: Field) => Promise<unknown> | unknown;
export type ChatBot = { appId?: string; name: string };

export function eventReader(e: RuleEvent, lookups: { chatBots?: (chatId: string) => Promise<ChatBot[] | null>; isOwnApp?: (externalId: string) => boolean } = {}): FieldReader {
  let bots: Promise<ChatBot[] | null> | null = null;
  const readBots = () => {
    if (!e.chat || !lookups.chatBots) return null;
    bots ??= lookups.chatBots(e.chat.id).catch(() => null);
    return bots;
  };
  return async (field) => {
    switch (field) {
      case "chat.id":
        return e.chat?.id;
      case "chat.name":
        return e.chat?.name;
      case "chat.event":
        return e.chat?.event;
      case "chat.kind":
        return e.chat?.kind;
      case "chat.users":
        return e.chat?.users;
      case "chat.bots":
        return (await readBots())?.map((b) => b.name) ?? undefined;
      case "chat.hasOwnBot": {
        // The bot itself delivered this event: it is in the chat.
        if (e.via === "bot") return true;
        const isOwnApp = lookups.isOwnApp;
        if (!isOwnApp) return undefined;
        const list = await readBots();
        return list ? list.some((b) => b.appId !== undefined && isOwnApp(b.appId)) : undefined;
      }
      case "sender.name":
        return e.sender?.name;
      case "sender.email":
        return e.sender?.email ?? undefined;
      case "sender.kind":
        return e.sender?.kind;
      case "sender.guest":
        return e.sender?.guest;
      case "member.kind":
        return e.member?.kind;
      case "member.name":
        return e.member?.name;
      case "message.text":
        return e.message?.text;
      case "message.type":
        return e.message?.type;
      case "message.mentionsOwner":
        return e.message?.mentionsOwner;
      case "message.mentionsBot":
        return e.message?.mentionsBot;
      case "message.inTopic":
        return e.message ? !!e.message.topicId : undefined;
      case "message.cardTitle":
        return e.message?.cardTitle ?? undefined;
      case "meeting.title":
        return e.meeting?.title;
      case "meeting.no":
        return e.meeting?.no;
      case "meeting.participants":
        return e.meeting?.participantCount === null ? undefined : e.meeting?.participants;
      case "meeting.participantCount":
        return e.meeting?.participantCount === null ? undefined : e.meeting?.participantCount ?? e.meeting?.participants.length;
      case "meeting.invitedCount":
        return e.meeting?.invitedCount ?? undefined;
      case "meeting.host":
        return e.meeting?.host;
      case "meeting.chat":
        return e.meeting?.chat?.name;
      case "meeting.startedBy":
        return e.meeting?.startedBy;
      case "meeting.ownerIn":
        return e.meeting ? e.meeting.ownerIn !== false : undefined;
      case "doc.title":
        return e.doc?.title;
      case "doc.type":
        return e.doc?.type;
      case "doc.url":
        return e.doc?.url;
      case "doc.location":
        return e.doc?.location;
      case "doc.space":
        return e.doc?.space;
      case "change.kind":
        return e.change?.kind;
      case "change.text":
        return e.change?.text;
      case "change.added":
        return e.change?.added;
      case "change.sheet":
        return e.change?.sheet;
      case "change.row":
        return e.change?.row;
      case "change.editorId":
        return e.change?.editorId;
      case "change.byOwner":
        return e.change?.byOwner;
      case "change.recordId":
        return e.change?.recordId;
      case "change.tableId":
        return e.change?.tableId;
      case "change.action":
        return e.change?.action;
      case "change.editor":
        return e.change?.editor;
      case "change.editorEmail":
        return e.change?.editorEmail ?? undefined;
      case "change.mentions":
        return e.change?.mentions;
      case "change.mentionsOwner":
        return e.change?.mentionsOwner;
      case "change.mentionsBot":
        return e.change?.mentionsBot;
      case "object.kind":
        return e.object?.kind;
      case "object.title":
        return e.object?.title;
      case "object.status":
        return e.object?.to;
      case "object.from":
        return e.object?.from;
      case "object.link":
        return e.object?.link;
      case "object.items":
        return e.object?.items.map((i) => i.title);
      case "object.change":
        return e.object ? e.object.change ?? "status" : undefined;
      case "object.note":
        return e.object?.note;
      case "omem.watchId": return e.omem?.watchId;
      case "omem.label": return e.omem?.label;
      case "omem.url": return e.omem?.url;
      case "omem.condition": return e.omem?.condition;
      case "omem.oldText": return e.omem?.oldText;
      case "omem.newText": return e.omem?.newText;
      case "omem.type":
        return e.omem?.type;
      case "omem.title":
        return e.omem?.title;
      case "omem.kind":
        return e.omem?.kind;
      case "omem.profile":
        return e.omem?.profile;
      case "omem.space":
        return e.omem?.space;
      case "omem.via":
        return e.omem?.via;
      case "omem.status":
        return e.omem?.status;
      case "omem.from":
        return e.omem?.from;
      case "omem.item":
        return e.omem?.item?.title;
      case "omem.flow":
        return e.omem?.flow;
      case "omem.stage":
        return e.omem?.stage;
      case "omem.repo":
        return e.omem?.repo;
      case "omem.branch":
        return e.omem?.branch;
      case "omem.text":
        return e.omem?.text;
      case "omem.plugin":
        return e.omem?.plugin;
      case "omem.newFindings":
        return e.omem?.newFindings;
      case "omem.fixed":
        return e.omem?.fixed;
      case "omem.still":
        return e.omem?.still;
    }
  };
}

const norm = (s: string) => s.toLowerCase();

export function leafMatches(leaf: Pick<Leaf, "op" | "value">, raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (leaf.op === "is") return Boolean(raw) === (leaf.value === true || leaf.value === "true");
  if (leaf.op === "gte" || leaf.op === "lte") {
    const n = Number(raw);
    const w = Number(Array.isArray(leaf.value) ? leaf.value[0] : leaf.value);
    if (!Number.isFinite(n) || !Number.isFinite(w)) return false;
    return leaf.op === "gte" ? n >= w : n <= w;
  }
  const values = Array.isArray(raw) ? raw.map(String) : [String(raw)];
  const want = Array.isArray(leaf.value) ? leaf.value.map(String) : [String(leaf.value)];
  const any = (f: (v: string, w: string) => boolean) => values.some((v) => want.some((w) => f(norm(v), norm(w))));
  switch (leaf.op) {
    case "equals":
    case "in":
      return any((v, w) => v === w);
    case "contains":
      return any((v, w) => v.includes(w));
    case "startsWith":
      return any((v, w) => v.startsWith(w));
    case "endsWith":
      return any((v, w) => v.endsWith(w));
    case "matches":
      return values.some((v) => want.some((w) => safeRegex(w)?.test(v) ?? false));
  }
  return false;
}

function safeRegex(p: string) {
  try {
    return new RegExp(p, "i");
  } catch {
    return null;
  }
}

export async function evaluate(c: Condition, read: FieldReader): Promise<boolean> {
  return (await truth(c, read)) === true;
}

async function truth(c: Condition, read: FieldReader): Promise<boolean | undefined> {
  if ("all" in c || "any" in c) {
    const all = "all" in c;
    let unknown = false;
    for (const x of all ? c.all : c.any) {
      const value = await truth(x, read);
      if (value === undefined) unknown = true;
      else if (value !== all) return value;
    }
    return unknown ? undefined : all;
  }
  if ("not" in c) {
    const value = await truth(c.not, read);
    return value === undefined ? undefined : !value;
  }
  const value = await read(c.field);
  if (c.field === "chat.users" && value == null) return undefined;
  // Extension-generated ids are case sensitive, as are their database keys.
  if (c.field === "omem.watchId" && c.op === "equals") return value === c.value;
  return leafMatches(c, value);
}

/** Fields a condition reads (to know whether the event can be judged without lookups). */
export function fieldsOf(c: Condition | null): Field[] {
  if (!c) return [];
  if ("all" in c) return c.all.flatMap(fieldsOf);
  if ("any" in c) return c.any.flatMap(fieldsOf);
  if ("not" in c) return fieldsOf(c.not);
  return [c.field];
}

/**
 * “This chat” in a condition: `chat.id` written as `current` (also inside an `in` list) becomes the
 * Feishu chat the rule is being made in. `chat` is null outside a Feishu conversation: a condition that
 * needs it is refused with what to do instead. Returns the condition unchanged when it has no `current`.
 */
export function currentChatIn(c: Condition | null, chat: string | null): Condition | null {
  if (!c) return c;
  if ("all" in c) return { all: c.all.map((x) => currentChatIn(x, chat)!) };
  if ("any" in c) return { any: c.any.map((x) => currentChatIn(x, chat)!) };
  if ("not" in c) return { not: currentChatIn(c.not, chat)! };
  if (c.field !== "chat.id") return c;
  const swap = (v: string) => {
    if (v.trim().toLowerCase() !== "current") return v;
    if (!chat) throw new HttpError(400, "这个会话不是飞书会话，条件里没有“这个群”可指：用 list_lark_chats 查到群的 chat_id 再写 chat.id");
    return chat;
  };
  return { ...c, value: Array.isArray(c.value) ? c.value.map(swap) : typeof c.value === "string" ? swap(c.value) : c.value };
}

const OP_LABEL: Record<Leaf["op"], string> = { equals: "是", contains: "包含", startsWith: "开头是", endsWith: "结尾是", matches: "匹配", in: "是其中之一", is: "", gte: "至少", lte: "至多" };

/** The condition as the owner reads it: “群名包含 报警，并且（发送人是其中之一 小王、小李）”. */
export function describe(c: Condition | null): string {
  if (!c) return "（无条件）";
  if ("all" in c) return c.all.map((x) => wrap(x)).join("，并且");
  if ("any" in c) return c.any.map((x) => wrap(x)).join("，或者");
  if ("not" in c) return `不是（${describe(c.not)}）`;
  const label = FIELDS[c.field];
  if (c.op === "is") return c.value === true || c.value === "true" ? label : `不是${label}`;
  const v = Array.isArray(c.value) ? c.value.join("、") : String(c.value);
  return `${label}${OP_LABEL[c.op]} ${v}`;
}
const wrap = (c: Condition) => ("all" in c || "any" in c ? `（${describe(c)}）` : describe(c));
