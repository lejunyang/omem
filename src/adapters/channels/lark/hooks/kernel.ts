import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { larkCli } from "../lark-cli.ts";
import { positionOf } from "../messages/lark-messages.ts";

extend("lark", "captureRouting", {
  channel: "lark",
  defaultSpace: (app) => app.config.lark.capture.space,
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
    if (app.config.lark.capture.mode === "off") return [];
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
