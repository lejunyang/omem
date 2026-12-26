import { dbTurn } from "../../core/db.ts";
import type { App, AppEvent } from "../../core/app.ts";
import { extensions } from "../modules/extension-points.ts";

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    groupUserCount: (app: App, chatId: string, presence?: GroupPresence) => number | undefined | Promise<number | undefined>;
    memberAddedEvents: typeof emitChannelEvents;
  }
}

// Presence for rules only. Arrivals supplement the roster until a complete sync replaces it.
export type GroupPresence = { users: Set<string>; complete?: boolean };
const presence = new WeakMap<App, Map<string, GroupPresence>>();

export function noteGroupUsers(app: App, chatId: string, users: string[], complete?: boolean) {
  const chats = presence.get(app) ?? new Map<string, GroupPresence>();
  presence.set(app, chats);
  const previous = complete ? undefined : chats.get(chatId);
  chats.set(chatId, { users: new Set([...(previous?.users ?? []), ...users]), complete: complete ?? previous?.complete });
}

export async function groupUserCount(app: App, chatId: string) {
  return await extensions("groupUserCount")[0](app, chatId, presence.get(app)?.get(chatId));
}

/** A channel event, with only the facts its source knows. */
export type ChannelEvent = {
  /** Dedupe key: one message, chat, meeting or document change is handled once per rule. */
  key: string;
  kind: "message" | "chat-new" | "member-added" | "meeting" | "doc";
  at: string;
  chat?: { id: string; name: string; kind: "group" | "p2p"; event?: "updated" | "disbanded" | "member-added"; users?: number };
  sender?: { id?: string; name: string; email?: string | null; kind: "owner" | "user" | "bot"; guest?: boolean };
  member?: { kind: "owner" | "user" | "guest"; name: string };
  message?: {
    id: string; text: string; type: string; mentionsOwner: boolean; mentionsBot: boolean; topicId?: string | null; cardTitle?: string | null;
    /** What a plugin, or the look for passwords and keys, put on it on the way in (identity/capture/screen.ts). */
    labels?: string[];
    /** Explicit recipients as seen by the source. The channel must verify them before delivery. */
    mentions?: string[];
    parentId?: string;
    rootId?: string;
    /** Capture checked whether an @ is eligible for the addressed bot's direct reply path. */
    botWillAnswer?: boolean;
  };
  /** Origin of incoming chat content, independent of the rule's execution space. */
  sourceSpaces?: string[];
  /** The meeting the owner joined. participantCount: null = unknown; omitted = count participants. invitedCount: null or omitted = unknown. */
  meeting?: { id: string; no?: string; title: string; participants: string[]; participantCount?: number | null; invitedCount?: number | null; host?: string; calendarEventId?: string; chat?: { id: string; name: string }; startedBy?: string; ownerIn?: boolean };
  /** A document that changed (lark-doc-events.ts): what changed, who changed it, who it @-mentions. */
  doc?: { token: string; type: string; title: string; url: string; location?: string; space?: string; sourceId?: string };
  change?: {
    kind: "edit" | "comment" | "record" | "field";
    text: string;
    added?: string;
    /** A spreadsheet's row (row 1 is the header) in a worksheet: each new or changed row is its own event. */
    sheet?: string;
    row?: number;
    /** A multidimensional table's record: each record is its own event. */
    recordId?: string;
    tableId?: string;
    action?: "added" | "edited" | "deleted";
    editor?: string;
    editorEmail?: string | null;
    /** The editor's open_id as the bot sees them: what lark_send can @. */
    editorId?: string;
    mentions: string[];
    mentionsOwner: boolean;
    mentionsBot: boolean;
    commentId?: string;
    /** When the change was first heard (the burst may be handed on minutes later). */
    heardAt?: string;
    /**
     * Everyone who made it is the owner (lark_write also writes as the owner, so a rule's own write-back
     * is one); unset when who made it is unknown.
     */
    byOwner?: boolean;
  };
  /** Where it came from: the bot sees groups it is in in real time; the owner's capture sees every chat. */
  via: "bot" | "capture" | "test" | "meeting" | "doc";
  /** The Feishu bot that saw it (via bot): "main" or one of lark.bots; its agent answers through it. */
  bot?: string;
};

// Attach lazily: implementations load before there is an App. The stable subscriber name keeps
// repeated implementation loads from attaching another listener to the same App.
type Batch = Extract<AppEvent, { type: "channel-events" }>;
type Listener = (event: Batch, pending: Promise<void>[]) => void;
const subscribers = new Map<string, (app: App) => Listener>();
const attached = new WeakMap<App, Set<string>>();

/** Register a consumer's per-App listener under a stable name. */
export function registerChannelEvents(name: string, subscribe: (app: App) => Listener) {
  subscribers.set(name, subscribe);
}

/** Send a batch and wait for every consumer. With no consumer, resolves immediately. */
export async function emitChannelEvents(app: App, events: ChannelEvent[]): Promise<void> {
  let names = attached.get(app);
  if (!names) {
    attached.set(app, names = new Set());
    app.events.once("close", () => attached.delete(app));
  }
  for (const [name, subscribe] of subscribers) {
    if (names.has(name)) continue;
    const listener = subscribe(app);
    names.add(name);
    app.events.on("channel-events", (a) => dbTurn(() => listener(a)));
    app.events.once("close", () => app.events.off("channel-events", listener));
  }
  const pending: Promise<void>[] = [];
  await app.events.emit("channel-events", { type: "channel-events", events } satisfies Batch, pending);
  await Promise.all(pending);
}
