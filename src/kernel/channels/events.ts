import type { App, AppEvent } from "../../core/app.ts";

/** A channel event, with only the facts its source knows. */
export type ChannelEvent = {
  /** Dedupe key: one message, chat, meeting or document change is handled once per rule. */
  key: string;
  kind: "message" | "chat-new" | "meeting" | "doc";
  at: string;
  chat?: { id: string; name: string; kind: "group" | "p2p"; event?: "updated" | "disbanded" | "member-added" };
  sender?: { id?: string; name: string; email?: string | null; kind: "owner" | "user" | "bot" };
  message?: {
    id: string; text: string; type: string; mentionsOwner: boolean; mentionsBot: boolean; topicId?: string | null; cardTitle?: string | null;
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
    app.events.on("channel-events", listener);
    app.events.once("close", () => app.events.off("channel-events", listener));
  }
  const pending: Promise<void>[] = [];
  app.events.emit("channel-events", { type: "channel-events", events } satisfies Batch, pending);
  await Promise.all(pending);
}
