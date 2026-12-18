import { larkConfig } from "../module/config.ts";
import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { json } from "../../../../core/util.ts";
import { chatSettings, type ChatSettings } from "../../../../kernel/agent/session/threads.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { larkCli } from "../lark-cli.ts";
import { positionOf } from "../messages/lark-messages.ts";

const subscriptionsOf = (app: App) => json<{ chatId: string; spaceId: string }[]>(one<{ value: string }>(app.db,
  "select value from kv where key='lark_subscriptions'")?.value, []);
const mappedGroups = (app: App) => (findSpace(app, "personal")?.settings.larkGroups ?? {}) as Record<string, string>;
/** Bindings keep their existing order: chat settings, watch, subscription, personal-space map. */
const bindingChain = (settings: ChatSettings, watched: ChatSettings, subscribed: string | undefined, mapped: string | undefined) =>
  [settings.spaceId, watched.spaceId, watched.watch?.spaceId, subscribed, mapped];

function captureBinding(app: App, chatId: string): (string | undefined)[] {
  return bindingChain(chatSettings(app, "lark", chatId), chatSettings(app, "lark-watch", chatId),
    subscriptionsOf(app).find(s => s.chatId === chatId)?.spaceId, mappedGroups(app)[chatId]);
}

function captureBindings(app: App, chatIds: string[]): Map<string, (string | undefined)[]> {
  if (!chatIds.length) return new Map();
  const ordered = chatIds.toSorted();
  const settings = all<{ channel: string; chat_id: string; settings: string }>(app.db,
    "select channel, chat_id, settings from chat_settings where channel in ('lark', 'lark-watch') and chat_id between ? and ?",
    ordered[0], ordered[ordered.length - 1]);
  const bound = new Map<string, ChatSettings>();
  const watched = new Map<string, ChatSettings>();
  for (const row of settings) (row.channel === "lark" ? bound : watched).set(row.chat_id, json<ChatSettings>(row.settings, {}));
  const subscribed = new Map(subscriptionsOf(app).map(s => [s.chatId, s.spaceId]));
  const mapped = mappedGroups(app);
  return new Map(chatIds.map(id => [id, bindingChain(bound.get(id) ?? {}, watched.get(id) ?? {}, subscribed.get(id), mapped[id])]));
}

extend("lark", "captureRouting", {
  channel: "lark",
  defaultSpace: (app) => larkConfig(app).capture.space,
  matches: channel => channel === "lark-watch" || channel.startsWith("lark:"),
  binding: captureBinding,
  bindings: captureBindings,
  sourceUri: chatId => `lark:${chatId}`,
});

extend("lark", "citationPositions", {
  channel: "lark",
  fetch: (app, userId, messageIds) => asLarkUser(app, userId, async () => {
    const value = await larkCli(["im", "+messages-mget", "--message-ids", messageIds.join(","), "--no-reactions", "--as", "user", "--format", "json"], 15_000);
    const messages = (value?.data?.messages ?? value?.data?.items ?? []) as { message_id?: string; message_position?: string | number }[];
    return messages.flatMap((message) => {
      const position = positionOf(message);
      return message.message_id && position !== null ? [{ messageId: message.message_id, position }] : [];
    });
  }),
});

import type {} from "../../../../kernel/asks/channel-points.ts";
import { readMessageIds } from "../lark-read.ts";
import { ownerReactionsSeen } from "../cards/lark-feedback.ts";
import { ownerReactions } from "../cards/owner-reads.ts";

extend("lark", "ownerReads", {
  channel: "lark",
  readIds: readMessageIds,
  reactionsSeen: ownerReactionsSeen,
  reactions: ownerReactions,
});

import type {} from "../../../../kernel/channels/citation-readers.ts";
import { larkActing } from "../lark-cli.ts";

// Read in the caller's lark-cli context as it is (a rule member's consent checks, a switched run's guard,
// the run behind a connection prompt): asLarkUser would start a new one, so this is not `citationPositions`.
extend("lark", "citationReaders", {
  channel: "lark",
  reader: () => larkActing()?.userId ?? null,
  positions: async (app, messageIds) => {
    if (larkConfig(app).capture.mode === "off") return [];
    const value = await larkCli(["im", "+messages-mget", "--message-ids", messageIds.join(","), "--no-reactions", "--as", "user", "--format", "json"], 15_000);
    const messages = (value?.data?.messages ?? value?.data?.items ?? []) as { message_id?: string; message_position?: string | number }[];
    return messages.flatMap((message) => {
      const position = positionOf(message);
      return message.message_id && position !== null ? [{ messageId: message.message_id, position }] : [];
    });
  },
});

import type {} from "../../../../kernel/identity/visibility/doc-access.ts";
import { larkCanView } from "../docs/doc-access.ts";

extend("lark", "docAccess", { channel: "lark", canView: larkCanView });
